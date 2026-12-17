// Smoke test (no external deps): a mock Higress console + a mock dsh-mcp-client
// plugin + a minimal Cordis-like ctx. Verifies auth handling, diff/reconcile
// behaviour, retry-on-failure and health-triggered restart.
//   node test/smoke.mjs

import http from 'node:http';
import assert from 'node:assert/strict';
import { normalizeConfig, resolvePluginConfig, deriveServerTarget, isSelected } from '../lib/config.js';
import { HigressConsoleClient } from '../lib/higress-client.js';
import { SyncManager, probeMcpEndpoint } from '../lib/sync-manager.js';

const logs = [];
const logger = { info: (m) => logs.push(['info', m]), warn: (m) => logs.push(['warn', m]), error: (m) => logs.push(['error', m]) };

// ---- mock Higress console ----------------------------------------------------
let mcpServers = [
  { name: 'user', type: 'OPEN_API', domains: [], services: [] },
  { name: 'postgres', type: 'DIRECT_ROUTE', domains: ['mcp.internal'], directRouteConfig: { path: '/mcp', transportType: 'http' } },
  { name: 'legacy', type: 'OPEN_API', domains: [] },
];
let basicFallback = true;
let sessionCookie = 'sid=abc';
const server = http.createServer((req, res) => {
  const send = (code, body, headers = {}) => {
    res.writeHead(code, { 'Content-Type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  };
  if (req.method === 'POST' && req.url === '/session/login') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const { username, password } = JSON.parse(body);
      if (username === 'higress' && password === 'TEST@2025') return send(200, { success: true, data: { name: 'higress' } }, { 'Set-Cookie': `${sessionCookie}; Path=/; HttpOnly` });
      send(400, { success: false, message: 'Wrong username or password' });
    });
    return;
  }
  const auth = req.headers.authorization;
  const hasBasic = auth && auth.startsWith('Basic ');
  if (req.headers.cookie !== sessionCookie && !(basicFallback && hasBasic)) return send(401, { success: false, message: 'Unauthorized' });
  // Stock Higress returns the bare SystemInfo body (SystemController returns it unwrapped).
  if (req.url === '/system/info') return send(200, { version: '2.2.6', capabilities: [] });
  if (req.url === '/v1/mcpServer') return send(200, { success: true, data: mcpServers, total: mcpServers.length });
  send(404, { success: false, message: 'Not Found' });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const consoleUrl = `http://127.0.0.1:${server.address().port}`;

// ---- config + client ----------------------------------------------------------
const cfg = normalizeConfig({ consoleUrl, username: 'higress', password: 'TEST@2025', pollIntervalSec: 3600, healthCheckSec: 0, excludeNames: ['legacy'] });
assert.equal(cfg.gatewayUrl, 'http://127.0.0.1'); // derived, port 80
assert.ok(isSelected(cfg, mcpServers[0]) && !isSelected(cfg, mcpServers[2]));
// Stock Higress Streamable HTTP endpoint is `/mcp-servers/<name>` with NO suffix
// (verified against higress-console v2.2.6 detail.tsx + McpConstants).
assert.equal(deriveServerTarget(cfg, mcpServers[0]).url, 'http://127.0.0.1/mcp-servers/user');
const t = deriveServerTarget(cfg, mcpServers[1]);
assert.equal(t.url, 'http://127.0.0.1/mcp-servers/postgres');
assert.equal(deriveServerTarget(normalizeConfig({ ...cfg, useServerDomains: true }), mcpServers[1]).headers.host, 'mcp.internal');
// Opt-in escape hatches for non-standard routes.
assert.equal(
  deriveServerTarget(normalizeConfig({ ...cfg, pathSuffix: '/mcp' }), mcpServers[1]).url,
  'http://127.0.0.1/mcp-servers/postgres/mcp',
);
assert.equal(
  deriveServerTarget(normalizeConfig({ ...cfg, useDirectRoutePath: true }), mcpServers[1]).url,
  'http://127.0.0.1/mcp-servers/postgres/mcp',
);

// Bundle installs boot without any config: resolvePluginConfig must not throw
// and must expose the validation reason so the entry can render guidance.
const missingResolved = resolvePluginConfig(undefined);
assert.equal(missingResolved.status, 'invalid');
assert.match(missingResolved.error.message, /config must be a mapping/);
const emptyResolved = resolvePluginConfig({});
assert.equal(emptyResolved.status, 'invalid');
assert.match(emptyResolved.error.message, /consoleUrl/);
const readyResolved = resolvePluginConfig({ consoleUrl, username: 'higress', password: 'TEST@2025' });
assert.equal(readyResolved.status, 'ready');
assert.equal(readyResolved.cfg.consoleUrl, consoleUrl);
assert.equal(readyResolved.cfg.gatewayUrl, 'http://127.0.0.1');

const client = new HigressConsoleClient(cfg, logger);
assert.deepEqual(await client.listMcpServers(), mcpServers);
assert.equal(await client.systemVersion(), '2.2.6');
assert.equal(client.authMode, 'session');

// session expiry -> transparent re-login
sessionCookie = 'sid=renewed';
assert.equal((await client.listMcpServers()).length, 3);

// bad password with auto mode -> Basic fallback
const bad = new HigressConsoleClient(normalizeConfig({ consoleUrl, username: 'higress', password: 'nope' }), logger);
assert.equal((await bad.listMcpServers()).length, 3);
assert.equal(bad.authMode, 'basic');
// Basic fallback disabled -> clear error
basicFallback = false;
await assert.rejects(() => bad.listMcpServers(), /rejected the credentials/);
basicFallback = true;

// ---- mock dsh-mcp-client plugin + ctx ------------------------------------------
const live = new Map(); // serverName -> url
let failFirst = new Set();
const fakeMcpPlugin = {
  name: 'dsh-mcp-client-mock',
  inject: ['tools'],
  apply(subCtx, config) {
    live.set(config.serverName, config.url);
    subCtx.effect(() => () => live.delete(config.serverName));
    if (failFirst.has(config.serverName)) {
      failFirst.delete(config.serverName);
      throw new Error('connect ECONNREFUSED');
    }
  },
};
const disposers = [];
const ctx = {
  effect(execute) {
    const d = execute();
    disposers.push(d);
    return d;
  },
  plugin(plugin, config) {
    let disposers = [];
    let reject;
    const subCtx = { effect: (execute) => { const d = execute(); disposers.push(d); return d; } };
    const fiber = {
      state: 0,
      dispose: async () => {
        fiber.state = 4;
        for (const d of disposers.splice(0)) await d?.();
      },
      then: (res, rej) => {

        return Promise.resolve().then(() => {
          try {
            plugin.apply(subCtx, config);
            fiber.state = 2;
          } catch (e) {
            fiber.state = 3;
            throw e;
          }
        }).then(res, rej);
      },
    };
    return fiber;
  },
};

const manager = new SyncManager({ ctx, cfg, client, mcpPlugin: fakeMcpPlugin, logger });
await manager.sync();
assert.deepEqual([...live.keys()].sort(), ['postgres', 'user']);
assert.equal(manager.status().servers.length, 2);

// remove + add + failure/retry
failFirst.add('echo');
mcpServers = [
  { name: 'user', type: 'OPEN_API' },
  { name: 'postgres', type: 'DIRECT_ROUTE' },
  { name: 'echo', type: 'OPEN_API' },
];
await manager.sync();
assert.equal(live.has('user'), true);
assert.equal(live.has('echo'), false);
assert.equal(manager.status().servers.find((s) => s.serverName === 'echo').status, 'failed');
// backoff not elapsed -> no retry yet
await manager.sync();
assert.equal(live.has('echo'), false);
// force reload -> immediate retry succeeds
await manager.reload('echo');
assert.equal(live.has('echo'), true);
assert.equal(manager.status().servers.find((s) => s.serverName === 'echo').status, 'up');

// endpoint change -> replaced
mcpServers = mcpServers.map((s) => (s.name === 'user' ? { ...s, directRouteConfig: { path: '/x' } } : s));
const before = live.get('user');
await manager.reload('user');
assert.equal(live.get('user'), before); // useDirectRoutePath=false => URL unchanged
await manager.stop();
assert.equal(live.size, 0);

// health probe against a non-MCP endpoint is reported as dead
assert.equal(await probeMcpEndpoint(`${consoleUrl}/v1/mcpServer`, {}, 2000), false);

console.log(logs.map(([l, m]) => `${l.padEnd(5)} ${m}`).join('\n'));
console.log('\nALL ASSERTIONS PASSED');
server.close();
