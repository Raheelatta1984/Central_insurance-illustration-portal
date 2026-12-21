/**
 * The API server.
 *
 * One process serves the SPA and the JSON API on one port, so a preview URL is the whole
 * application. Every endpoint is a thin, typed shell over the domain core (`src/core/routes.ts`) —
 * no business logic lives here, which is why the tests and the console can never drift apart.
 *
 * What this layer *does* own (and `src/server/main.test.ts` now proves over real HTTP):
 *  - request bodies: a byte-accurate size limit (413), malformed JSON and non-object bodies
 *    refused as 400 — never silently replaced with `{}` and executed against demo defaults;
 *  - error mapping: validation 400, domain refusals 409 with their sentence, everything else a
 *    generic 500 carrying a request id (the detail is logged server-side, not leaked);
 *  - authentication/authorisation when configured via the environment (`src/server/auth.ts`),
 *    with the audit actor stamped from the principal; open **demo mode** otherwise, labelled
 *    in `/health`, and refused in production unless explicitly allowed;
 *  - idempotent retries (`Idempotency-Key`, implemented with the domain `IdempotencyKeys`);
 *  - the request guard (`src/core/requestguard.ts`): per-client token-bucket rate limits (429
 *    with `Retry-After`) applied before body parsing, a Bloom filter over the route catalogue
 *    that refuses invented endpoints at the door, and a short-TTL negative cache for the 404s
 *    that remain — so scanner probes, typo'd integrations and retry storms never reach the
 *    dispatcher (or, in a durable deployment, the database). Successful writes clear the
 *    negative cache; `GET /health` stays public, unrated, and reports the guard's counters;
 *  - static files confined to `dist/`, immutable caching for hashed assets, gzip for JSON/text.
 *
 * State is the in-memory demo world (`createRuntimeState`): rebuilt on boot, lost on restart.
 * The seal/open machinery for durable books and registers exists in the core and is exercised
 * by the durability drills; wiring it to a store is the documented next step (docs/14).
 */
import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { IdempotencyError, IdempotencyKeys } from '../core/idempotency.js';
import { createRuntimeState, dispatchApiRoute, httpStatusForError, RuntimeState } from '../core/routes.js';
import { assertPayloadObject, RequestValidationError } from '../core/validate.js';
import { randomTokenHex } from '../core/hash.js';
import { usingDemoVaultSecret } from '../core/pii-masking.js';
import {
  AuthConfig, authenticate, authorize, clearedSessionCookie, corsOriginFor, loadAuthConfig,
  principalForToken, sessionCookie, sessionCookieSecure, SessionStore, sessionIdFromRequest,
} from './auth.js';
import { originRefusal, securityHeaders } from './security.js';
import {
  RequestShield, loadRequestGuardConfig, rateLimitClientKey, requestShieldFromConfig,
} from '../core/requestguard.js';
import { API_ROUTE_KEYS } from '../core/route-catalogue.js';
import { FinancialService } from '../core/financial/service.js';
import { FinancialError } from '../core/financial/model.js';
import { createFinancialRuntime } from './financial/runtime.js';

