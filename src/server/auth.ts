/**
 * Authentication & authorisation for the HTTP layer.
 *
 * Before this module existed, every governance gate in the domain (claims authority caps,
 * "an AI may never decline", the actuary/Shariah/board surplus approvals) was checked against
 * `by` / `role` / `isAi` strings the caller put in the request body — the caller graded their
 * own homework, and `POST /reset` wiped the world for anyone who could reach the port.
 *
 * Model, deliberately small (a deployment fronts this with its IdP/SSO and maps identities to
 * tokens here, or replaces this module with JWT verification against its issuer):
 *  - A **principal** `{ name, roles[] }` is derived server-side from a Bearer token. The audit
 *    actor (`by`) is then stamped from the principal, never trusted from the body.
 *  - **Auth is configured by environment**: `PORTAL_AUTH_TOKENS` (preferred) or a single
 *    `PORTAL_API_TOKEN`. With neither set the server runs in **demo mode** — open, loudly
 *    labelled in `/health` and at boot. `NODE_ENV=production` refuses demo mode unless
 *    `PORTAL_ALLOW_DEMO=1` is also set (see `assertProductionSafe` in main.ts).
 *  - **Authorisation** is a short, explicit table for the routes that move money or grant
 *    approvals. Everything else needs any authenticated principal.
 *
 * Token format for `PORTAL_AUTH_TOKENS`: `token=name:role1,role2;token2=name:role`
 * e.g. `s3cr3t…=alice@insurer:admin;tok…=claims-bot:claims-officer,ai-straight-through`.
 * Tokens are compared by SHA-256 digest with a constant-work comparison.
 *
 * **Two ways in, one credential store.**
 *  - A script, integration or mobile client sends `Authorization: Bearer <token>`. It holds the
 *    token itself and that is correct: nothing in a browser can read it.
 *  - A browser exchanges that token **once** at `POST /api/session` for an opaque session id kept
 *    in an `HttpOnly` cookie (`SESSION_COOKIE`). Injected script can drive the session but can no
 *    longer read, copy or exfiltrate the credential, and `DELETE /api/session` revokes it
 *    server-side — a static bearer token cannot be revoked at all.
 *
 * The cookie is `__Host-` prefixed whenever it is `Secure` (which requires `Path=/`, no `Domain`),
 * `SameSite=Lax` rather than `Strict` (the portal is linked from external systems and `Strict`
 * would drop the session on arrival) — and `Lax` alone is not a CSRF defence, so cookie-authenticated
 * unsafe methods are additionally Origin/Referer checked in `security.ts`.
 */
import { IncomingMessage } from 'node:http';
import { randomTokenHex, sha256Hex, timingSafeEqualHex } from '../core/hash.js';

export interface Principal {
  readonly name: string;
  readonly roles: readonly string[];
}

export interface AuthConfig {
  readonly enabled: boolean;
  /** token digest (sha256 hex) -> principal */
  readonly principals: ReadonlyMap<string, Principal>;
}

export const DEMO_PRINCIPAL: Principal = { name: 'demo-operator', roles: ['admin'] };

function parseTokens(spec: string): Map<string, Principal> {
  const out = new Map<string, Principal>();
  for (const entry of spec.split(';')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq < 1) throw new Error(`PORTAL_AUTH_TOKENS entry "${trimmed.slice(0, 12)}…" is not token=name:roles`);
    const token = trimmed.slice(0, eq).trim();
    const rest = trimmed.slice(eq + 1);
    const colon = rest.indexOf(':');
    const name = (colon >= 0 ? rest.slice(0, colon) : rest).trim();
    const roles = (colon >= 0 ? rest.slice(colon + 1) : 'operator').split(',').map((r) => r.trim()).filter(Boolean);
    if (!token || !name || roles.length === 0) throw new Error(`PORTAL_AUTH_TOKENS entry for "${name || '?'}" needs a token, a name and at least one role`);
    out.set(sha256Hex(token), { name, roles });
  }
  return out;
}

export function loadAuthConfig(env: NodeJS.ProcessEnv = process.env): AuthConfig {
  const multi = env['PORTAL_AUTH_TOKENS']?.trim();
  if (multi) return { enabled: true, principals: parseTokens(multi) };
  const single = env['PORTAL_API_TOKEN']?.trim();
  if (single) {
    return { enabled: true, principals: new Map([[sha256Hex(single), { name: 'api-operator', roles: ['admin'] }]]) };
  }
  return { enabled: false, principals: new Map() };
}

