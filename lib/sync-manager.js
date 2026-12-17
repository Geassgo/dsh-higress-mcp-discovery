// Reconciliation loop: Higress MCP server list  ->  live @deepseek-ai/dsh-mcp-client instances.
//
// Model (same shape as a controller):
//   observe  : GET /v1/mcpServer from the Higress console
//   diff     : desired set (filtered, URL derived) vs. live entries
//   act      : spawn / replace / dispose dsh-mcp-client fibers via ctx.plugin()
//   repair   : retry failed activations with exponential backoff; probe live
//              endpoints and restart instances whose reconnect budget is spent
//
// Why we still need our own retry/restart on top of dsh-mcp-client's built-in
// reconnect: for streamable-http servers the client only reconnects after a
// transport close, gives up after `reconnect.maxAttempts`, and never retries
// a server that was unreachable at activation time (it just activates with
// zero tools unless failOnStartupError is set). We set failOnStartupError so
// a down server surfaces as a rejected fiber we can retry deterministically.

import { isSupportedHigress } from './higress-client.js';
import { deriveServerTarget, isSelected } from './config.js';

class TimeoutError extends Error {
  constructor(ms) {
    super(`timed out after ${ms}ms`);
    this.code = 'TIMEOUT';
  }
}

function withTimeout(promise, ms) {
  let timer;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError(ms)), ms);
  });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

