// Config normalization for dsh-higress-mcp-discovery.
//
// Why no Schemastery `Config` export? DSH 0.2.x validates plugin config via
// Schemastery while 0.3.x also accepts plain standard-schema objects. Omitting
// `Config` keeps this plugin loadable on both lines; we validate by hand and
// fail fast with explicit messages instead of framework-specific errors.

const DEFAULTS = {
  // --- Higress console (management plane) ---------------------------------
  authMode: 'auto', // 'auto' | 'session' | 'basic'
  requestTimeoutMs: 10000,

  // --- Higress gateway (data plane) ---------------------------------------
  gatewayUrl: '', // empty => derived from consoleUrl (same host, port 80)
  // Higress 2.2.6+ console generates the Streamable HTTP URL exactly as
  // `${gatewayUrl}/mcp-servers/<name>` (verified in higress-console
  // v2.2.6 frontend/src/pages/mcp/detail.tsx and McpConstants). The SSE
  // variant is `/mcp-servers/<name>/sse`, which dsh-mcp-client cannot use.
  pathPrefix: '/mcp-servers', // Higress MCP route prefix (McpConstants.MCP_SERVER_PATH_PRE)
  pathSuffix: '', // default public suffix is empty; set '/mcp' only for custom routes
  useDirectRoutePath: false, // opt-in: use directRouteConfig.path as the PUBLIC suffix (non-standard)

  // --- DSH MCP client instance --------------------------------------------
  transport: 'streamable-http', // dsh-mcp-client supports stdio | streamable-http
  serverNamePrefix: '',
  toolCallTimeoutMs: 60000,
  activateTimeoutMs: 30000,
  reconnect: { enabled: true, initialDelayMs: 500, maxDelayMs: 30000, maxAttempts: 10 },

  // --- Discovery loop -----------------------------------------------------
  pollIntervalSec: 30,
  includeTypes: ['OPEN_API', 'DATABASE', 'DIRECT_ROUTE'],
  includeNames: [],
  excludeNames: [],
  removeOrphans: true,
  retryInitialDelayMs: 5000,
  retryMaxDelayMs: 300000,

  // --- Health probe (covers reconnect-budget exhaustion) ------------------
  healthCheckSec: 60,
  probeTimeoutMs: 5000,
  healthFailuresBeforeRestart: 3,

  // --- Misc ----------------------------------------------------------------
  headers: {}, // extra headers sent to every MCP endpoint (consumer key, etc.)
  useServerDomains: false, // send McpServer.domains[0] as Host header
  serverOverrides: {}, // per-server: { url?, headers?, serverName?, disabled? }
  mcpClientPath: '', // explicit path to @deepseek-ai/dsh-mcp-client
};

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function asTrimmedString(v, field) {
  if (typeof v !== 'string' || v.trim() === '') {
    throw new Error(`[higress-mcp-discovery] config "${field}" must be a non-empty string`);
  }
  return v.trim();
}

function asPositiveInt(v, field, fallback) {
  if (v === undefined || v === null) return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`[higress-mcp-discovery] config "${field}" must be a positive number`);
  }
  return Math.round(n);
}

function asNonNegativeInt(v, field, fallback) {
  if (v === undefined || v === null) return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`[higress-mcp-discovery] config "${field}" must be a non-negative number`);
  }
  return Math.round(n);
}

function asBoolean(v, field, fallback) {
  if (v === undefined || v === null) return fallback;
  if (typeof v !== 'boolean') {
    throw new Error(`[higress-mcp-discovery] config "${field}" must be a boolean`);
  }
  return v;
}

function asStringArray(v, field, fallback) {
  if (v === undefined || v === null) return fallback.slice();
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) {
    throw new Error(`[higress-mcp-discovery] config "${field}" must be an array of strings`);
  }
  return v.map((x) => x.trim()).filter(Boolean);
}

function asStringRecord(v, field, fallback) {
  if (v === undefined || v === null) return { ...fallback };
  if (!isPlainObject(v) || Object.values(v).some((x) => typeof x !== 'string')) {
    throw new Error(`[higress-mcp-discovery] config "${field}" must be an object of string values`);
  }
  return { ...v };
}

