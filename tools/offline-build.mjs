/**
 * Build `demo/offline.html`: the real console, in one file, with no server and no tunnel.
 *
 * It inlines the built UI bundle and installs a fetch shim that replays the API conversation
 * recorded by tools/offline-record.mjs. The result is the actual product — every tab, every panel,
 * every number a real engine produced — that opens from a file, an email attachment or a static
 * host, with no token, no port and no sandbox.
 *
 * Two honest labels are built in: a banner saying the page is a replay, and a note on any endpoint
 * that was not captured. Buttons still work; they show the recorded response.
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';

const ROOT = process.cwd();
const dist = resolve(ROOT, 'dist/index.html');
if (!existsSync(dist)) throw new Error('build the app first: npm run build');
const responsesPath = resolve(ROOT, 'demo/offline-responses.json');
const record = JSON.parse(readFileSync(responsesPath, 'utf8'));

const routesServerPath = resolve(ROOT, 'dist-server/core/routes.js');
if (existsSync(routesServerPath)) {
  const require = createRequire(import.meta.url);
  const { createRuntimeState, dispatchApiRoute } = require(routesServerPath);
  const beforeRefresh = JSON.stringify({ ...record, capturedAt: '' });
  const freshPaths = [
    '/world',
    '/fund-management',
    '/distribution/config',
    '/reconciliation',
    '/roundup',
    '/unit-linked/statements',
    '/security/rbac',
    '/master/age-calculation',
    '/themes',
    '/batch',
    '/whats-new',
    '/warehouse',
    '/funds-accounting',
    '/super-funds',
    '/erp/settings',
    '/tour',
    '/guide',
    '/master/email',
    '/master/providers',
  ];
  function fnvBodyHash(text) {
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i += 1) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16).padStart(8, '0');
  }
  const fixedNow = '2026-10-20T00:00:00.000Z';
  const realDateNow = Date.now;
  Date.now = () => Date.parse(fixedNow);
  const OrigDate = globalThis.Date;
  // Freeze generated timestamps during deterministic offline snapshot synthesis so `git diff` stays clean
  class DeterministicDate extends OrigDate {
    constructor(...args) {
      if (args.length === 0) super(fixedNow);
      else super(...args);
    }
    static now() { return OrigDate.parse(fixedNow); }
  }
  globalThis.Date = DeterministicDate;
  try {
    const state = createRuntimeState(1);
    for (const p of freshPaths) {
      const res = await dispatchApiRoute(state, 'GET', p, new URLSearchParams(), {});
      const serialized = JSON.parse(
        JSON.stringify(res.body, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)),
      );
      record.responses[`GET /api${p}`] = { status: res.status, body: serialized };
    }
    // Remove any multi-snapshot session keys so offline-responses.json stays compact (< 2 MB)
    for (const k of Object.keys(record.responses)) {
      if (k.startsWith('POST /api/security/session')) delete record.responses[k];
    }
  } finally {
    globalThis.Date = OrigDate;
    Date.now = realDateNow;
  }
  // Deterministic output: only rewrite (and only then re-stamp capturedAt) when a recorded
  // answer actually changed — otherwise every `npm run verify` dirties the tree and CI cannot
  // tell real demo drift from clock noise.
  const stamped = { ...record, capturedAt: new Date().toISOString() };
  if (JSON.stringify({ ...stamped, capturedAt: '' }) !== beforeRefresh) {
    writeFileSync(responsesPath, JSON.stringify(stamped, null, 2));
    Object.assign(record, stamped);
  }
}

const html = readFileSync(dist, 'utf8');
const m = html.match(/src="(\/assets\/[^"]+\.js)"/);
if (!m) throw new Error('no bundle found in dist/index.html');
const bundlePath = resolve(ROOT, 'dist', m[1].replace(/^\//, ''));
const bundle = readFileSync(bundlePath, 'utf8');
// Vite can turn the PDF writer's `\\n` escapes into literal newlines inside a template literal.
// Escape only the two intentional PDF xref spaces so the generated HTML has no trailing whitespace
// without changing the bytes produced by renderPdf().
const bundleSafe = bundle.replace(/<\/script/gi, '<\\/script')
  .replaceAll('0000000000 65535 f \n', '0000000000 65535 f\\x20\n')
  .replaceAll('00000 n \n', '00000 n\\x20\n');
// Vite extracts imported CSS. The offline file must carry it, not refer to a server-only /assets URL.
const cssPaths = [...html.matchAll(/href="(\/assets\/[^"]+\.css)"/g)].map((match) => match[1]);
const cssSafe = cssPaths.map((path) => readFileSync(resolve(ROOT, 'dist', path.replace(/^\//, '')), 'utf8'))
  .join('\n').replace(/<\/style/gi, '<\\/style');

const captured = new Set(Object.keys(record.responses));
const shim = `
/* ------------------------------------------------------------------ offline replay */
/* The console talks to /api/*. Here that conversation is answered from the recording made by
   tools/offline-record.mjs against the live engine, so the product can be demonstrated with no
   server, no port and no tunnel token. */
