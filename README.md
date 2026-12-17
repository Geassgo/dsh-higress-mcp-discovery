# dsh-higress-mcp-discovery

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](https://nodejs.org/)
[![DSH Plugin](https://img.shields.io/badge/DSH-plugin-8a2be2.svg)](https://github.com/deepseek-ai/deepseek-harness)
[![Higress 2.2.6+](https://img.shields.io/badge/Higress-2.2.6%2B-1f6feb.svg)](https://higress.io/)

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）/ [Cordis](https://github.com/cordiverse/cordis) 插件：从 [Higress](https://higress.io/) 控制台自动发现 MCP 服务，并将其逐个注册到 DSH。Higress 上的 MCP 服务发生新增、删除或变更时，无需重启 DSH，也无需手工维护 MCP 配置，下一次轮询即可自动完成对账。注册到 DSH 的工具统一以 `mcp__<serverName>__<toolName>` 命名，可直接被模型调用。

- 适配 Higress **2.2.6+** 控制台 API（`/v1/mcpServer`、`/session/login`、`/system/info`）
- 基于 DSH 公共插件契约开发，兼容 DSH 0.2.x / 0.3.x 系列
- 零运行时第三方依赖，纯 ESM，无需构建，Node.js **>= 20**

## 目录

- [功能特性](#功能特性)
- [工作原理](#工作原理)
- [环境要求](#环境要求)
- [安装](#安装)
- [快速开始](#快速开始)
- [配置说明](#配置说明)
- [端点 URL 规则](#端点-url-规则)
- [斜杠命令](#斜杠命令)
- [Higress 侧配置要点](#higress-侧配置要点)
- [故障排查](#故障排查)
- [开发](#开发)
- [兼容性与限制](#兼容性与限制)
- [许可证](#许可证)

## 功能特性

- **自动发现与对账**：定时轮询 Higress 控制台 `GET /v1/mcpServer`，以 Higress 服务名为键对比期望集合与运行实例，自动新增、替换或注销 DSH 内的 MCP 客户端。
- **一服务一实例**：每个 Higress MCP 服务对应一个独立的 `@deepseek-ai/dsh-mcp-client` Fiber，故障相互隔离，可单独重连与重启。
- **连接可靠性**：实例激活失败按指数退避重试；运行期断连优先使用 MCP 客户端内置重连；重连预算耗尽后，通过真实 MCP `initialize` 健康探测触发实例重建。
- **控制台认证**：支持会话登录（`POST /session/login`，自动复用 Cookie 并在 401/403 后重登）与 HTTP Basic 回退，`auto` 模式自动选择。
- **运维斜杠命令**：可选注册 `/higress-mcp status|sync|reload [name]`；在未启用命令服务的 DSH 部署中自动跳过，不影响后台同步主流程。
- **灵活的筛选与覆盖**：支持服务名前缀、类型过滤、白/黑名单，以及按服务覆盖 URL、请求头、DSH 服务名或单独禁用。
- **干净的生命周期**：插件热更新或卸载时自动停止定时器、注销斜杠命令并回收全部 MCP 子实例，不残留工具、命令或句柄。
- **标准 DSH 组合包**：声明 `dsh.bundle.patch`，可由 Web 插件管理器或 `dsh plugin add` 直接安装并自动挂载；未配置时以“待配置”状态加载，`/higress-mcp status` 直接返回配置模板。

## 工作原理

```
┌───────────────┐  ① POST /session/login（或 HTTP Basic） ┌──────────────────────┐
│ Higress 控制台  │ ◄────────────────────────────────────► │ higress-client.js    │
│ GET /v1/mcpServer │ ② 轮询全量 McpServer[]             │ 会话 Cookie / 401 重登 │
│ GET /system/info │                                      └──────────┬───────────┘
└───────────────┘                                                   │ McpServer[]
                                                                    ▼
                                                        ┌──────────────────────┐
                                                        │ sync-manager.js      │
                                                        │ ③ 筛选 + 推导端点/名称 │
                                                        │ ④ 期望集合 vs 运行集合 │
                                                        └──────────┬───────────┘
                                          ⑤ ctx.plugin() 拉起     │    fiber.dispose() 回收
                    ┌──────────────────────┬───────────────────────┼────────────────────┐
                    ▼                      ▼                                            ▼
          ┌──────────────────┐  ┌──────────────────┐                          ┌──────────────────┐
          │ dsh-mcp-client    │  │ dsh-mcp-client    │                          │  ...             │
          │ serverName=user   │  │ serverName=postgres│                         │                  │
          └─────────┬────────┘  └─────────┬────────┘                          └──────────────────┘
                    │ mcp__user__*         │ mcp__postgres__*
                    ▼                      ▼
              ┌──────────────────────────────────────────────────────────┐
              │ ctx.tools（DSH 工具注册表）—— 模型可直接调用                │
              └──────────────────────────────────────────────────────────┘
```

1. **认证**：`authMode: auto` 时优先使用账号密码调用 `POST /session/login` 换取会话 Cookie 并复用；登录接口不可用或控制台走 Basic 体系时，自动回退到 `Authorization: Basic …`。请求遇到 401/403 会清理会话并重登、重试一次。
2. **发现**：按 `pollIntervalSec` 轮询 `GET /v1/mcpServer`。该接口为分页响应 `{ success, data: McpServer[], total, … }`，省略分页参数时返回全部记录，因此插件不携带分页参数。同时请求 `GET /system/info` 记录 Higress 版本，该接口的裸 `{ version, capabilities }` 与 `{ data: { version } }` 两种响应形态均兼容。
3. **筛选与推导**：依次应用 `includeTypes`、`includeNames`、`excludeNames` 与 `serverOverrides.<name>.disabled`，再按[端点 URL 规则](#端点-url-规则)推导 `serverName`、URL 与请求头。DSH 服务名需匹配 `[A-Za-z0-9_:@/.-]+`，不合法时日志会给出通过 `serverOverrides.<name>.serverName` 修正的提示。
4. **对账**：以 Higress 服务名为键进行 diff——新增则 `ctx.plugin(mcpClientPlugin, mcpConfig)`；端点、名称或请求头变化时先 `dispose()` 旧 Fiber 再拉起；服务被删除且 `removeOrphans: true` 时回收实例。单个服务的失败被隔离，不影响其他服务与轮询循环。
5. **重试与健康监督**：
   - 激活期不可达：向 `dsh-mcp-client` 传入 `failOnStartupError: true`，使失败以 rejected Fiber 暴露，由插件按 `retryInitialDelayMs` 至 `retryMaxDelayMs` 指数退避确定性重试，避免客户端以“零工具”状态假激活。
   - 运行期断连：优先使用 `reconnect.*` 内置指数退避重连。
   - 重连预算耗尽：健康检查定期向端点发送一次带超时的真实 MCP `initialize`，连续 `healthFailuresBeforeRestart` 次失败后 `dispose()` 并重建该实例。
6. **卸载清理**：主同步循环与斜杠命令均注册在 Cordis effect 上；插件被 HMR 替换或从 profile 移除时，清理器会停止定时器、注销命令并回收全部子 Fiber。

## 环境要求

| 组件 | 要求 |
|---|---|
| Higress | 2.2.6 及以上，控制台可访问；账号具备 MCP 管理接口权限 |
| DSH | 已包含 `@deepseek-ai/dsh-mcp-client` 的 profile（官方 `dsh-base` 组合默认包含）；DSH 0.2.2-rc.5+ / 0.3.x |
| Node.js | >= 20（纯 ESM 包） |
| 网络 | DSH 所在机器可同时访问 Higress 控制台（管理面）与 Higress 网关（MCP 数据面） |

控制台与网关通常是不同端口或不同 Service（例如控制台 `:8080`、网关 `:80/:443`），因此 `gatewayUrl` 在多数部署中需要显式填写。

## 安装

插件按 DSH **profile** 安装（如 `web`、`tui`、`desktop` 或自定义 profile）。

### 方式一：Web 插件管理器 / tgz 安装包（推荐）

本包是标准 DSH **组合包（bundle）**：`package.json` 中声明了 `dsh.bundle.patch`，插件管理器安装后会自动把本包加入 profile 的 `dsh.profile.bundles` 并合并插件行，无需手工复制 `insert`。

- **Web UI**：打开 DSH 的「插件 / Plugins」页面，选择从本地安装（Add from file / 安装本地包），选中 `dsh-higress-mcp-discovery-0.1.1.tgz`。
- **命令行**：在本仓库目录执行

```bash
npm pack
dsh plugin --profile web add ./dsh-higress-mcp-discovery-0.1.1.tgz
```

> 若安装时提示「这个包没有声明组合包 / This package declares no bundle」，说明使用的是 0.1.0 旧包（缺少 `dsh.bundle` 声明），请改用 0.1.1 及以上版本重新安装；失败的安装会由插件管理器自动回滚 profile 的 `package.json` 与 lockfile。

### 方式二：本地目录（适合开发与热更新）

```bash
git clone https://github.com/Geassgo/dsh-higress-mcp-discovery.git
dsh plugin --profile web add /path/to/dsh-higress-mcp-discovery
```

本地目录以 link 方式接入 profile，修改源码后重启或触发热加载即可生效。

### 方式三：从 GitHub 安装

```bash
dsh plugin --profile web add Geassgo/dsh-higress-mcp-discovery
```

`dsh plugin add` 底层等价于在 profile 目录执行包管理器安装。若所用 DSH 版本未提供 `dsh plugin` 子命令，可直接在 profile 目录（Linux/macOS：`~/.dsh/profiles/<profile>/`；Windows：`%USERPROFILE%\.dsh\profiles\<profile>\`）执行等价命令，例如 `pnpm add ./dsh-higress-mcp-discovery-0.1.1.tgz`。

安装完成后插件会先以「待配置」状态加载；还需在该 profile 的 `cordis.patch.yml` 中追加同 id 的配置覆盖项（bundle 已负责 `insert`，不需要再手写插入条目），详见[快速开始](#快速开始)。

## 快速开始

bundle 安装已经自动完成插件行的 `insert`，因此**不要再手工添加 `- insert:`**（否则会出现同 id 重复行）。环境相关配置通过 profile 自己的补丁文件以「同 id 覆盖项」提供。

1. 编辑 profile 目录下的 `cordis.patch.yml`（它与包内 [`cordis.patch.yml`](./cordis.patch.yml) 是两个不同文件：后者是 bundle 层，随包安装），在顶层 YAML **数组**中追加一个仅含 `id` 与 `config` 的覆盖项（文件已有内容时作为新数组项追加，不要新建第二个顶层文档）。注意 profile 补丁对同一插件行的 `config` 是**整体替换**而非深度合并，因此必填字段需一次写全：

   ```yaml
   - id: higress-mcp-discovery
     config:
       consoleUrl: http://<higress-console-host>:8080
       username: admin
       password: CHANGE_ME
       # 控制台与网关端口通常不同，建议显式指定数据面地址：
       gatewayUrl: http://<higress-gateway-host>
   ```

   > 若你不是通过 bundle / 插件管理器安装，而是手工维护自定义 loader 的补丁，才需要使用 `- insert:` 形式；完整带注释的插入模板见包内 [`cordis.patch.yml`](./cordis.patch.yml) 顶部说明。

2. 保存后 DSH 通常会热加载 patch；若未生效，重启对应 profile（例如重新运行 `dsh web`）。未配置或配置有误时，执行 `/higress-mcp status` 会直接显示错误原因与上述 YAML 模板，插件本身不会加载失败。
3. 在 DSH 对话中执行 `/higress-mcp status`，或查看 DSH 日志。出现类似输出即表示注册成功：

   ```text
   [higress-mcp-discovery] registered "user" (OPEN_API) -> http://<gateway>/mcp-servers/user; tools appear as mcp__user__*
   ```

全部配置项、默认值与字段说明见下方[配置说明](#配置说明)；bundle 补丁层（`- insert:`）的完整注释见 [`cordis.patch.yml`](./cordis.patch.yml)。

建议通过 DSH patch 加载器的 `!!js` 表达式从环境变量注入密码，避免明文落盘：

```yaml
password: !!js process.env.HIGRESS_PASSWORD
```

## 配置说明

所有选项位于 patch 条目的 `config:` 下。除 `consoleUrl`、`username` 外均有默认值。

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `consoleUrl` | string | **必填** | Higress 控制台地址（管理面），如 `http://10.0.0.1:8080` |
| `username` | string | **必填** | 控制台登录用户名 |
| `password` | string | `''` | 控制台密码，推荐使用 `!!js process.env.HIGRESS_PASSWORD` 注入 |
| `authMode` | `auto` \| `session` \| `basic` | `auto` | `auto` 先会话登录、失败回退 Basic；`session` / `basic` 强制单一认证方式 |
| `gatewayUrl` | string | 由 `consoleUrl` 推导 | MCP 数据面基址；缺省取控制台同协议、同主机名（端口 80/443）。控制台与网关端口不同（常见情形）时必须显式配置 |
| `pathPrefix` | string | `/mcp-servers` | Higress MCP 公共路由前缀 |
| `pathSuffix` | string | `''` | 公共端点额外后缀。标准 Higress 2.2.6 的 Streamable HTTP 地址无后缀；仅在自定义路由含额外路径段（如 `/mcp`）时设置 |
| `useDirectRoutePath` | boolean | `false` | 为 `true` 时，`DIRECT_ROUTE` 类型服务使用 `directRouteConfig.path` 作为公共后缀。标准 Higress 中该字段是网关 rewrite 的上游路径，通常不属于公共 URL，仅非标准直连部署时开启 |
| `serverNamePrefix` | string | `''` | DSH 侧服务名前缀。例如 `hg-` 时工具名为 `mcp__hg-<name>__*`，可避免与手工配置的同名 MCP Server 冲突 |
| `includeTypes` | string[] | `['OPEN_API','DATABASE','DIRECT_ROUTE']` | 允许同步的 Higress MCP 类型（服务端枚举序列化为大写） |
| `includeNames` | string[] | `[]` | 白名单（Higress 服务名）；非空时仅同步列出的服务 |
| `excludeNames` | string[] | `[]` | 黑名单；命中的服务不同步，优先级高于白名单 |
| `removeOrphans` | boolean | `true` | Higress 删除服务后是否同步从 DSH 注销对应实例与工具 |
| `headers` | object | `{}` | 附加到**所有** MCP 端点请求的请求头，例如消费者鉴权 `Authorization: Bearer <consumer-key>` 或 `x-api-key: <key>` |
| `useServerDomains` | boolean | `false` | 服务绑定指定域名时，将 `domains[0]` 作为 `Host` 头发送（按 Host 路由的网关需要） |
| `serverOverrides` | object | `{}` | 按 Higress 服务名进行覆盖，结构见下文 |
| `pollIntervalSec` | number | `30` | 轮询 `GET /v1/mcpServer` 的周期（秒） |
| `requestTimeoutMs` | number | `10000` | 控制台 HTTP 请求超时（毫秒） |
| `toolCallTimeoutMs` | number | `60000` | 透传给 `dsh-mcp-client` 的单次工具调用超时（毫秒） |
| `activateTimeoutMs` | number | `30000` | 等待 MCP 客户端实例激活（含 MCP 初始化握手）的超时（毫秒） |
| `reconnect` | object | `{ enabled: true, initialDelayMs: 500, maxDelayMs: 30000, maxAttempts: 10 }` | 透传给 `dsh-mcp-client` 的传输层重连策略 |
| `retryInitialDelayMs` | number | `5000` | 激活失败实例的退避起始间隔（毫秒） |
| `retryMaxDelayMs` | number | `300000` | 激活重试退避上限（毫秒） |
| `healthCheckSec` | number | `60` | 主动 MCP `initialize` 健康探测周期（秒）；设为 `0` 关闭探测 |
| `probeTimeoutMs` | number | `5000` | 单次健康探测超时（毫秒） |
| `healthFailuresBeforeRestart` | number | `3` | 连续探测失败多少次后重启对应 MCP 客户端实例 |
| `mcpClientPath` | string | `''` | 显式指定 `@deepseek-ai/dsh-mcp-client` 包目录；自动定位失败时使用 |
| `transport` | string | `streamable-http` | 目前仅支持 `streamable-http`，填写其他值会在启动校验时报错 |

`serverOverrides` 以 Higress 服务名为键，支持以下字段：

```yaml
serverOverrides:
  postgres:
    serverName: pg                                    # 改写 DSH 侧服务名（工具变为 mcp__pg__*）
    url: http://gw.example/mcp-servers/postgres       # 完整手写端点，优先级高于自动推导
    headers:
      Authorization: Bearer <consumer-key>            # 仅作用于该服务的额外请求头
  legacy-db:
    disabled: true                                    # 强制不同步该服务
```

## 端点 URL 规则

未配置 `serverOverrides.<name>.url` 时，端点按以下公式推导：

```text
<gatewayUrl><pathPrefix>/<encodeURIComponent(server.name)><pathSuffix>
```

在默认值（`pathPrefix: /mcp-servers`、`pathSuffix: ''`）下，标准地址为：

```text
http(s)://<gateway-host>/mcp-servers/<mcp-server-name>
```

该格式对应 Higress 2.2.6 控制台「MCP 服务 → 连接信息」中的 Streamable HTTP 地址；其 SSE 变体为 `/mcp-servers/<name>/sse`。由于 `@deepseek-ai/dsh-mcp-client` 仅支持 Streamable HTTP 与 stdio，本插件统一使用 Streamable HTTP 接入——Higress 的 `OPEN_API`、`DATABASE`、`DIRECT_ROUTE` 三类服务均由 Higress 侧完成协议桥接。

以下场景需要使用覆盖项：

- 网关外部路由包含额外路径段：设置 `pathSuffix`（例如 `'/mcp'`）；
- 非标准直连部署需要直接使用 `directRouteConfig.path`：设置 `useDirectRoutePath: true`；
- 网关地址、Host 路由或路径仍无法按规则推导：使用 `serverOverrides.<name>.url` 手写完整端点。

## 斜杠命令

插件可选注册 `/higress-mcp` 命令（依赖 DSH 命令服务；不存在时自动禁用，不影响自动同步）。

| 命令 | 作用 |
|---|---|
| `/higress-mcp` 或 `/higress-mcp status` | 显示控制台/网关地址、认证模式、最近同步时间，以及每个服务的状态、端点、失败次数、下次重试时间与错误信息 |
| `/higress-mcp sync` | 立即执行一次完整轮询与对账 |
| `/higress-mcp reload [name]` | 立即重建指定服务的 MCP 客户端；省略名称时重建全部实例，用于手工强制重连 |

命令 handler 接收 `{ rawInput, … }`，并按 DSH 命令契约返回 `{ kind: 'success' | 'error', text }`。

## Higress 侧配置要点

- **数据来源**：控制台「MCP 管理 → MCP 服务」列表，覆盖 `OPEN_API`、`DATABASE`、`DIRECT_ROUTE` 三种类型；从 Nacos MCP Registry 导入并出现在该列表中的服务同样会被同步。
- **账号权限**：控制台账号需具备 MCP 管理接口访问权限。若控制台未启用 Basic 回退，请确认账号可正常调用 `/session/login`（`authMode: auto` 优先使用会话登录）。
- **消费者鉴权**：MCP 服务开启消费者鉴权（Consumer / Key 认证）时，需要在全局 `headers` 或 `serverOverrides.<name>.headers` 中携带 Consumer Token/Key，否则 MCP 初始化握手会被网关以 401/403 拒绝，实例状态显示为 `failed`。
- **域名路由**：MCP 服务绑定特定域名（`domains` 非空且网关按 Host 路由）时，设置 `useServerDomains: true`（自动取 `domains[0]` 作为 `Host` 头），或通过 `serverOverrides.<name>.url` 直接指定可访问地址。
- **管理面与数据面分离**：控制台常用于管理端口（如 `:8001` / `:8080`），MCP 数据面走网关 80/443；若网关位于其他主机或 NodePort，请显式配置 `gatewayUrl`。

## 故障排查

| 现象 | 排查与处理 |
|---|---|
| 安装时提示「这个包没有声明组合包 / This package declares no bundle，cannot be managed as a plugin」 | 0.1.0 及更早的包缺少 `package.json` 的 `dsh.bundle.patch` 清单，插件管理器只把它当普通依赖；请改用 ≥ 0.1.1 的 tgz / 包重新「从本地安装」。失败的安装会自动回滚 profile 的 `package.json` 与 lockfile，不会留下半装状态 |
| `/higress-mcp status` 提示尚未配置，或报 `config "consoleUrl" must be a non-empty string` | bundle 只负责插入插件行，配置需在 profile 的 `cordis.patch.yml` 中以 `- id: higress-mcp-discovery` + `config:` 覆盖项提供（**不是**再写一个 `- insert:`）；确认 `config:` 与 `id:` 同级、覆盖项为顶层数组元素，且 `config` 已写全必填字段（整体替换）；修改后等待热加载或重启 profile |
| `Cannot reach Higress console` / 请求超时 | 检查 DSH 机器到 `consoleUrl` 的网络、端口与防火墙，必要时调大 `requestTimeoutMs`；可先在 DSH 机器上访问 `<consoleUrl>/system/info` 验证连通性 |
| `Higress rejected the credentials` | 核对账号密码；或控制台未启用 Basic 回退且 `/session/login` 不可用，可尝试 `authMode: session` 单独验证登录 |
| 服务 `failed` 且 MCP 端点返回 404 | 标准 Higress 端点为 `/mcp-servers/<name>`（无 `/mcp` 后缀）。移除多余的 `pathSuffix`，或用 `serverOverrides.<name>.url` 手写网关实际暴露的地址 |
| MCP 激活返回 401/403（非控制台请求） | MCP 服务开启了消费者鉴权：在 `headers` 或 `serverOverrides.<name>.headers` 中配置 Consumer 凭证 |
| 激活失败并提示域名/路由相关错误 | 网关按 Host 路由：设置 `useServerDomains: true`，或用 `serverOverrides.<name>.url` 指定正确地址 |
| `cannot locate @deepseek-ai/dsh-mcp-client` | 当前 profile 缺少 MCP 客户端包：安装包含该包的 DSH 组合（如 `dsh-base`），或设置 `mcpClientPath` 指向包目录（常见于 `profiles/<p>/node_modules/.pnpm/@deepseek-ai+dsh-mcp-client@*/node_modules/@deepseek-ai/dsh-mcp-client`） |
| `/higress-mcp` 命令不存在 | 当前部署未启用 DSH 命令服务（如 automation / sdk-minimal 形态）；自动同步不受影响，如需命令请使用 web/tui 等带交互的 profile |
| 实例 `up` 但模型看不到/调不了工具 | 执行 `/higress-mcp status` 确认状态；检查 DSH 的工具允许/过滤策略是否屏蔽 `mcp__*`；查看 MCP 客户端日志中的初始化握手错误 |
| `duplicate serverName` 或服务名不合法 | DSH 中已存在同名 MCP Server，或 Higress 服务名含非法字符；设置 `serverNamePrefix` 或 `serverOverrides.<name>.serverName`（合法字符集 `[A-Za-z0-9_:@/.-]+`） |
| Higress 上存在服务但未被同步 | 检查 `includeTypes` 是否包含其类型、`includeNames` / `excludeNames` 过滤，以及是否配置了 `serverOverrides.<name>.disabled: true` |

## 开发

项目零运行时依赖，测试仅使用 Node.js 内置模块，无需 `npm install`：

```bash
npm test          # 运行 node test/smoke.mjs：内置 mock Higress 控制台 + mock MCP 客户端 + 极简 Cordis ctx
npm run check     # 对 index.js 与 lib/*.js 执行 node --check 语法检查
npm pack          # 产出 dsh-higress-mcp-discovery-<version>.tgz
```

冒烟测试覆盖会话登录与 Basic 回退、401 后重登、服务筛选、端点拼接规则（默认无后缀 / 全局 `pathSuffix` / `useDirectRoutePath`）、首次对账、增删与失败退避、强制 reload、端点变更、卸载清理，以及健康探测对非 MCP 端点的判定。

目录结构：

```text
dsh-higress-mcp-discovery/
├── index.js                     # 插件入口：name / inject / apply、主 effect、可选 /higress-mcp 命令
├── lib/
│   ├── config.js                # 配置归一化与校验、端点/服务名推导、筛选谓词
│   ├── higress-client.js        # Higress 控制台 REST 客户端（会话 Cookie + Basic 回退）
│   ├── mcp-client-resolver.js   # 运行时定位并动态导入 @deepseek-ai/dsh-mcp-client
│   └── sync-manager.js          # 轮询 diff、Fiber 拉起/回收、退避重试、健康探测与重启、状态渲染
├── test/
│   └── smoke.mjs                # 零依赖本地冒烟测试（mock 控制台 + mock MCP 客户端）
├── cordis.patch.yml             # DSH bundle 补丁层（dsh.bundle.patch 指向它：插入插件行，顶部含 profile 覆盖配置说明）
├── LICENSE                      # MIT 许可证全文
├── package.json
└── README.md
```

## 兼容性与限制

- **DSH 版本**：仅使用 `ctx.plugin`、`ctx.effect`、`ctx.get`、`ctx.tools` 等公共 Cordis/DSH API；不导出 Schemastery `Config`，配置在 `lib/config.js` 手工校验，以同时兼容 DSH 0.2.x 与 0.3.x。命令服务、日志器形态差异均做了可选兼容。
- **MCP 传输**：仅支持 Streamable HTTP，不支持 SSE 直连与 `stdio` 服务；Higress 已对纳管的各类 MCP 服务提供 HTTP 桥接端点。
- **MCP 客户端定位**：运行时按 profile 目录、pnpm store、`DSH_HOME`、CLI 安装目录等多个锚点解析 `@deepseek-ai/dsh-mcp-client`，必要时通过 `mcpClientPath` 显式指定。
- **分发形态**：标准 DSH 组合包——`package.json` 声明 `dsh.bundle.patch: ./cordis.patch.yml`，可由 Web 插件管理器或 `dsh plugin add` 直接安装，安装后自动加入 profile 的 `dsh.profile.bundles` 并插入插件行；环境相关配置通过 profile `cordis.patch.yml` 的同 id `config` 覆盖项提供（整体替换）。当前未导出 Schemastery `Config`，因此插件页暂不提供图形化配置表单，需编辑 YAML 或使用 `!!js` 环境变量表达式。
- **上游 API**：适配 Higress 2.2.6 的控制台接口与 `/mcp-servers/**` 路由；若后续 Higress 版本调整分页默认值、响应包装、类型枚举或路由前缀，需要相应回归。

## 许可证

[MIT License](./LICENSE) © 2026 [lengpucheng](mailto:lpc@hll520.cn)