/** Cheap liveness check: a real MCP `initialize` against the streamable endpoint. */
export async function probeMcpEndpoint(url, headers = {}, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...headers,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'dsh-higress-mcp-discovery', version: '0.1.0' },
        },
      }),
      signal: controller.signal,
    });
    // Streamable responses may be an SSE stream; release the socket immediately.
    try {
      await res.body?.cancel();
    } catch {
      /* ignore */
    }
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export class SyncManager {
  #ctx;
  #cfg;
  #client;
  #mcpPlugin;
  #logger;
  #entries = new Map(); // higress name -> entry
  #timer = null;
  #healthTimer = null;
  #syncing = false;
  #stopped = false;
  #consecutiveErrors = 0;

  constructor({ ctx, cfg, client, mcpPlugin, logger }) {
    this.#ctx = ctx;
    this.#cfg = cfg;
    this.#client = client;
    this.#mcpPlugin = mcpPlugin;
    this.#logger = logger;
    this.lastSyncAt = 0;
    this.lastError = null;
  }

  get client() {
    return this.#client;
  }

  get config() {
    return this.#cfg;
  }

  async start() {
    const version = await this.#client.systemVersion();
    if (version) {
      this.#logger.info(`[higress-mcp-discovery] Higress console ${this.#cfg.consoleUrl} reports version ${version} (auth: ${this.#client.authMode})`);
      if (!isSupportedHigress(version)) {
        this.#logger.warn(`[higress-mcp-discovery] Higress ${version} is older than the supported baseline 2.2.6; the /v1/mcpServer API may behave differently`);
      }
    }
    await this.sync();

    this.#timer = setInterval(() => {
      this.sync().catch((err) => this.#logger.error(`[higress-mcp-discovery] sync crashed: ${err?.message ?? err}`));
    }, this.#cfg.pollIntervalSec * 1000);
    this.#timer.unref?.();

    if (this.#cfg.healthCheckSec > 0) {
      this.#healthTimer = setInterval(() => {
        this.healthCheck().catch((err) => this.#logger.error(`[higress-mcp-discovery] health check crashed: ${err?.message ?? err}`));
      }, this.#cfg.healthCheckSec * 1000);
      this.#healthTimer.unref?.();
    }
  }

  async stop() {
    this.#stopped = true;
    clearInterval(this.#timer);
    clearInterval(this.#healthTimer);
    await Promise.all([...this.#entries.values()].map((e) => this.#disposeEntry(e, 'plugin unloading')));
    this.#entries.clear();
  }

  /** One reconciliation pass (safe to call concurrently; re-entrant calls are skipped). */
  async sync() {
    if (this.#syncing || this.#stopped) return this.status();
    this.#syncing = true;
    try {
      const servers = await this.#client.listMcpServers();
      this.#consecutiveErrors = 0;
      this.lastSyncAt = Date.now();
      this.lastError = null;

      // ---- diff -------------------------------------------------------------
      const desired = new Map();
      for (const server of servers) {
        if (!isSelected(this.#cfg, server)) continue;
        try {
          desired.set(server.name, { server, ...deriveServerTarget(this.#cfg, server) });
        } catch (err) {
          this.#logger.warn(`[higress-mcp-discovery] skipping MCP server "${server.name}": ${err?.message ?? err}`);
        }
      }

      for (const [name, entry] of this.#entries) {
        if (desired.has(name)) continue;
        if (this.#cfg.removeOrphans) {
          await this.#disposeEntry(entry, 'removed from Higress');
        } else {
          entry.orphan = true; // keep serving, flagged in status
        }
      }

      for (const [name, d] of desired) {
        const entry = this.#entries.get(name);
        if (!entry) {
          await this.#spawn(d);
          continue;
        }
        entry.orphan = false;

        const changed = entry.url !== d.url || JSON.stringify(entry.headers) !== JSON.stringify(d.headers);
        if (changed) {
          await this.#disposeEntry(entry, `endpoint changed to ${d.url}`);
          await this.#spawn(d);
          continue;
        }
        if (entry.status === 'failed' && Date.now() >= entry.nextRetryAt) {
          await this.#respawn(entry, 'retrying after activation failure');
        } else if (entry.status === 'activating' && Date.now() - entry.since > this.#cfg.activateTimeoutMs * 2) {
          await this.#respawn(entry, 'activation stalled (dependencies or server not ready)');
        }
      }
    } catch (err) {
      this.lastError = err?.message ?? String(err);
      this.#consecutiveErrors++;
      // Log the first failure, then every 10th, to avoid flooding on long outages.
      if (this.#consecutiveErrors === 1 || this.#consecutiveErrors % 10 === 0) {
        this.#logger.warn(`[higress-mcp-discovery] sync #${this.#consecutiveErrors} failed: ${this.lastError}`);
      }
    } finally {
      this.#syncing = false;
    }
    return this.status();
  }

  /** Probe every live endpoint; restart instances that keep failing. */
  async healthCheck() {
    for (const entry of this.#entries.values()) {
      if (entry.status !== 'up') continue;
      const alive = await probeMcpEndpoint(entry.url, entry.headers, this.#cfg.probeTimeoutMs);
      if (alive) {
        entry.healthFailures = 0;
        continue;
      }
      entry.healthFailures++;
      if (entry.healthFailures < this.#cfg.healthFailuresBeforeRestart) {
        this.#logger.warn(`[higress-mcp-discovery] "${entry.serverName}" health probe failed (${entry.healthFailures}/${this.#cfg.healthFailuresBeforeRestart})`);
        continue;
      }
      entry.healthFailures = 0;
      await this.#respawn(entry, 'endpoint unhealthy; restarting MCP client to force reconnect');
    }
  }

  /** Force an immediate reconnect for one server (by Higress name) or for all. */
  async reload(name = '') {
    const targets = name ? [this.#entries.get(name)].filter(Boolean) : [...this.#entries.values()];
    if (name && targets.length === 0) {
      throw new Error(`unknown MCP server "${name}"`);
    }
    for (const entry of targets) {
      await this.#respawn(entry, 'manual reload');
    }
    return this.status();
  }

  status() {
    const now = Date.now();
    return {
      consoleUrl: this.#cfg.consoleUrl,
      gatewayUrl: this.#cfg.gatewayUrl,
      authMode: this.#client.authMode,
      lastSyncAt: this.lastSyncAt ? new Date(this.lastSyncAt).toISOString() : null,
      lastError: this.lastError,
      servers: [...this.#entries.values()].map((e) => ({
        name: e.higressName,
        serverName: e.serverName,
        type: e.type,
        url: e.url,
        status: e.status,
        failures: e.failures,
        lastError: e.lastError,
        orphan: e.orphan === true,
        nextRetryInSec: e.status === 'failed' ? Math.max(0, Math.ceil((e.nextRetryAt - now) / 1000)) : 0,
      })),
    };
  }

  renderStatus() {
    const s = this.status();
    const lines = [
      `Higress MCP discovery  console=${s.consoleUrl}  gateway=${s.gatewayUrl}  auth=${s.authMode}`,
      `last sync: ${s.lastSyncAt ?? 'never'}${s.lastError ? `  ERROR: ${s.lastError}` : ''}`,
      `servers: ${s.servers.length}`,
    ];
    for (const e of s.servers) {
      const extra = [];
      if (e.failures) extra.push(`failures=${e.failures}`);
      if (e.status === 'failed') extra.push(`retry in ${e.nextRetryInSec}s`);
      if (e.orphan) extra.push('orphan');
      if (e.lastError) extra.push(e.lastError);
      lines.push(`  [${e.status}] ${e.serverName} (${e.type ?? '?'}) -> ${e.url}${extra.length ? '  ' + extra.join(', ') : ''}`);
    }
    return lines.join('\n');
  }

  // ---- internals -----------------------------------------------------------

  #mcpConfig(entry) {
    const cfg = {
      serverName: entry.serverName,
      transport: this.#cfg.transport,
      url: entry.url,
      toolCallTimeoutMs: this.#cfg.toolCallTimeoutMs,
      // Surface an unreachable server as a rejected activation so we can retry.
      failOnStartupError: true,
      reconnect: { ...this.#cfg.reconnect },
    };
    if (Object.keys(entry.headers).length > 0) cfg.headers = entry.headers;
    return cfg;
  }

  async #spawn(d) {
    const entry = {
      higressName: d.server.name,
      serverName: d.serverName,
      type: d.server.type,
      url: d.url,
      headers: d.headers,
      fiber: null,
      status: 'activating',
      since: Date.now(),
      failures: 0,
      nextRetryAt: 0,
      lastError: null,
      healthFailures: 0,
      orphan: false,
    };
    this.#entries.set(d.server.name, entry);
    await this.#activate(entry);
  }

  async #respawn(entry, reason) {
    this.#logger.info(`[higress-mcp-discovery] "${entry.serverName}": ${reason}`);
    await this.#disposeFiber(entry);
    await this.#activate(entry);
  }

  async #activate(entry) {
    entry.status = 'activating';
    entry.since = Date.now();
    let fiber;
    try {
      fiber = this.#ctx.plugin(this.#mcpPlugin, this.#mcpConfig(entry));
    } catch (err) {
      this.#markFailed(entry, err);
      return;
    }
    entry.fiber = fiber;

    // Observe the fiber's own lifecycle promise so a late success/failure after
    // our activation timeout is still reflected in status.
    const settled = Promise.resolve(fiber);
    settled.then(
      () => {
        if (entry.fiber === fiber && entry.status === 'activating') this.#markUp(entry);
      },
      (err) => {
        if (entry.fiber === fiber && entry.status === 'activating') this.#markFailed(entry, err);
      },
    );

    try {
      await withTimeout(settled, this.#cfg.activateTimeoutMs);
      this.#markUp(entry);
    } catch (err) {
      if (err?.code === 'TIMEOUT') {
        // Dependencies (ctx.tools / ctx.mcp) may not be provided yet; leave the
        // fiber alive and let the next sync passes decide (stalled => respawn).
        return;
      }
      // The rejection handler above may have recorded this failure already;
      // only the first observer counts it so the backoff is not doubled.
      if (entry.status === 'activating') this.#markFailed(entry, err);
    }
  }

  #markUp(entry) {
    if (entry.status === 'up') return;
    entry.status = 'up';
    entry.failures = 0;
    entry.lastError = null;
    entry.healthFailures = 0;
    this.#logger.info(`[higress-mcp-discovery] registered "${entry.serverName}" (${entry.type ?? '?'}) -> ${entry.url}; tools appear as mcp__${entry.serverName}__*`);
  }

  #markFailed(entry, err) {
    entry.failures++;
    entry.lastError = err?.message ?? String(err);
    entry.status = 'failed';
    const delay = Math.min(this.#cfg.retryMaxDelayMs, this.#cfg.retryInitialDelayMs * 2 ** (entry.failures - 1));
    entry.nextRetryAt = Date.now() + delay;
    this.#logger.warn(
      `[higress-mcp-discovery] "${entry.serverName}" failed to activate (attempt ${entry.failures}): ${entry.lastError}; ` +
        `retry in ${Math.round(delay / 1000)}s` +
        (/duplicate|already/i.test(entry.lastError) ? ' (a serverName collision? set serverNamePrefix or serverOverrides.<name>.serverName)' : ''),
    );
    this.#disposeFiber(entry).catch(() => {});
  }

  async #disposeFiber(entry) {
    const fiber = entry.fiber;
    entry.fiber = null;
    if (!fiber) return;
    try {
      await fiber.dispose();
    } catch {
      /* fiber may already be disposed */
    }
  }

  async #disposeEntry(entry, reason) {
    await this.#disposeFiber(entry);
    this.#entries.delete(entry.higressName);
    this.#logger.info(`[higress-mcp-discovery] unregistered "${entry.serverName}" (${reason})`);
  }
}