function stripTrailingSlash(url) {
  return url.replace(/\/+$/, '');
}

/**
 * Validate and normalize the raw plugin config coming from cordis.patch.yml.
 * Every field has a default so a minimal config only needs
 * consoleUrl / username / password.
 */
export function normalizeConfig(raw) {
  if (!isPlainObject(raw)) {
    throw new Error('[higress-mcp-discovery] config must be a mapping (object)');
  }
  const cfg = { ...DEFAULTS, reconnect: { ...DEFAULTS.reconnect } };

  cfg.consoleUrl = stripTrailingSlash(asTrimmedString(raw.consoleUrl, 'consoleUrl'));
  cfg.username = asTrimmedString(raw.username, 'username');
  cfg.password = typeof raw.password === 'string' && raw.password !== '' ? raw.password : '';

  const authModes = ['auto', 'session', 'basic'];
  cfg.authMode = raw.authMode ?? DEFAULTS.authMode;
  if (!authModes.includes(cfg.authMode)) {
    throw new Error(`[higress-mcp-discovery] config "authMode" must be one of ${authModes.join(' | ')}`);
  }

  // Gateway (data plane) defaults to the console host on port 80. Higress
  // deployments usually expose the gateway on 80/443 and the console on a
  // separate port (8001 in docker, a NodePort in Kubernetes).
  if (raw.gatewayUrl) {
    cfg.gatewayUrl = stripTrailingSlash(asTrimmedString(raw.gatewayUrl, 'gatewayUrl'));
  } else {
    const u = new URL(cfg.consoleUrl);
    cfg.gatewayUrl = `${u.protocol}//${u.hostname}`;
    cfg.gatewayUrlDerived = true;
  }

  cfg.pathPrefix = stripTrailingSlash(
    raw.pathPrefix === undefined ? DEFAULTS.pathPrefix : asTrimmedString(raw.pathPrefix, 'pathPrefix'),
  );
  if (!cfg.pathPrefix.startsWith('/')) cfg.pathPrefix = '/' + cfg.pathPrefix;
  cfg.pathSuffix = raw.pathSuffix === undefined ? DEFAULTS.pathSuffix : String(raw.pathSuffix);
  if (cfg.pathSuffix && !cfg.pathSuffix.startsWith('/')) cfg.pathSuffix = '/' + cfg.pathSuffix;
  cfg.useDirectRoutePath = asBoolean(raw.useDirectRoutePath, 'useDirectRoutePath', DEFAULTS.useDirectRoutePath);

  cfg.transport = raw.transport ?? DEFAULTS.transport;
  if (cfg.transport !== 'streamable-http') {
    // dsh-mcp-client has no SSE transport; Higress exposes a streamable
    // endpoint for every managed MCP server, so we pin to streamable-http.
    throw new Error('[higress-mcp-discovery] only transport "streamable-http" is supported by @deepseek-ai/dsh-mcp-client');
  }
  cfg.serverNamePrefix = typeof raw.serverNamePrefix === 'string' ? raw.serverNamePrefix : '';
  cfg.toolCallTimeoutMs = asPositiveInt(raw.toolCallTimeoutMs, 'toolCallTimeoutMs', DEFAULTS.toolCallTimeoutMs);
  cfg.activateTimeoutMs = asPositiveInt(raw.activateTimeoutMs, 'activateTimeoutMs', DEFAULTS.activateTimeoutMs);

  if (isPlainObject(raw.reconnect)) {
    cfg.reconnect = {
      enabled: asBoolean(raw.reconnect.enabled, 'reconnect.enabled', DEFAULTS.reconnect.enabled),
      initialDelayMs: asPositiveInt(raw.reconnect.initialDelayMs, 'reconnect.initialDelayMs', DEFAULTS.reconnect.initialDelayMs),
      maxDelayMs: asPositiveInt(raw.reconnect.maxDelayMs, 'reconnect.maxDelayMs', DEFAULTS.reconnect.maxDelayMs),
      maxAttempts: asPositiveInt(raw.reconnect.maxAttempts, 'reconnect.maxAttempts', DEFAULTS.reconnect.maxAttempts),
    };
  }

  cfg.pollIntervalSec = asPositiveInt(raw.pollIntervalSec, 'pollIntervalSec', DEFAULTS.pollIntervalSec);
  cfg.includeTypes = asStringArray(raw.includeTypes, 'includeTypes', DEFAULTS.includeTypes);
  cfg.includeNames = asStringArray(raw.includeNames, 'includeNames', DEFAULTS.includeNames);
  cfg.excludeNames = asStringArray(raw.excludeNames, 'excludeNames', DEFAULTS.excludeNames);
  cfg.removeOrphans = asBoolean(raw.removeOrphans, 'removeOrphans', DEFAULTS.removeOrphans);
  cfg.retryInitialDelayMs = asPositiveInt(raw.retryInitialDelayMs, 'retryInitialDelayMs', DEFAULTS.retryInitialDelayMs);
  cfg.retryMaxDelayMs = asPositiveInt(raw.retryMaxDelayMs, 'retryMaxDelayMs', DEFAULTS.retryMaxDelayMs);

  // 0 disables the proactive health probe.
  cfg.healthCheckSec = asNonNegativeInt(raw.healthCheckSec, 'healthCheckSec', DEFAULTS.healthCheckSec);
  cfg.probeTimeoutMs = asPositiveInt(raw.probeTimeoutMs, 'probeTimeoutMs', DEFAULTS.probeTimeoutMs);
  cfg.healthFailuresBeforeRestart = asPositiveInt(
    raw.healthFailuresBeforeRestart,
    'healthFailuresBeforeRestart',
    DEFAULTS.healthFailuresBeforeRestart,
  );

  cfg.requestTimeoutMs = asPositiveInt(raw.requestTimeoutMs, 'requestTimeoutMs', DEFAULTS.requestTimeoutMs);
  cfg.headers = asStringRecord(raw.headers, 'headers', DEFAULTS.headers);
  cfg.useServerDomains = asBoolean(raw.useServerDomains, 'useServerDomains', DEFAULTS.useServerDomains);

  if (raw.serverOverrides !== undefined && !isPlainObject(raw.serverOverrides)) {
    throw new Error('[higress-mcp-discovery] config "serverOverrides" must be an object keyed by MCP server name');
  }
  cfg.serverOverrides = {};
  for (const [name, ov] of Object.entries(raw.serverOverrides ?? {})) {
    if (!isPlainObject(ov)) {
      throw new Error(`[higress-mcp-discovery] serverOverrides.${name} must be an object`);
    }
    cfg.serverOverrides[name] = {
      disabled: asBoolean(ov.disabled, `serverOverrides.${name}.disabled`, false),
      url: typeof ov.url === 'string' && ov.url.trim() ? stripTrailingSlash(ov.url) : '',
      serverName: typeof ov.serverName === 'string' && ov.serverName.trim() ? ov.serverName.trim() : '',
      headers: asStringRecord(ov.headers, `serverOverrides.${name}.headers`, {}),
    };
  }

  cfg.mcpClientPath = typeof raw.mcpClientPath === 'string' ? raw.mcpClientPath.trim() : '';
  return cfg;
}

