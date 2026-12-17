// dsh-higress-mcp-discovery — DSH plugin
//
// Discovers MCP servers managed by a Higress console (2.2.6+) and keeps one
// live @deepseek-ai/dsh-mcp-client instance per server inside DSH:
//   add on Higress  -> registered in DSH on the next poll (default 30s)
//   remove/change   -> instance disposed / replaced
//   unreachable     -> retried with backoff; live endpoints are probed and
//                      restarted when dsh-mcp-client's own reconnect gives up
//
// Tools surface to the model as `mcp__<serverName>__<tool>` (DSH convention).
//
// Exports follow the DSH plugin contract: name / inject / apply. `Config` is
// intentionally omitted so the plugin loads on both 0.2.2-rc.5 (Schemastery
// validation) and 0.3.0-rc.1; config is normalized in lib/config.js instead.

import { CONFIG_SETUP_GUIDANCE, resolvePluginConfig } from './lib/config.js';
import { HigressConsoleClient } from './lib/higress-client.js';
import { loadMcpClientPlugin } from './lib/mcp-client-resolver.js';
import { SyncManager } from './lib/sync-manager.js';

export const name = 'higress-mcp-discovery';
export const inject = ['tools'];

/** DSH exposes ctx.logger either as a bound logger or a factory; accept both. */
function resolveLogger(ctx) {
  const base = ctx.logger;
  const log = typeof base === 'function' ? base('higress-mcp-discovery') : (base ?? console);
  const pick = (level) => (typeof log?.[level] === 'function' ? log[level].bind(log) : console[level].bind(console));
  return { info: pick('info'), warn: pick('warn'), error: pick('error') };
}

export function apply(ctx, rawConfig) {
  const logger = resolveLogger(ctx);
  // A bundle install inserts this row without environment-specific config, so
  // boot into a "not configured" state (and keep the slash command available to
  // show guidance) instead of letting the Cordis fiber fail before registration.
  const resolved = resolvePluginConfig(rawConfig);
  const ready = resolved.status === 'ready';
  const cfg = ready ? resolved.cfg : null;
  let manager = null;

  if (ready) {
    const client = new HigressConsoleClient(cfg, logger);

    // Own the whole loop as one effect: on plugin unload (HMR / profile change)
    // Cordis runs the returned disposer, which clears timers and tears down
    // every child MCP client fiber.
    ctx.effect(
      async () => {
        const mcpPlugin = await loadMcpClientPlugin(cfg.mcpClientPath);
        manager = new SyncManager({ ctx, cfg, client, mcpPlugin, logger });
        await manager.start();
        return () => manager.stop();
      },
      'higress-mcp-discovery loop',
    );
  } else {
    logger.warn(
      `inactive until configured: ${resolved.error.message}. Add an "- id: higress-mcp-discovery" config override to the profile cordis.patch.yml; /higress-mcp status shows the template.`,
    );
  }

  // Optional human-facing control: /higress-mcp status|sync|reload [name].
  // `ctx.get` returns undefined (does not throw) when the service is absent, so
  // automation-only / sdk-minimal DSH deployments without the command service
  // still load this plugin and run the discovery loop.
  let disposeCommand = null;
  try {
    const commands = ctx.get('commands', false);
    if (commands && typeof commands.register === 'function') {
      const registration = commands.register({
        name: 'higress-mcp',
        description: 'Discover Higress MCP servers: show status, force a sync, or reload MCP client instances',
        input: { hint: '[status|sync|reload [name]]' },
        handler: async (invocation) => {
          const [action = 'status', ...rest] = String(invocation.rawInput ?? '').trim().split(/\s+/);
          try {
            if (!ready) {
              // status is the read-only entry point: render setup guidance as a
              // successful panel; mutating actions stay errors until configured.
              const text = `Higress MCP discovery is installed but not configured.\n\nProblem: ${resolved.error.message}\n\n${CONFIG_SETUP_GUIDANCE}`;
              return action === 'status'
                ? { kind: 'success', text }
                : { kind: 'error', text };
            }
            if (!manager) return { kind: 'error', text: 'Higress MCP discovery is still starting; try again in a moment.' };
            switch (action) {
              case 'status':
                return { kind: 'success', text: manager.renderStatus() };
              case 'sync':
                await manager.sync();
                return { kind: 'success', text: manager.renderStatus() };
              case 'reload':
                await manager.reload(rest[0] ?? '');
                return { kind: 'success', text: manager.renderStatus() };
              default:
                return { kind: 'error', text: `Unknown action "${action}". Usage: /higress-mcp [status|sync|reload [name]]` };
            }
          } catch (err) {
            return { kind: 'error', text: err?.message ?? String(err) };
          }
        },
      });
      // register() normally returns a disposer function; tolerate a { dispose } object.
      if (typeof registration === 'function') disposeCommand = registration;
      else if (registration && typeof registration.dispose === 'function') {
        disposeCommand = () => registration.dispose();
      }
    }
  } catch (err) {
    // The slash command is optional; never let its failure stop discovery.
    logger.warn(`slash command "/higress-mcp" registration skipped: ${err?.message ?? err}`);
  }

  // Tie the command lifetime to this plugin fiber so HMR/unload leaves no stale command.
  if (disposeCommand) {
    ctx.effect(() => () => {
      try {
        return disposeCommand();
      } catch {
        return undefined;
      }
    }, 'higress-mcp-discovery command');
  }
}