const PORT = Number(process.env.PORT ?? 8787);
const HOST = process.env.HOST ?? '0.0.0.0';
const MAX_BODY_BYTES = 5_000_000;
const LEGACY_DEMO_FINANCIAL_MUTATIONS = new Set(['/policies/create', '/policies/convert', '/policies/premium', '/policies/alter/financial', '/roundup/settings', '/roundup/card', '/roundup/purchase', '/roundup/sweep', '/batch/run', '/batch/setup', '/funds/create', '/funds/valuation', '/funds/market-price', '/funds/instrument', '/funds/lifecycle', '/super-funds/create', '/super-funds/units', '/cover/wallet/topup', '/claims/settle', '/takaful/contribute', '/takaful/distribute', '/journey/submit', '/unit-linked/pay', '/unit-linked/allocations', '/unit-linked/switch', '/unit-linked/charges', '/unit-linked/nav-cycle', '/unit-linked/deduct', '/unit-linked/settle', '/fund-management/funds/create', '/fund-management/funds/update', '/fund-management/funds/status', '/fund-management/instruments', '/fund-management/prices', '/fund-management/valuations']);

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.map': 'application/json',
};

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export interface PortalServerOptions {
  readonly state?: RuntimeState;
  readonly dist?: string;
  readonly auth?: AuthConfig;
  readonly env?: NodeJS.ProcessEnv;
  readonly log?: (line: string) => void;
  /**
   * An explicit request guard (tests, tuned deployments). When omitted, one is built from the
   * `PORTAL_RATE_*` / `PORTAL_NEGATIVE_CACHE_*` environment, or disabled entirely with
   * `PORTAL_REQUEST_GUARD=off`.
   */
  readonly guard?: RequestShield;
  /** Browser-session store. Tests inject one; deployments get the default in-memory store. */
  readonly sessions?: SessionStore;
  readonly financial?: FinancialService;
}