(function () {
  var RESPONSES = ${JSON.stringify(record.responses)};
  var CAPTURED_AT = ${JSON.stringify(record.capturedAt)};
  var realFetch = window.fetch ? window.fetch.bind(window) : null;
  var recordedWorldResponse = RESPONSES['GET /api/world'];
  var recordedWorld = recordedWorldResponse && (recordedWorldResponse.body || recordedWorldResponse);
  var activeRoleId = recordedWorld && recordedWorld.security ? (recordedWorld.security.activeRoleId || recordedWorld.security.activeProfileId || 'administration') : 'administration';

  function canReadFundManagement(role) {
    return role === 'admin' || role === 'administration' || role === 'fund-investment-officer' || role === 'fund-investment-manager' || role === 'fund-configuration';
  }
  function canConfigureFundManagement(role) {
    return role === 'admin' || role === 'administration' || role === 'fund-investment-manager' || role === 'fund-configuration';
  }
  function worldForRole(world, role) {
    if (!world) return world;
    return Object.assign({}, world, {
      security: Object.assign({}, world.security, { activeRoleId: role, activeProfileId: role }),
      fundManagement: canReadFundManagement(role) ? world.fundManagement : null,
    });
  }
  function fundManagementAllowed(path, role) {
    if (path === '/api/fund-management' || path === '/api/fund-management/look-through' || path === '/api/fund-management/reports') return canReadFundManagement(role);
    if (path === '/api/fund-management/funds/create' || path === '/api/fund-management/funds/update' || path === '/api/fund-management/funds/status') return canConfigureFundManagement(role);
    return canReadFundManagement(role);
  }

  function reply(body, status) {
    return Promise.resolve({
      ok: (status || 200) < 400,
      status: status || 200,
      statusText: 'OK',
      headers: { get: function () { return 'application/json'; } },
      json: function () { return Promise.resolve(body); },
      text: function () { return Promise.resolve(JSON.stringify(body)); },
    });
  }

  window.fetch = function (input, init) {
    var url = typeof input === 'string' ? input : (input && input.url) || '';
    var method = ((init && init.method) || (input && input.method) || 'GET').toUpperCase();
    var path = url;
    try { path = new URL(url, window.location.href).pathname; } catch (e) { /* keep as-is */ }

    if (path.indexOf('/api') !== 0) return realFetch ? realFetch(input, init) : reply({}, 404);
    if (path.indexOf('/api/fund-management') === 0 && !fundManagementAllowed(path, activeRoleId)) {
      return reply({ error: 'Fund Management access is not available to the selected role' }, 403);
    }
    if (path === '/api/world' && recordedWorld) {
      return reply(worldForRole(recordedWorld, activeRoleId), 200);
    }

    var sent = (init && init.body) || (input && input.body) || null;
    if (method === 'POST' && path === '/api/security/session' && RESPONSES['GET /api/world']) {
      try {
        var reqObj = JSON.parse(String(sent || '{}'));
        var picked = (recordedWorld.security && (recordedWorld.security.roles || recordedWorld.security.profiles) || []).find(function (p) { return p.id === reqObj.profileId; })
          || (recordedWorld.security && (recordedWorld.security.roles || recordedWorld.security.profiles) || [])[0];
        activeRoleId = picked ? picked.id : 'administration';
        var nextWorld = worldForRole(recordedWorld, activeRoleId);
        RESPONSES['GET /api/world'] = { status: 200, body: nextWorld };
        return reply({ profile: picked, security: nextWorld.security, world: nextWorld }, 200);
      } catch (_e) { /* fall through */ }
    }

    function bodyHash(text) {
      var h = 0x811c9dc5;
      for (var i = 0; i < text.length; i += 1) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
      return ('0000000' + h.toString(16)).slice(-8);
    }
    var bare = method + ' ' + path;
    var key = sent === null ? bare : bare + ' ' + bodyHash(String(sent));
    if (!Object.prototype.hasOwnProperty.call(RESPONSES, key)) key = bare;
    if (Object.prototype.hasOwnProperty.call(RESPONSES, key)) {
      var recorded = RESPONSES[key];
      // Recorded refusals replay as refusals, so the console shows the same error card it showed live.
      return reply(recorded.body !== undefined ? recorded.body : recorded, recorded.status || 200);
    }

    return reply({
      offline: true,
      note: 'This action was not captured in the replay. Everything on this page is real engine ' +
            'output recorded at ' + CAPTURED_AT + '; run the live app (npm start) for stateful actions.',
      endpoint: key,
    }, 200);
  };

  window.__OFFLINE__ = { capturedAt: CAPTURED_AT, endpoints: Object.keys(RESPONSES).sort(), base: ${JSON.stringify(record.base)} };

  document.addEventListener('DOMContentLoaded', function () {
    var bar = document.createElement('div');
    bar.setAttribute('data-offline-banner', 'true');
    bar.style.cssText = [
      'position:fixed', 'top:0', 'left:0', 'right:0', 'z-index:99999',
      'background:linear-gradient(90deg,#0f2a1d,#123b28)', 'color:#d9ffe9',
      'border-bottom:1px solid #1f5a3c', 'padding:7px 12px',
      'font:12.5px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif',
      'display:flex', 'gap:12px', 'align-items:center', 'flex-wrap:wrap',
    ].join(';');
    var stamp = new Date(CAPTURED_AT).toUTCString();
    bar.innerHTML =
      '<strong style="color:#6ff0b0">Offline demo replay</strong>' +
      '<span>Recorded API responses with the explicit browser-local, in-memory demo runtime — built ' + stamp + '. Changes are local to this page and discarded on reload; use npm start for server state.</span>';
    document.body.insertBefore(bar, document.body.firstChild);
    document.body.style.paddingTop = '38px';
  });
})();
`;

const out = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
    <title>Central Insurance ERP — offline replay</title>
    <style>${cssSafe}</style>
    <script>${shim}</script>
    <script type="module">${bundleSafe}</script>
  </head>
  <body>
    <div id="root"></div>
  </body>
</html>
`;

mkdirSync(resolve(ROOT, 'demo'), { recursive: true });
writeFileSync(resolve(ROOT, 'demo/offline.html'), out);
const kb = (out.length / 1024).toFixed(0);
console.log(`demo/offline.html written: ${kb} KB, ${captured.size} endpoint(s) replayed, bundle ${(bundle.length / 1024).toFixed(0)} KB`);