/**
 * 以“不抛异常”的方式解析插件配置，供入口 apply 在 bundle 全新安装
 * （patch 只插入插件行、尚无 config）时进入“待配置”状态，而不是让整个
 * Cordis fiber 在斜杠命令注册之前因缺字段直接失败。
 *
 * @param {unknown} raw cordis patch 传入的原始 config 对象；未配置时可能为
 *   `undefined` / `null`。
 * @returns {{status:'ready', cfg:object} | {status:'invalid', error:Error}}
 *   - `status === 'ready'`：`cfg` 为 {@link normalizeConfig} 的完整归一化结果；
 *   - `status === 'invalid'`：`error` 为校验失败 Error（消息含字段名与修正提示）。
 *
 * 使用示例（插件入口）：
 * ```js
 * const resolved = resolvePluginConfig(rawConfig);
 * if (resolved.status === 'invalid') {
 *   logger.warn(resolved.error.message); // 进入待配置模式，仅注册诊断命令
 * } else {
 *   startDiscoveryLoop(resolved.cfg);    // 配置有效，正常启动发现循环
 * }
 * ```
 */
export function resolvePluginConfig(raw) {
  try {
    return { status: 'ready', cfg: normalizeConfig(raw) };
  } catch (error) {
    return { status: 'invalid', error: error instanceof Error ? error : new Error(String(error)) };
  }
}