export function createPortalServer(options: PortalServerOptions = {}): Server {
  const env = options.env ?? process.env;
  // The mail desk is chosen from the environment this process was started with, and the world is
  // handed it: a quotation email is a delivery, not a record of an intention to deliver.
  const state: RuntimeState = options.state ?? createRuntimeState(1, undefined, env);
  const dist = resolve(options.dist ?? join(process.cwd(), 'dist'));
  const auth = options.auth ?? loadAuthConfig(env);
  const log = options.log ?? ((line: string) => console.error(line));
  const guardConfig = loadRequestGuardConfig(env);
  const guard: RequestShield | undefined = options.guard ?? requestShieldFromConfig(guardConfig, API_ROUTE_KEYS);
  const sessions: SessionStore = options.sessions ?? new SessionStore();
  const financial = options.financial;

  /**
   * The key a mutating call arrived under, for the length of that call. Every route answers
   * through `json()`, which is the one place an answer is final — so recording it there means
   * a retry gets back exactly what the first call was given, status and body.
   */
  const idempotency = new AsyncLocalStorage<{ key: string; request: string; requestId: string }>();

  function sendBuffer(req: IncomingMessage, res: ServerResponse, status: number, type: string, body: Buffer, extra: Record<string, string> = {}): void {
    const headers: Record<string, string> = {
      'content-type': type,
      // One place, every response: CSP, nosniff, referrer policy, framing, permissions, HSTS when
      // the request actually arrived over TLS. A new route cannot forget them.
      ...securityHeaders(req, env),
      ...extra,
    };
    let out = body;
    const acceptsGzip = /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''));
    if (acceptsGzip && body.length > 1024 && /text|json|javascript|svg/.test(type)) {
      out = gzipSync(body);
      headers['content-encoding'] = 'gzip';
    }
    headers['content-length'] = String(out.length);
    res.writeHead(status, headers);
    res.end(out);
  }

  function json(req: IncomingMessage, res: ServerResponse, status: number, body: unknown, requestId: string): void {
    const context = idempotency.getStore();
    if (context) {
      try {
        state.keys.complete(context.key, context.request, status, body, state.now());
      } catch (error) {
        // Never silent: if the answer could not be recorded, a retry will re-run the request,
        // so the operator must be able to see that the at-most-once guarantee was degraded.
        log(`[idempotency] request ${context.requestId}: could not record completion for key ${context.key}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const text = JSON.stringify(body, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
    const cors = corsOriginFor(auth, req.headers['origin'], env);
    sendBuffer(req, res, status, MIME['.json']!, Buffer.from(text), {
      'cache-control': 'no-store',
      'x-request-id': requestId,
      ...(cors ? { 'access-control-allow-origin': cors, 'vary': 'Origin' } : {}),
    });
  }

  function errorBody(req: IncomingMessage, res: ServerResponse, err: unknown, requestId: string, method: string, path: string): void {
    if (err instanceof HttpError) {
      json(req, res, err.status, { error: err.message, requestId }, requestId);
      return;
    }
    const status = httpStatusForError(err);
    if (status === 500) {
      log(`[500] request ${requestId} ${method} ${path}: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
      json(req, res, 500, { error: 'internal error', requestId }, requestId);
      return;
    }
    json(req, res, status, { error: err instanceof Error ? err.message : String(err), requestId }, requestId);
  }

  function readBody(req: IncomingMessage): Promise<string> {
    return new Promise((resolveBody, reject) => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      let refused = false;
      req.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > MAX_BODY_BYTES) {
          // Refuse, but keep draining (discarding) so the 413 response can actually be sent —
          // destroying the socket here turns a clean refusal into a connection reset.
          if (!refused) { refused = true; chunks.length = 0; reject(new HttpError(413, `request body exceeds ${MAX_BODY_BYTES} bytes`)); }
          return;
        }
        if (!refused) chunks.push(chunk);
      });
      req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });
  }

  function serveStatic(req: IncomingMessage, res: ServerResponse, urlPath: string, requestId: string): void {
    const safe = normalize(urlPath).replace(/^(\.\.[/\\])+/, '');
    let filePath = join(dist, safe === '/' || safe === '' ? 'index.html' : safe);
    // Confinement is asserted, not assumed from normalize()+join() behaviour.
    if (filePath !== dist && !filePath.startsWith(dist + sep)) filePath = join(dist, 'index.html');
    if (!existsSync(filePath) || statSync(filePath).isDirectory()) filePath = join(dist, 'index.html');
    if (!existsSync(filePath)) {
      sendBuffer(req, res, 503, 'text/plain; charset=utf-8', Buffer.from('UI not built yet — run: npm run build:ui'), { 'x-request-id': requestId });
      return;
    }
    const type = MIME[extname(filePath)] ?? 'application/octet-stream';
    const hashedAsset = filePath.startsWith(join(dist, 'assets') + sep);
    sendBuffer(req, res, 200, type, readFileSync(filePath), {
      'cache-control': hashedAsset ? 'public, max-age=31536000, immutable' : 'no-cache',
      'x-request-id': requestId,
    });
  }

  /** Early refusals never read the request body; drain it so the refusal can actually be sent. */
  function discardBody(req: IncomingMessage): void {
    req.resume();
  }

  /**
   * `POST /api/session` — the one place a credential is allowed to arrive from a form, and the last
   * time the browser ever holds it. The token is verified exactly as a Bearer token is, then traded
   * for an opaque id in an `HttpOnly` cookie; the response carries the principal, never the token.
   *
   * `DELETE /api/session` — revoke the server-side session *and* clear the cookie with the same
   * name and attributes. Clearing without revoking would leave a replayable id behind.
   */
  async function handleSession(
    req: IncomingMessage,
    res: ServerResponse,
    requestId: string,
    method: string,
  ): Promise<void> {
    const secure = sessionCookieSecure(env);
    const presented = sessionIdFromRequest(req, env);
    if (presented) {
      const refusal = originRefusal(req, env);
      if (refusal) {
        discardBody(req);
        json(req, res, 403, { error: refusal, requestId }, requestId);
        return;
      }
    }
    if (method === 'DELETE') {
      const revoked = presented ? sessions.revoke(presented) : false;
      res.setHeader('set-cookie', clearedSessionCookie(secure));
      json(req, res, 200, { signedOut: revoked, ...(auth.enabled ? {} : { demo: true }) }, requestId);
      return;
    }
    if (!auth.enabled) {
      discardBody(req);
      json(req, res, 400, {
        error: 'this server runs in open demo mode — there is no token to exchange for a session',
        requestId,
      }, requestId);
      return;
    }
    const body = await readBody(req); // throws HttpError(413)
    let token = '';
    if (body.trim() !== '') {
      let parsed: unknown;
      try {
        parsed = JSON.parse(body);
      } catch {
        throw new RequestValidationError('request body is not valid JSON');
      }
      assertPayloadObject(parsed);
      const claimed = (parsed as Record<string, unknown>)['token'];
      if (typeof claimed !== 'string' || claimed.trim() === '') {
        throw new RequestValidationError('a session needs the access token as { "token": "…" }');
      }
      token = claimed;
    }
    const principal = token ? principalForToken(auth, token) : undefined;
    if (!principal) {
      // Deliberately identical for "missing" and "wrong": the answer must not confirm a token.
      json(req, res, 401, { error: 'that access token is not valid', requestId }, requestId);
      return;
    }
    const session = sessions.issue(principal);
    res.setHeader('set-cookie', sessionCookie(session.id, { secure, maxAgeSeconds: sessions.ttlSeconds }));
    json(req, res, 200, {
      principal: { name: principal.name, roles: principal.roles },
      expiresAt: new Date(session.expiresAt).toISOString(),
    }, requestId);
  }

  async function handleApi(req: IncomingMessage, res: ServerResponse, url: URL, requestId: string): Promise<boolean> {
    const path = url.pathname.replace(/^\/api/, '');
    const method = req.method ?? 'GET';
    // Authentication & authorisation (health stays public for load balancers).
    const publicHealth = method === 'GET' && path === '/health';
    // Authenticated early and cheaply: the principal names the rate-limit bucket, so a flood
    // is counted against whoever is sending it before any body byte is parsed.
    const authResult = publicHealth ? undefined : authenticate(auth, req, sessions, env);
    const principal = authResult?.principal;

    // 1) Rate limit — first, cheapest, and the only check an unauthenticated flood ever pays
    // for. Health is exempt: a load balancer probing a throttled process must still learn
    // whether it is alive.
    if (guard && !publicHealth) {
      const forwarded = req.headers['x-forwarded-for'];
      const clientKey = rateLimitClientKey({
        ...(principal ? { principal: principal.name } : {}),
        ...(req.socket.remoteAddress ? { remoteAddress: req.socket.remoteAddress } : {}),
        ...((Array.isArray(forwarded) ? forwarded[0] : forwarded) ? { forwardedFor: (Array.isArray(forwarded) ? forwarded[0] : forwarded)! } : {}),
        trustProxy: guardConfig.trustProxy,
      });
      const decision = guard.checkRate(clientKey, method);
      res.setHeader('x-ratelimit-limit', String(decision.limit));
      res.setHeader('x-ratelimit-remaining', String(decision.remaining));
      res.setHeader('x-ratelimit-reset', String(Math.ceil(decision.resetAfterMs / 1000)));
      if (!decision.allowed) {
        discardBody(req);
        res.setHeader('retry-after', String(Math.max(1, Math.ceil(decision.retryAfterMs / 1000))));
        res.setHeader('x-request-guard', 'rate-limited');
        json(req, res, 429, {
          error: `rate limit exceeded for this client (${decision.class} budget ${decision.limit}); retry after ${Math.max(1, Math.ceil(decision.retryAfterMs / 1000))}s`,
          requestId,
        }, requestId);
        return true;
      }
    }

    // 2) Browser sign-in/sign-out. Handled here, in the HTTP layer, so the domain dispatcher, its
    // route catalogue, the Bloom gate and the generated API reference are untouched by it.
    if (path === '/session' && (method === 'POST' || method === 'DELETE')) {
      await handleSession(req, res, requestId, method);
      return true;
    }

    // 3) Authentication, then 4) the Bloom filter + negative cache. Auth still precedes the
    // route gate, so an unauthenticated caller cannot use 404-vs-401 as a route oracle.
    if (!publicHealth) {
      if (!principal) {
        json(req, res, 401, { error: 'authentication required (sign in for a session, or send Authorization: Bearer …)', requestId }, requestId);
        return true;
      }
      // A cookie is attached by the browser automatically, so a state-changing call must prove it
      // came from this origin. Bearer calls keep their incidental protection: a cross-site caller
      // cannot set the header without a preflight, and CORS refuses one.
      if (authResult?.via === 'cookie') {
        const refusal = originRefusal(req, env);
        if (refusal) {
          discardBody(req);
          res.setHeader('x-request-guard', 'cross-origin');
          json(req, res, 403, { error: refusal, requestId }, requestId);
          return true;
        }
      }
      if (guard) {
        const query = url.searchParams.toString();
        const cached = guard.lookupNegative(method, path, query);
        if (cached.hit) {
          discardBody(req);
          res.setHeader('x-negative-cache', 'hit');
          const body = cached.body && typeof cached.body === 'object' ? cached.body as Record<string, unknown> : { error: 'no such endpoint' };
          json(req, res, cached.status, { ...body, requestId }, requestId);
          return true;
        }
        if (!guard.mightBeRoute(method, path)) {
          // Provably not an endpoint: no body parse, no authorisation, no dispatcher, no store.
          const body = { error: 'no such endpoint', path: url.pathname };
          guard.rememberNegative(method, path, query, 404, body);
          discardBody(req);
          res.setHeader('x-request-guard', 'bloom-miss');
          json(req, res, 404, { ...body, requestId }, requestId);
          return true;
        }
      }
    }

    let payload: Record<string, unknown> = {};
    if (method === 'POST') {
      const body = await readBody(req); // throws HttpError(413) — never swallowed into {}
      if (body.trim() !== '') {
        let parsed: unknown;
        try {
          parsed = JSON.parse(body);
        } catch {
          throw new RequestValidationError('request body is not valid JSON');
        }
        assertPayloadObject(parsed);
        payload = parsed;
      }
    }

    if (!publicHealth && principal && auth.enabled) {
      const refusal = authorize(principal, method, path, payload);
      if (refusal) {
        json(req, res, 403, { error: refusal, requestId }, requestId);
        return true;
      }
      // The audit actor is who authenticated, never a string the caller chose.
      if (method !== 'GET') payload = { ...payload, by: principal.name, __principal: principal.name };
    }
    // The partner dispatcher consumes this server-stamped context even for GET. Never trust
    // a same-named body field. Open demo mode permits simulated names and clearly says so.
    if (principal) payload = { ...payload, __partnerAuth: { name: principal.name, roles: principal.roles, demo: !auth.enabled } };

    const keyHeader = req.headers['idempotency-key'];
    const key = Array.isArray(keyHeader) ? keyHeader[0] : keyHeader;
    const mutating = method !== 'GET' && method !== 'OPTIONS';
    if (mutating && key) {
      const request = IdempotencyKeys.requestOf(method, path, payload);
      let answer;
      try {
        answer = state.keys.begin(key, request, state.now());
      } catch (error) {
        json(req, res, 400, { error: error instanceof IdempotencyError ? error.message : String(error), requestId }, requestId);
        return true;
      }
      if (answer.state === 'replay') {
        res.setHeader('idempotent-replay', 'true');
        json(req, res, answer.status, answer.body, requestId);
        return true;
      }
      if (answer.state === 'refused') {
        json(req, res, 409, { error: answer.detail, reason: answer.reason, requestId }, requestId);
        return true;
      }
      try {
        const handled = await idempotency.run({ key, request, requestId }, () =>
          handleApiKeyed(req, res, url, path, payload, requestId, method, principal),
        );
        if (!handled) {
          state.keys.abort(key);
          return false;
        }
        return true;
      } catch (error) {
        const status = httpStatusForError(error);
        const errBody = status === 500
          ? { error: 'internal error', requestId }
          : { error: error instanceof Error ? error.message : String(error), requestId };
        if (status === 500) log(`[500] request ${requestId} ${method} ${path}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
        try {
          state.keys.complete(key, request, status, errBody, state.now());
        } catch {
          state.keys.abort(key);
        }
        json(req, res, status, errBody, requestId);
        return true;
      }
    }
    return handleApiKeyed(req, res, url, path, payload, requestId, method, principal);
  }

  async function handleApiKeyed(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    path: string,
    payload: Record<string, unknown>,
    requestId: string,
    method: string,
    principal?: { name: string; roles: readonly string[] },
  ): Promise<boolean> {
    if (path.startsWith('/finance/')) {
      if (!financial || !auth.enabled || !principal) {
        json(req, res, 503, { error: 'durable financial book and authenticated financial roles are required; demo mutations are never accepted here', code: 'FINANCE_UNAVAILABLE', requestId }, requestId);
        return true;
      }
      const keyHeader = req.headers['idempotency-key'];
      try {
        const answer = await financial.dispatch(principal, method, path.slice('/finance'.length), url.searchParams, payload, Array.isArray(keyHeader) ? keyHeader[0] : keyHeader);
        if (answer.replayed) res.setHeader('idempotent-replay', 'true');
        if (answer.version !== undefined) res.setHeader('x-finance-version', String(answer.version));
        json(req, res, answer.status, answer.body, requestId);
      } catch (error) {
        if (error instanceof FinancialError) json(req, res, error.status, { error: error.message, code: error.code, requestId }, requestId);
        else { log(`[finance] request ${requestId} failed: ${error instanceof Error ? error.message : String(error)}`); json(req, res, 503, { error: 'financial storage unavailable; retry the same Idempotency-Key to resolve the outcome', code: 'OUTCOME_UNKNOWN', requestId }, requestId); }
      }
      return true;
    }
    const demoMutationsAllowed = !auth.enabled || env['PORTAL_ALLOW_DEMO'] === '1';
    if (demoMutationsAllowed && method === 'POST' && LEGACY_DEMO_FINANCIAL_MUTATIONS.has(path) && !req.headers['idempotency-key']) {
      json(req, res, 400, { error: 'Idempotency-Key is required for demo financial mutations; retries must replay the original request', code: 'IDEMPOTENCY_REQUIRED', requestId }, requestId);
      return true;
    }
    if (auth.enabled && env['PORTAL_ALLOW_DEMO'] !== '1' && method === 'POST' && LEGACY_DEMO_FINANCIAL_MUTATIONS.has(path)) {
      json(req, res, 403, { error: 'legacy in-memory financial mutation is disabled; use the durable /finance API', code: 'DEMO_MUTATION_DISABLED', requestId }, requestId);
      return true;
    }
    const result = await dispatchApiRoute(state, method, path, url.searchParams, payload);
    if (!result.handled) {
      // A Bloom false positive, or a method the path does not take: remember the 404 so the
      // repeat costs a map lookup instead of another dispatcher round-trip.
      guard?.rememberNegative(method, path, url.searchParams.toString(), 404, { error: 'no such endpoint', path: url.pathname });
      return false;
    }
    if (result.status >= 200 && result.status < 300) {
      // A write may have created what a negative denies; a read retires only its own key.
      guard?.noteSuccess(method, path, url.searchParams.toString());
    }
    let body = result.body;
    if (guard && method === 'GET' && path === '/health' && body && typeof body === 'object') {
      body = { ...(body as Record<string, unknown>), requestGuard: guard.stats() };
    }
    json(req, res, result.status, body, requestId);
    return true;
  }

  const server = createServer((req, res) => {
    const requestId = randomTokenHex(8);
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    if (req.method === 'OPTIONS') {
      const cors = corsOriginFor(auth, req.headers['origin'], env);
      res.writeHead(204, {
        ...(cors ? { 'access-control-allow-origin': cors, 'vary': 'Origin' } : {}),
        'access-control-allow-headers': 'content-type, authorization, idempotency-key',
        'access-control-allow-methods': 'GET,POST,DELETE,OPTIONS',
        'x-request-id': requestId,
      });
      res.end();
      return;
    }
    if (url.pathname.startsWith('/api')) {
      handleApi(req, res, url, requestId).then((handled) => {
        if (!handled) json(req, res, 404, { error: 'no such endpoint', path: url.pathname, requestId }, requestId);
      }).catch((err: unknown) => {
        if (!res.headersSent) errorBody(req, res, err, requestId, req.method ?? 'GET', url.pathname);
      });
      return;
    }
    serveStatic(req, res, url.pathname, requestId);
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  return server;
}

/** Production guardrails: no silent demo posture. Returns refusal sentences (empty = safe). */
export function productionRefusals(env: NodeJS.ProcessEnv = process.env): string[] {
  if (env['NODE_ENV'] !== 'production') return [];
  if (env['PORTAL_ALLOW_DEMO'] === '1') return []; // explicit demo is permitted, but never described as durable/live
  const refusals: string[] = [];
  if (!env['FINANCE_DATABASE_URL']?.trim()) refusals.push('FINANCE_DATABASE_URL is required; run the explicit financial migration and initialization before startup');
  if (!env['FINANCE_APPROVER_NAME']?.trim()) refusals.push('FINANCE_APPROVER_NAME must name the designated human approver');
  if (!loadAuthConfig(env).enabled) {
    refusals.push('authentication is not configured (set PORTAL_AUTH_TOKENS, or PORTAL_ALLOW_DEMO=1 to run the open demo on purpose)');
  }
  if (!env['PII_VAULT_SECRET']?.trim() && usingDemoVaultSecret()) {
    refusals.push('PII masking would run on the public demo vault secret (set PII_VAULT_SECRET from your KMS/secret store)');
  }
  return refusals;
}

const isMain = (() => {
  try {
    return process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();

if (isMain) {
  const refusals = productionRefusals();
  if (refusals.length > 0) {
    for (const refusal of refusals) console.error(`Refusing to start: ${refusal}`);
    process.exit(1);
  }
  const auth = loadAuthConfig();
  const state = createRuntimeState(1, undefined, process.env);
  const financialRuntime = await createFinancialRuntime(process.env);
  const server = createPortalServer({ auth, state, financial: financialRuntime?.service });
  server.listen(PORT, HOST, () => {
    console.log(`Insurance ERP API listening on http://${HOST}:${PORT}`);
    console.log(auth.enabled
      ? `Authentication: enabled (${auth.principals.size} principal(s)); actor identity is taken from the token.`
      : 'Authentication: DEMO MODE — the API is open. Set PORTAL_AUTH_TOKENS before exposing this beyond a demo.');
    const guardConfig = loadRequestGuardConfig();
    console.log(guardConfig.enabled
      ? `Request guard: on — rate limits read ${guardConfig.readCapacity} burst/${guardConfig.readRefillPerSecond} per s, write ${guardConfig.writeCapacity} burst/${guardConfig.writeRefillPerSecond} per s per client; Bloom filter over ${API_ROUTE_KEYS.length} routes; negative cache ${guardConfig.negativeMaxEntries} entries × ${guardConfig.negativeTtlMs} ms. Tune with PORTAL_RATE_*/PORTAL_NEGATIVE_CACHE_*, disable with PORTAL_REQUEST_GUARD=off.`
      : 'Request guard: OFF (PORTAL_REQUEST_GUARD=off) — no rate limiting, Bloom gate or negative caching.');
    if (usingDemoVaultSecret()) console.log('PII masking: demo vault secret (set PII_VAULT_SECRET in a real deployment).');
    const mail = state.mailer.status(process.env);
    console.log(mail.configured
      ? `Quotation email: LIVE via ${mail.transport} from ${mail.from}.`
      : `Quotation email: NOT DELIVERED (${mail.transport}) — ${mail.reason} Set MAIL_FROM and the GOOGLE_* credentials to send for real.`);
    console.log(financialRuntime ? 'Console state: in-memory demo world. Financial API: PostgreSQL durable book (explicitly migrated; no demo fallback).' : 'State: EXPLICIT DEMO ONLY — in-memory, simulated financial mutations; no durable postings.');
    financialRuntime?.startScheduler();
  });
  const shutdown = (signal: string) => {
    console.log(`${signal} received — closing…`);
    server.close(() => { void financialRuntime?.close().finally(() => process.exit(0)); });
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}