/**
 * The principal for this request, or `undefined` when auth is on and no valid credential arrived.
 *
 * A session cookie is only consulted when no `authorization` header is present: a caller that says
 * "here is my bearer token" and gets it wrong must not silently fall through to an ambient cookie.
 */
export type AuthVia = 'bearer' | 'cookie' | 'demo';

export interface AuthResult {
  readonly principal: Principal;
  /** How this request proved who it is — the CSRF rule applies to `'cookie'` only. */
  readonly via: AuthVia;
  /** The presented session id, when one was used; `revoke` needs it. */
  readonly sessionId?: string;
}

/** The principal a raw token belongs to, or `undefined`. Used by both credential paths. */
export function principalForToken(config: AuthConfig, token: string): Principal | undefined {
  const digest = sha256Hex(token.trim());
  for (const [known, principal] of config.principals) {
    if (timingSafeEqualHex(known, digest)) return principal;
  }
  return undefined;
}

export function authenticate(
  config: AuthConfig,
  req: IncomingMessage,
  sessions?: SessionStore,
  env: NodeJS.ProcessEnv = process.env,
): AuthResult | undefined {
  if (!config.enabled) return { principal: DEMO_PRINCIPAL, via: 'demo' };
  const header = req.headers['authorization'];
  const value = Array.isArray(header) ? header[0] : header;
  const match = value ? /^Bearer\s+(.+)$/i.exec(value.trim()) : null;
  if (match) {
    const principal = principalForToken(config, match[1]!);
    return principal ? { principal, via: 'bearer' } : undefined;
  }
  const sessionId = sessionIdFromRequest(req, env);
  const principal = sessionId ? sessions?.resolve(sessionId) : undefined;
  if (!principal || !sessionId) return undefined;
  return { principal, via: 'cookie', sessionId };
}

/**
 * Browser sessions.
 *
 * An opaque 256-bit id, never a token the client can forge: the store is the only authority, so an
 * entry deleted here ends the session everywhere at once. Entries are keyed by the SHA-256 of the
 * id, so even a dump of this map does not hand over usable cookies.
 *
 * In-memory by design, and honest about it: this server already rebuilds the whole demo world on
 * boot (see `main.ts`). A deployment that runs more than one instance must put this store behind
 * the same durable/shared backend as the domain state — the interface is the seam for that.
 */
export interface SessionStoreOptions {
  /** How long a browser session stays valid. Long enough for a shift, short enough to bound a stolen cookie. */
  readonly ttlMs?: number;
  /** Live sessions held at once; the oldest are dropped first. A cap, not a queue. */
  readonly maxSessions?: number;
  readonly now?: () => number;
}

export const DEFAULT_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const DEFAULT_MAX_SESSIONS = 500;

export class SessionStore {
  private readonly sessions = new Map<string, { principal: Principal; expiresAt: number }>();
  private readonly ttlMs: number;
  private readonly maxSessions: number;
  private readonly clock: () => number;

  constructor(options: SessionStoreOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_SESSION_TTL_MS;
    this.maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
    this.clock = options.now ?? (() => Date.now());
  }

  get ttlSeconds(): number {
    return Math.floor(this.ttlMs / 1000);
  }

  get size(): number {
    return this.sessions.size;
  }

  /** Issue a session for an already-authenticated principal. Returns the id to put in the cookie. */
  issue(principal: Principal): { id: string; expiresAt: number } {
    const now = this.clock();
    this.sweep(now);
    if (this.sessions.size >= this.maxSessions) {
      // Map iteration is insertion order, so the first key is the oldest live session.
      const oldest = this.sessions.keys().next();
      if (!oldest.done) this.sessions.delete(oldest.value);
    }
    const id = randomTokenHex(32);
    const expiresAt = now + this.ttlMs;
    this.sessions.set(sha256Hex(id), { principal, expiresAt });
    return { id, expiresAt };
  }

  resolve(id: string | undefined): Principal | undefined {
    if (!id) return undefined;
    const key = sha256Hex(id);
    const session = this.sessions.get(key);
    if (!session) return undefined;
    if (session.expiresAt <= this.clock()) {
      this.sessions.delete(key);
      return undefined;
    }
    return session.principal;
  }

  /** End one session now. Returns whether there was one to end. */
  revoke(id: string | undefined): boolean {
    return id ? this.sessions.delete(sha256Hex(id)) : false;
  }

  private sweep(now: number): void {
    for (const [key, session] of this.sessions) {
      if (session.expiresAt <= now) this.sessions.delete(key);
    }
  }
}

