// Higress console REST client (management plane).
//
// Endpoints (Higress console >= 2.2.x, see https://higress.ai/swagger):
//   POST /session/login  { username, password }  -> Set-Cookie session
//   GET  /v1/mcpServer                          -> PaginatedResponse { success, data: McpServer[], total, ... }
//   GET  /system/info                           -> SystemInfo { version, capabilities } (raw body, NOT Response-wrapped)
//
// Auth strategy: the console accepts either a session cookie issued by
// /session/login or HTTP Basic auth (admin account) when the "Basic
// authentication fallback" is enabled. `authMode: 'auto'` tries session login
// first and silently falls back to Basic when login is impossible.

const MIN_SUPPORTED_VERSION = [2, 2, 6];

function parseVersion(version) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(version ?? ''));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

export function compareVersion(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

export function isSupportedHigress(version) {
  const v = parseVersion(version);
  return v ? compareVersion(v, MIN_SUPPORTED_VERSION) >= 0 : true; // unknown => do not block
}

export class HigressConsoleClient {
  #cfg;
  #logger;
  #cookie = '';
  #authMode; // resolved auth mode: 'session' | 'basic'
  #loginError = null;

  constructor(cfg, logger) {
    this.#cfg = cfg;
    this.#logger = logger;
    this.#authMode = cfg.authMode === 'basic' ? 'basic' : 'session';
  }

  get authMode() {
    return this.#authMode;
  }

  get loginError() {
    return this.#loginError;
  }

  async #fetch(pathname, { method = 'GET', body } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#cfg.requestTimeoutMs);
    try {
      const headers = { Accept: 'application/json' };
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      if (this.#authMode === 'session') {
        if (this.#cookie) headers.Cookie = this.#cookie;
      } else {
        headers.Authorization = 'Basic ' + Buffer.from(`${this.#cfg.username}:${this.#cfg.password}`, 'utf8').toString('base64');
      }
      const res = await fetch(this.#cfg.consoleUrl + pathname, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
        redirect: 'manual',
      });
      const text = await res.text();
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }
      return { status: res.status, ok: res.ok, json, text, res };
    } catch (err) {
      if (err?.name === 'AbortError') {
        throw new Error(`Higress console timed out after ${this.#cfg.requestTimeoutMs}ms: ${pathname}`);
      }
      throw new Error(`Cannot reach Higress console at ${this.#cfg.consoleUrl}${pathname}: ${err?.message ?? err}`);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Exchange username/password for a console session cookie.
   * Resolves to true on success, false when login is not possible.
   */
  async login() {
    this.#loginError = null;
    try {
      const { status, ok, json, res } = await this.#fetch('/session/login', {
        method: 'POST',
        body: { username: this.#cfg.username, password: this.#cfg.password, autoLogin: false },
      });
      const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
      const cookie = setCookies.map((c) => c.split(';')[0]).filter(Boolean).join('; ');
      if (ok && cookie) {
        this.#cookie = cookie;
        return true;
      }
      const message = json?.message ?? json?.error ?? `HTTP ${status}`;
      this.#loginError = `session login failed (${message})`;
      return false;
    } catch (err) {
      this.#loginError = err?.message ?? String(err);
      return false;
    }
  }

  /** Ensure we have a working credential set before the first request. */
  async #ensureAuth() {
    if (this.#authMode === 'basic') return;
    if (this.#cookie) return;
    const ok = await this.login();
    if (!ok && this.#cfg.authMode === 'auto') {
      this.#logger?.warn?.(`[higress-mcp-discovery] ${this.#loginError}; falling back to HTTP Basic auth`);
      this.#authMode = 'basic';
    } else if (!ok) {
      throw new Error(`[higress-mcp-discovery] ${this.#loginError} (check username/password or set authMode: basic)`);
    }
  }

  async #get(pathname, { retried = false, raw = false } = {}) {
    await this.#ensureAuth();
    const { status, ok, json } = await this.#fetch(pathname);
    if ((status === 401 || status === 403) && !retried) {
      if (this.#authMode === 'session') {
        // Session expired: re-login once and retry.
        this.#cookie = '';
        const reok = await this.login();
        if (reok) return this.#get(pathname, { retried: true, raw });
        if (this.#cfg.authMode === 'auto') {
          this.#authMode = 'basic';
          return this.#get(pathname, { retried: true, raw });
        }
      }
      throw new Error(`[higress-mcp-discovery] Higress rejected the credentials (HTTP ${status}); verify username/password or enable the console's Basic auth fallback`);
    }
    if (!ok) {
      throw new Error(`[higress-mcp-discovery] Higress console returned HTTP ${status} for ${pathname}`);
    }
    if (json && json.success === false) {
      throw new Error(`[higress-mcp-discovery] Higress console error for ${pathname}: ${json.message ?? 'unknown error'}`);
    }
    // Standard console endpoints wrap the payload in Response.data; `raw`
    // returns the whole body for endpoints such as /system/info that do not.
    return raw ? json : json?.data;
  }

  /** List every MCP server managed by Higress (no pagination => all items). */
  async listMcpServers() {
    const data = await this.#get('/v1/mcpServer');
    return Array.isArray(data) ? data : [];
  }

  /**
   * Console version string, e.g. "2.2.6"; null when unavailable.
   * `/system/info` returns the bare SystemInfo body (`{ version, ... }`) in
   * stock Higress, but accept the wrapped `{ data: { version } }` shape too.
   */
  async systemVersion() {
    try {
      const body = await this.#get('/system/info', { raw: true });
      return body?.data?.version ?? body?.version ?? null;
    } catch {
      return null;
    }
  }
}
