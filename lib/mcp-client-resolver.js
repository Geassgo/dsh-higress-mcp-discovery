// Locate and import the DSH built-in `@deepseek-ai/dsh-mcp-client` plugin.
//
// Each MCP server in DSH is one instance of @deepseek-ai/dsh-mcp-client. This
// plugin spawns those instances programmatically (ctx.plugin(...)), so it must
// import that package at runtime. DSH installs plugins with pnpm inside the
// profile directory, so the package may live in:
//   - the profile's node_modules (hoisted or symlinked),
//   - $DSH_HOME/profiles/<profile>/node_modules/.pnpm/@deepseek-ai+dsh-mcp-client@*/...,
//   - a globally installed dsh CLI's node_modules,
//   - or an explicit path given via config `mcpClientPath`.
// We try all anchors with Node's resolution ("paths" walks up node_modules) and
// finally import the package entry following `exports` / `main`.

import { createRequire } from 'node:module';
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PACKAGE_NAME = '@deepseek-ai/dsh-mcp-client';
const HERE = path.dirname(fileURLToPath(import.meta.url));

function safeExistsDir(p) {
  return typeof p === 'string' && p.length > 0;
}

/** Candidate directories Node should resolve the package from. */
function resolutionAnchors(explicitDir) {
  const anchors = [];
  if (explicitDir) anchors.push(explicitDir);
  anchors.push(HERE, process.cwd());
  if (process.argv[1]) anchors.push(path.dirname(process.argv[1]));

  const dshHome = process.env.DSH_HOME ?? path.join(process.env.HOME ?? process.env.USERPROFILE ?? '', '.dsh');
  if (safeExistsDir(dshHome)) {
    anchors.push(dshHome);
    const profilesDir = path.join(dshHome, 'profiles');
    anchors.push(profilesDir);
  }
  return anchors;
}

async function listProfiles() {
  const dshHome = process.env.DSH_HOME ?? path.join(process.env.HOME ?? process.env.USERPROFILE ?? '', '.dsh');
  const profilesDir = path.join(dshHome, 'profiles');
  try {
    const entries = await readdir(profilesDir, { withFileTypes: true });
    return entries.filter((e) => e.isDirectory()).map((e) => path.join(profilesDir, e.name));
  } catch {
    return [];
  }
}

/** pnpm keeps non-hoisted packages under node_modules/.pnpm/<encoded>@<version>/node_modules/<pkg>. */
async function pnpmStoreCandidates() {
  const found = [];
  for (const profile of await listProfiles()) {
    const store = path.join(profile, 'node_modules', '.pnpm');
    let entries = [];
    try {
      entries = await readdir(store);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.startsWith('@deepseek-ai+dsh-mcp-client@')) continue;
      found.push(path.join(store, entry, 'node_modules', PACKAGE_NAME));
    }
  }
  return found;
}

/** Follow package.json `exports['.']` / `main` to the actual ESM entry file. */
async function resolveEntryFile(pkgDir) {
  const pkg = JSON.parse(await readFile(path.join(pkgDir, 'package.json'), 'utf8'));
  const pick = (cond) => {
    if (!cond) return '';
    if (typeof cond === 'string') return cond;
    if (typeof cond.default === 'string') return cond.default;
    if (cond.import && typeof cond.import === 'object' && typeof cond.import.default === 'string') return cond.import.default;
    return '';
  };
  const rel = pick(pkg.exports?.['.'] ?? pkg.exports) || pkg.module || pkg.main || '';
  return rel ? path.join(pkgDir, rel) : path.join(pkgDir, 'index.js');
}

/** Accept function / class / { apply } plugin shapes from the loaded module. */
export function normalizePluginShape(mod) {
  const candidates = [mod?.default, mod, mod?.plugin, mod?.mcpClient, mod?.default?.plugin].filter(Boolean);
  for (const c of candidates) {
    if (typeof c === 'function') return c;
    if (typeof c?.apply === 'function') return c;
  }
  throw new Error(`[higress-mcp-discovery] ${PACKAGE_NAME} was loaded but exports no plugin (function or { apply })`);
}

/**
 * Resolve + import @deepseek-ai/dsh-mcp-client. Returns the plugin constructor.
 * @param {string} explicitPath  config.mcpClientPath (package dir or entry file)
 */
export async function loadMcpClientPlugin(explicitPath = '') {
  const require = createRequire(path.join(HERE, 'package.json'));

  // 1. explicit path wins (package directory or entry file)
  if (explicitPath) {
    const target = path.resolve(explicitPath);
    const isDir = await stat(target).then(
      (s) => s.isDirectory(),
      () => false,
    );
    const entry = isDir ? await resolveEntryFile(target) : target;
    return normalizePluginShape(await import(pathToFileURL(entry).href));
  }

  // 2. Node resolution from every known anchor
  let pkgDir = '';
  for (const anchor of resolutionAnchors()) {
    try {
      const resolved = require.resolve(`${PACKAGE_NAME}/package.json`, { paths: [anchor] });
      pkgDir = path.dirname(resolved);
      break;
    } catch {
      /* try next anchor */
    }
  }

  // 3. direct scan of pnpm stores under each profile
  if (!pkgDir) {
    const candidates = await pnpmStoreCandidates();
    if (candidates.length > 0) pkgDir = candidates.sort().at(-1); // highest version
  }

  if (!pkgDir) {
    throw new Error(
      `[higress-mcp-discovery] cannot locate ${PACKAGE_NAME}. DSH 0.2.2-rc.5 / 0.3.0-rc.1 ship it with @deepseek-ai/dsh-base; ` +
        `set config "mcpClientPath" to the package directory (e.g. $DSH_HOME/profiles/web/node_modules/@deepseek-ai/dsh-mcp-client)`,
    );
  }

  const entry = await resolveEntryFile(pkgDir);
  return normalizePluginShape(await import(pathToFileURL(entry).href));
}