/**
 * `__Host-` is a browser-enforced promise: Secure, `Path=/`, and no `Domain`, so a sibling host
 * cannot set or overwrite it. Plain-HTTP LAN development opts out with `PORTAL_INSECURE_COOKIES=1`
 * and gets an unprefixed name, because a `__Host-` cookie without `Secure` is silently discarded.
 */
export const SESSION_COOKIE = 'portal_session';
export const HOST_SESSION_COOKIE = '__Host-portal_session';

export function sessionCookieSecure(env: NodeJS.ProcessEnv = process.env): boolean {
  return env['PORTAL_INSECURE_COOKIES'] !== '1';
}

export function sessionCookieName(secure: boolean): string {
  return secure ? HOST_SESSION_COOKIE : SESSION_COOKIE;
}

export interface SessionCookieOptions {
  readonly secure: boolean;
  readonly maxAgeSeconds: number;
}

/** The `Set-Cookie` value that starts a session. */
export function sessionCookie(id: string, options: SessionCookieOptions): string {
  return [
    `${sessionCookieName(options.secure)}=${id}`,
    'Path=/',
    'HttpOnly',
    ...(options.secure ? ['Secure'] : []),
    'SameSite=Lax',
    `Max-Age=${options.maxAgeSeconds}`,
  ].join('; ');
}

/** The `Set-Cookie` value that ends one: same name and attributes, no lifetime. */
export function clearedSessionCookie(secure: boolean): string {
  return [
    `${sessionCookieName(secure)}=`,
    'Path=/',
    'HttpOnly',
    ...(secure ? ['Secure'] : []),
    'SameSite=Lax',
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
  ].join('; ');
}

export function parseCookies(header: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 1) continue;
    const name = part.slice(0, eq).trim();
    const raw = part.slice(eq + 1).trim();
    if (!name) continue;
    try {
      out.set(name, decodeURIComponent(raw));
    } catch {
      out.set(name, raw);
    }
  }
  return out;
}

/** The session id presented by this request, whichever cookie name this deployment uses. */
export function sessionIdFromRequest(req: IncomingMessage, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const header = req.headers['cookie'];
  const value = Array.isArray(header) ? header[0] : header;
  const cookies = parseCookies(value);
  return cookies.get(sessionCookieName(sessionCookieSecure(env)))
    ?? cookies.get(SESSION_COOKIE)
    ?? cookies.get(HOST_SESSION_COOKIE);
}

const CLAIMS_ROLES = [
  'claims-officer', 'claims-manager', 'claim-officer', 'claim-manager',
  'settlement-officer', 'settlement-manager',
  'head-of-claims', 'chief-claims-officer', 'ai-straight-through',
];

const UNIT_LINKED_CUSTOMER_PATHS = new Set([
  '/unit-linked/preview', '/unit-linked/pay', '/unit-linked/allocations', '/unit-linked/switch',
]);

function has(principal: Principal, roles: readonly string[]): boolean {
  return principal.roles.includes('admin') || principal.roles.includes('administration') || roles.some((r) => principal.roles.includes(r));
}

/**
 * Authorise one call. Returns `null` when allowed, else the refusal sentence (HTTP 403).
 * Only consulted when auth is enabled; demo mode is open by definition and says so.
 */