/**
 * 插件处于“未配置 / 配置非法”状态时，通过 `/higress-mcp status` 返回给操作者的
 * 英文配置指引（运行时文本与插件既有英文输出风格保持一致）。内容须与
 * `cordis.patch.yml` 顶部注释、README「快速开始」的覆盖配置写法保持同步。
 */
export const CONFIG_SETUP_GUIDANCE = [
  'The plugin is installed as a DSH bundle but has no valid configuration yet.',
  '',
  '1) Edit the profile user patch file (NOT the bundle file inside node_modules):',
  '   <DSH_HOME>/profiles/<profile>/cordis.patch.yml',
  '   Windows: %USERPROFILE%\\.dsh\\profiles\\<profile>\\cordis.patch.yml',
  '',
  '2) Append an id-targeted override to its top-level YAML array. Do NOT add another',
  '   `- insert` row: the bundle already inserted this plugin. The override REPLACES',
  '   the whole row config, so include every required field:',
  '',
  '     - id: higress-mcp-discovery',
  '       config:',
  '         consoleUrl: http://<higress-console-host>:8080',
  '         username: admin',
  '         password: CHANGE_ME',
  '         gatewayUrl: http://<higress-gateway-host>',
  '',
  '3) Save to hot-reload the patch (or restart the profile), then run /higress-mcp status again.',
  '   Prefer `password: !!js process.env.HIGRESS_PASSWORD` to inject the password from the environment.',
].join('\n');

/** DSH tool namespace contract for serverName: [A-Za-z0-9_:@/.-]+ */
const SERVER_NAME_RE = /^[A-Za-z0-9_:@/.-]+$/;

/**
 * Derive the DSH-side identity (serverName) and the streamable HTTP endpoint
 * for one Higress McpServer record.
 */
export function deriveServerTarget(cfg, server) {
  const override = cfg.serverOverrides[server.name] ?? {};
  const serverName = override.serverName || `${cfg.serverNamePrefix}${server.name}`;
  if (!SERVER_NAME_RE.test(serverName)) {
    throw new Error(`MCP server name "${serverName}" contains characters outside [A-Za-z0-9_:@/.-]; set serverOverrides.${server.name}.serverName`);
  }

  let url = override.url;
  if (!url) {
    let suffix = cfg.pathSuffix;
    const directPath = server.directRouteConfig?.path;
    // NOTE: in stock Higress directRouteConfig.path is the UPSTREAM path that
    // the gateway rewrites the public `/mcp-servers/<name>` route to, so it is
    // normally NOT part of the public URL. Only enable this opt-in when the
    // deployment exposes that path directly (e.g. custom route/rewrite).
    if (cfg.useDirectRoutePath && server.type === 'DIRECT_ROUTE' && typeof directPath === 'string' && directPath) {
      suffix = directPath.startsWith('/') ? directPath : '/' + directPath;
    }
    url = `${cfg.gatewayUrl}${cfg.pathPrefix}/${encodeURIComponent(server.name)}${suffix}`;
  }

  const headers = { ...cfg.headers, ...override.headers };
  const domains = Array.isArray(server.domains) ? server.domains.filter((d) => typeof d === 'string' && d && d !== '*') : [];
  if (cfg.useServerDomains && domains.length > 0 && !headers.host && !headers.Host) {
    // Higress routes by Host when an MCP server is bound to specific domains.
    headers.host = domains[0];
  }

  return { serverName, url, headers };
}

/** Decide whether a Higress McpServer record should be synced into DSH. */
export function isSelected(cfg, server) {
  if (!server || typeof server.name !== 'string' || !server.name) return false;
  if (cfg.excludeNames.includes(server.name)) return false;
  if (cfg.includeNames.length > 0 && !cfg.includeNames.includes(server.name)) return false;
  if (cfg.includeTypes.length > 0 && server.type && !cfg.includeTypes.includes(server.type)) return false;
  if (cfg.serverOverrides[server.name]?.disabled) return false;
  return true;
}