export function authorize(
  principal: Principal,
  method: string,
  path: string,
  payload: Record<string, unknown>,
): string | null {
  // Partner accounts never inherit the unscoped console's broad reads or writes. Their
  // usable surface is the scoped portal, whose dispatcher checks partner/sub-channel claims.
  const partnerScoped = principal.roles.some((role) => role.toLowerCase().startsWith('partner:'));
  const partnerOperator = principal.roles.some((role) => ['partner-agent', 'partner-supervisor', 'partner-manager', 'partner-senior-manager', 'partner-viewer'].includes(role));
  if (partnerOperator && !partnerScoped && path !== '/health') return 'partner roles require a partner:<ID> scope claim';
  if (partnerScoped && path !== '/health' && !path.startsWith('/partner-portal/')) {
    return 'partner principals may only use the scoped partner portal';
  }
  if (path.startsWith('/partner-portal/')) {
    const internal = ['admin', 'administration', 'partner-insurer', 'partner-underwriter', 'partner-finance'];
    const partnerRoles = ['partner-agent', 'partner-supervisor', 'partner-manager', 'partner-senior-manager', 'partner-viewer'];
    if (partnerScoped ? !principal.roles.some((role) => partnerRoles.includes(role)) : !principal.roles.some((role) => internal.includes(role))) {
      return 'partner portal requires an explicitly scoped partner role or an insurer portal role';
    }
    return null; // operation-specific authority and record scope are checked by the dispatcher
  }
  if (method === 'GET' || method === 'OPTIONS') return null;
  if (path.startsWith('/fund-management/')) {
    const configure = ['/fund-management/funds/create', '/fund-management/funds/update', '/fund-management/funds/status'].includes(path);
    const operate = ['/fund-management/instruments', '/fund-management/prices', '/fund-management/valuations'].includes(path);
    const readRoles = ['fund-investment-officer', 'fund-investment-manager', 'fund-configuration'];
    if (configure && !has(principal, ['fund-investment-manager', 'fund-configuration'])) {
      return 'fund setup and lifecycle changes require a fund investment or configuration manager';
    }
    if (operate && !has(principal, readRoles)) {
      return 'fund prices and valuations require an authorised fund investment role';
    }
    if (!configure && !operate && !has(principal, readRoles)) {
      return 'fund management reports require an authorised fund investment role';
    }
  }
  if (path !== '/roundup/preview' && path.startsWith('/roundup/') && !has(principal, ['supervisor', 'retention-officer', 'retention-manager', 'endorsement-officer', 'endorsement-supervisor'])) {
    return 'unit-linked servicing requires an authorised servicing role';
  }
  if (path === '/funds/valuation') {
    return has(principal, ['supervisor', 'retention-officer', 'retention-manager', 'endorsement-officer', 'endorsement-supervisor', 'fund-investment-officer', 'fund-investment-manager', 'fund-configuration'])
      ? null
      : 'NAV publication requires an authorised fund or servicing role';
  }
  if (path === '/unit-linked/charges') {
    return has(principal, ['fund-investment-manager', 'fund-configuration'])
      ? null
      : 'ad-hoc charge configuration requires a fund investment or configuration manager';
  }
  if (path.startsWith('/unit-linked/')) {
    const customerAction = UNIT_LINKED_CUSTOMER_PATHS.has(path) && principal.roles.includes('direct-customer');
    if (!customerAction && !has(principal, ['supervisor', 'retention-officer', 'retention-manager', 'endorsement-officer', 'endorsement-supervisor', 'fund-investment-officer', 'fund-investment-manager', 'fund-configuration'])) {
      return 'unit-linked servicing requires an authorised servicing role or the policy owner';
    }
  }
  if (path === '/reset' && !principal.roles.includes('admin') && !principal.roles.includes('administration')) {
    return 'resetting the world requires an admin principal';
  }
  if (path.startsWith('/master/') && !has(principal, ['master-admin', 'configurator', 'fund-configuration'])) {
    return 'master settings require a master-admin, configurator or admin principal';
  }
  if (path.startsWith('/distribution/') && !has(principal, [
    'master-admin', 'configurator', 'configuration-analyst',
    'omni-channel-coordinator', 'partner-coordinator', 'sub-channel-coordinator',
  ])) {
    return 'distribution configuration requires a configuration analyst or coordinator principal';
  }
  if (path.startsWith('/claims/')) {
    if (!has(principal, CLAIMS_ROLES)) return 'claims decisions require a claims authority role';
    const claimed = typeof payload['role'] === 'string' ? payload['role'] : undefined;
    if (claimed && !has(principal, [claimed])) {
      return `principal ${principal.name} may not act with role ${claimed}`;
    }
  }
  if (path === '/takaful/approve') {
    const gate = typeof payload['role'] === 'string' ? payload['role'] : 'actuary';
    if (!has(principal, [gate])) return `the ${gate} gate must be signed by a principal holding the ${gate} role`;
  }
  if (path === '/takaful/distribute' && !has(principal, ['board'])) {
    return 'distributing takaful surplus requires a board (or admin) principal';
  }
  if (path === '/ai/approve' && !has(principal, ['ai-governor', 'underwriter', 'underwriter-manager', 'claims-manager', 'claim-manager', 'supervisor'])) {
    return 'approving an AI action requires an ai-governor/underwriter/claims-manager (or admin) principal';
  }
  return null;
}

/**
 * CORS: an explicit allowlist from `PORTAL_CORS_ORIGIN` (comma-separated, or `*`). Unset, demo
 * mode allows `*` (local consoles), but an authenticated deployment allows no cross-origin
 * callers by default — the console is served same-origin by this process anyway.
 */
export function corsOriginFor(config: AuthConfig, reqOrigin: string | undefined, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const spec = env['PORTAL_CORS_ORIGIN']?.trim();
  if (!spec) return config.enabled ? undefined : '*';
  if (spec === '*') return '*';
  const allowed = spec.split(',').map((s) => s.trim()).filter(Boolean);
  return reqOrigin && allowed.includes(reqOrigin) ? reqOrigin : undefined;
}
