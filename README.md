# dsh-higress-mcp-discovery

> GitHub 仓库：<https://github.com/Geassgo/dsh-higress-mcp-discovery>

一个 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai/deepseek-harness) / [Cordis](https://github.com/cordiverse/cordis) 插件：自动从 **Higress 控制台**发现 MCP 服务，并把它们逐个注册到 DSH 中。Higress 上新增、删除、修改 MCP 服务后，无需重启 DSH、无需手工编辑 MCP 配置，下一次轮询即可完成对账；模型侧工具统一以 `mcp__<服务名>__<工具名>` 出现。

- 适配 Higress **2.2.6 及以上**（依据 higress-console v2.2.6 源码核对 REST 与端点契约）
- 按 DSH **0.2.2-rc.5 起**的公共插件契约编写，目标兼容 0.3.x（仅使用 `ctx.plugin` / `ctx.effect` / `ctx.get` / `ctx.tools` 等公共 API，命令服务可选）
- 零运行时第三方依赖，纯 ESM，无需编译，Node.js **>= 20**

---

## 目录

- [它解决什么问题](#它解决什么问题)
- [工作效果](#工作效果)
- [环境要求](#环境要求)
- [安装](#安装)
- [配置](#配置)
- [端点 URL 是如何推导的](#端点-url-是如何推导的)
- [工作原理](#工作原理)
- [斜杠命令](#斜杠命令)
- [Higress 侧注意事项](#higress-侧注意事项)
- [设计符合性核查（2026-12-17）](#设计符合性核查2026-12-17)
- [排障](#排障)
- [开发与测试](#开发与测试)
- [目录结构](#目录结构)
- [许可证](#许可证)

---

## 它解决什么问题

Higress 提供了 MCP 服务的统一管理面（OpenAPI 转 MCP、数据库 MCP、直接代理，以及从 Nacos MCP Registry 同步来的服务），而 DSH 通过 `@deepseek-ai/dsh-mcp-client` 以**手工列举**的方式接入 MCP Server。当 Higress 上的 MCP 服务频繁增减时，手工维护 DSH 配置既滞后又容易出错。

本插件在两者之间补上自动发现与对账层：

```
Higress 控制台 REST API  ──轮询──►  本插件（diff / 过滤 / 推导端点 / 健康监督）
                                          │ ctx.plugin('@deepseek-ai/dsh-mcp-client', …)
                                          ▼
                          每个 Higress MCP 服务 = 一个独立的 MCP 客户端 Fiber
                                          │
                                          ▼
                          DSH 工具：mcp__<serverName>__<toolName>（模型直接可调用）
```

**标识符说明（避免混淆）：**

| 用途 | 标识符 |
|---|---|
| npm 包名 / `dsh plugin add` 安装名 | `dsh-higress-mcp-discovery` |
| Cordis 插件名 / patch 中的 `id` | `higress-mcp-discovery` |
| 斜杠命令 | `/higress-mcp` |
| 注册进 DSH 的 MCP 服务名 | Higress 服务名（可用 `serverNamePrefix` / `serverOverrides` 改写） |

## 工作效果

| Higress 侧动作 / 运行状况 | DSH 侧结果 |
|---|---|
| 新增 MCP Server | 下一次轮询（默认 30s）自动拉起一个 `dsh-mcp-client` 实例，工具以 `mcp__<服务名>__<工具名>` 出现 |
| 删除 MCP Server | 自动 `dispose()` 对应 Fiber，工具随之注销（`removeOrphans: true`） |
| 修改服务名 / 类型 / 绑定域名 / 覆盖配置 | 端点或服务名变化时自动"先回收、再拉起" |
| 某服务暂时不可达 | 实例激活失败后按指数退避重试（5s → 10s → … 封顶 5min），恢复后自动注册，不影响其他服务 |
| 运行中连接丢失 | 先由 `dsh-mcp-client` 自带重连处理；重连预算耗尽后，本插件的 MCP `initialize` 健康探测会重启实例强制重连 |
| 插件被热更新 / 移除 | Cordis 执行清理器：清除全部定时器，回收所有子 MCP 实例，不残留工具与命令 |

每个 Higress MCP Server 对应一个独立的 `@deepseek-ai/dsh-mcp-client` 实例，由本插件通过 `ctx.plugin()` 程序化拉起与回收。**插件自身不修改 `cordis.patch.yml`，运行期增删 MCP 服务也不需要重启 DSH。**

## 环境要求

1. **Higress 控制台**：2.2.6+，账号具备控制台 MCP 管理接口的访问权限；DSH 所在机器能同时访问：
   - 控制台管理面（默认 8001/8080，例如 `http://<host>:8080`）——用于登录与拉取服务列表；
   - Higress 网关数据面（通常 80/443，例如 `http://<host>`）——用于连接 `/mcp-servers/<name>` MCP 端点。
   - 两者端口不同是常态（控制台与网关是不同进程/Service），**`gatewayUrl` 通常需要显式填写**。
2. **DSH**：安装了 `@deepseek-ai/dsh-mcp-client` 的 DSH profile（DSH 官方 `dsh-base` 组合默认包含；若使用裁剪版 profile，请确认该包存在，或用 `mcpClientPath` 显式指定其目录）。
3. **Node.js >= 20**（纯 ESM）。
4. 网络：DSH 进程到控制台、到网关 MCP 端点均可达；如 MCP 服务开启了消费者鉴权，还需准备 Consumer Key/Token。

## 安装

DSH 的插件按 **profile** 安装（`web`、`tui`、`desktop` 或自定义 profile）。下文以 `web` 为例，Windows 下 profile 目录为 `%USERPROFILE%\.dsh\profiles\web\`，Linux/macOS 为 `~/.dsh/profiles/web/`。

### 方式一：安装 tgz 包（推荐，适合固定版本 / 离线）

在本项目目录执行：

```bash
npm pack
# 生成 dsh-higress-mcp-discovery-0.1.0.tgz
```

然后在 DSH 所在机器执行：

```bash
dsh plugin --profile web add ./dsh-higress-mcp-discovery-0.1.0.tgz
```

### 方式二：本地目录 / Git 克隆（适合开发与热更新）

```bash
git clone https://github.com/Geassgo/dsh-higress-mcp-discovery.git
dsh plugin --profile web add /path/to/dsh-higress-mcp-discovery
```

`dsh plugin add` 本质是在 profile 目录执行包管理器安装（本地目录以 link 方式接入），因此修改源码后重启/热加载即可生效。

> 若你的 DSH 版本没有 `dsh plugin` 子命令，可在 profile 目录直接执行等价的包管理操作（如 `pnpm add /path/to/dsh-higress-mcp-discovery` 或 `pnpm add ./dsh-higress-mcp-discovery-0.1.0.tgz`）。

### 方式三：直接从 GitHub 安装

```bash
dsh plugin --profile web add Geassgo/dsh-higress-mcp-discovery
```

（底层由 pnpm 的 git 依赖支持；仓库为纯 ESM、无构建步骤。）

### 挂载配置（必做）

包安装完成后，编辑该 profile 的 `cordis.patch.yml`（与 `package.json` 同目录），追加一个 `insert` 条目。最小可用配置：

```yaml
- insert:
    - id: higress-mcp-discovery
      name: 'dsh-higress-mcp-discovery'
      config:
        consoleUrl: http://<higress-console-host>:8080
        username: admin
        # 推荐通过 DSH patch 加载器的 !!js 表达式从环境变量读取，避免密码落盘：
        #   password: !!js process.env.HIGRESS_PASSWORD
        password: CHANGE_ME
        # 控制台端口与网关端口几乎总是不同，建议显式填写网关数据面地址：
        gatewayUrl: http://<higress-gateway-host>
```

保存后 DSH 通常会热加载 patch；若未生效，重启对应 profile（如重新运行 `dsh web`）。完整带注释示例见仓库中的 [cordis.patch.yml](./cordis.patch.yml)。

> **注意**：patch 顶层是一个 YAML **数组**。如果你的 `cordis.patch.yml` 已有内容，把 `- insert: ...` 作为新的数组项追加即可，不要新建第二个顶层文档。

### 验证安装

1. DSH 日志中应出现：
   `[higress-mcp-discovery] registered "<name>" (<TYPE>) -> http://<gateway>/mcp-servers/<name>; tools appear as mcp__<name>__*`
2. 在 DSH 对话中输入 `/higress-mcp status`，可看到控制台/网关地址、认证方式、最近同步时间与每个服务的状态、端点、错误。
3. 模型工具列表中应出现 `mcp__<Higress 服务名>__<工具名>` 形式的工具。

## 配置

所有配置位于 patch 条目的 `config:` 下。除 `consoleUrl`、`username` 外均有默认值。

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `consoleUrl` | string | **必填** | Higress 控制台地址（管理面），如 `http://10.0.0.1:8080` |
| `username` | string | **必填** | 控制台登录用户名 |
| `password` | string | `''` | 控制台密码；建议用 `!!js process.env.HIGRESS_PASSWORD` 注入 |
| `authMode` | `auto` \| `session` \| `basic` | `auto` | `auto`：先 `POST /session/login` 取会话 Cookie，失败再回退 HTTP Basic；`session`/`basic` 强制单一方式 |
| `gatewayUrl` | string | 由 `consoleUrl` 推导 | MCP 数据面基址；缺省取控制台同协议、同主机名（端口 80/443）。**控制台与网关端口不同（常见情形）时必须显式配置** |
| `pathPrefix` | string | `/mcp-servers` | Higress MCP 公共路由前缀（对应 `McpConstants.MCP_SERVER_PATH_PRE`） |
| `pathSuffix` | string | `''`（空） | 公共端点额外后缀。**官方 2.2.6 标准 Streamable HTTP 地址没有后缀**；仅当你的路由带额外路径段（如 `/mcp`）时设置 |
| `useDirectRoutePath` | boolean | `false` | 为 `true` 时，`DIRECT_ROUTE` 类型服务用 `directRouteConfig.path` 作为公共后缀。注意该字段在官方实现中是**上游路径**（网关会 rewrite），通常不属于公共 URL，仅非标准直连部署时开启 |
| `serverNamePrefix` | string | `''` | DSH 侧服务名前缀，例如 `hg-` 时工具名为 `mcp__hg-<name>__*`，用于避免与手工配置的同名 MCP Server 冲突 |
| `includeTypes` | string[] | `['OPEN_API','DATABASE','DIRECT_ROUTE']` | 允许同步的 Higress MCP 类型（Java 枚举序列化为大写） |
| `includeNames` | string[] | `[]` | 白名单（Higress 服务名）；非空时仅同步列出的服务 |
| `excludeNames` | string[] | `[]` | 黑名单；命中的服务不同步（优先于白名单） |
| `removeOrphans` | boolean | `true` | Higress 删除服务后是否同步从 DSH 注销其实例与工具 |
| `headers` | object | `{}` | 附加到**每个** MCP 端点请求的请求头，例如消费者鉴权 `Authorization: Bearer <consumer-key>` 或 `x-api-key: <key>` |
| `useServerDomains` | boolean | `false` | 服务绑定了指定域名时，把 `domains[0]` 作为 `Host` 头发送（按域名路由的网关需要） |
| `serverOverrides` | object | `{}` | 按 Higress 服务名覆盖，结构见下 |
| `pollIntervalSec` | number | `30` | 轮询 `GET /v1/mcpServer` 的周期（秒） |
| `requestTimeoutMs` | number | `10000` | 控制台 HTTP 请求超时（毫秒） |
| `toolCallTimeoutMs` | number | `60000` | 透传给 `dsh-mcp-client` 的单次工具调用超时 |
| `activateTimeoutMs` | number | `30000` | 等待 MCP 客户端实例激活（含 MCP 初始化握手）的超时 |
| `reconnect` | object | `{enabled:true, initialDelayMs:500, maxDelayMs:30000, maxAttempts:10}` | 透传给 `dsh-mcp-client` 的传输层重连策略 |
| `retryInitialDelayMs` | number | `5000` | 本插件对"激活失败"实例的退避起始间隔 |
| `retryMaxDelayMs` | number | `300000` | 激活重试退避上限 |
| `healthCheckSec` | number | `60` | 主动 MCP `initialize` 健康探测周期；`0` 关闭 |
| `probeTimeoutMs` | number | `5000` | 单次健康探测超时 |
| `healthFailuresBeforeRestart` | number | `3` | 连续探测失败多少次后重启该 MCP 客户端实例 |
| `mcpClientPath` | string | `''` | 显式指定 `@deepseek-ai/dsh-mcp-client` 包目录；自动定位失败时的逃生舱 |
| `transport` | string | `streamable-http` | 目前仅支持 `streamable-http`（DSH 客户端无 SSE 传输），填写其他值会在启动时报错 |

`serverOverrides` 按 Higress 服务名索引，每个键支持：

```yaml
serverOverrides:
  postgres:
    serverName: pg                       # 改写 DSH 侧服务名（影响 mcp__pg__*）
    url: http://gw.example/mcp-servers/postgres   # 完全手写端点，优先于自动推导
    headers:
      Authorization: Bearer <consumer-key>        # 仅该服务的额外请求头
  legacy-db:
    disabled: true                      # 强制不同步该服务
```

## 端点 URL 是如何推导的

默认规则（见 [lib/config.js](./lib/config.js) 的 `deriveServerTarget`）：

```
<gatewayUrl><pathPrefix>/<encodeURIComponent(name)><pathSuffix>
```

默认得到：

```
http://<网关主机>/mcp-servers/<Higress 服务名>
```

**这是 Higress 2.2.6 控制台"MCP 服务 → 连接信息"中 Streamable HTTP 地址的真实形态，末尾没有 `/mcp`。** 该结论依据 higress-console v2.2.6 源码：

- 前端 `frontend/src/pages/mcp/detail.tsx` 中连接地址模板为 `` `${gatewayUrl}/mcp-servers/${name}` ``（SSE 为追加 `/sse`）；
- 常量 `McpConstants.MCP_SERVER_PATH_PRE = "/mcp-servers"`；
- 后端 MCP 路由同样挂在 `/mcp-servers/**`。

历史文档中"`.../<name>/mcp`"的写法是本项目早期的错误假设，会导致标准 Higress 部署返回 404，已在 0.1.0 修正。仅当你的网关前面还有自定义路由/重写（例如外部路径确实多出 `/mcp` 段）时，才设置 `pathSuffix: '/mcp'`，或直接用 `serverOverrides.<name>.url` 手写。

> Higress 为每个纳管的 MCP 服务同时提供 Streamable HTTP 与 SSE 两种接入（SSE 地址为 `/mcp-servers/<name>/sse`）。DSH 的 `dsh-mcp-client` 只支持 `streamable-http` 与 `stdio`，因此本插件统一使用 Streamable HTTP；Higress 的 OpenAPI / 数据库 / 直接代理三种类型都会由 Higress 完成协议桥接，无需关心其原始类型。

## 工作原理

```
┌───────────────┐  ① POST /session/login（或 Basic）  ┌──────────────────────┐
│ Higress 控制台  │ ◄────────────────────────────────► │ higress-client.js    │
│ GET /v1/mcpServer │ ② 轮询全量 McpServer[]          │ 会话 Cookie/401 重登  │
│ GET /system/info │                                  └──────────┬───────────┘
└───────────────┘                                                │ McpServer[]
                                                                 ▼
                                                     ┌──────────────────────┐
                                                     │ sync-manager.js      │
                                                     │ ③ 筛选 + 推导端点/名称 │
                                                     │ ④ 期望集合 vs 运行集合 │
                                                     └──────────┬───────────┘
                                          ⑤ ctx.plugin() 拉起   │   fiber.dispose() 回收
                    ┌──────────────────────┬────────────────────┼────────────────────┐
                    ▼                      ▼                                         ▼
          ┌──────────────────┐  ┌──────────────────┐                            ┌──────────────────┐
          │ dsh-mcp-client    │  │ dsh-mcp-client    │                            │  ...             │
          │ serverName=user   │  │ serverName=postgres│                           │                  │
          └─────────┬────────┘  └─────────┬────────┘                            └──────────────────┘
                    │ 注册 mcp__user__*     │ 注册 mcp__postgres__*
                    ▼                      ▼
              ┌──────────────────────────────────────────────────────────┐
              │ ctx.tools（DSH 工具注册表）—— 模型可直接调用                │
              └──────────────────────────────────────────────────────────┘
```

1. **认证**：`authMode: auto` 时先用账号密码 `POST /session/login` 换取会话 Cookie 并复用；登录接口不可用（或账号在控制台侧走 Basic 体系）时自动回退 `Authorization: Basic …`。请求遇到 401/403 会清理会话并重登/重试一次。
2. **发现**：按 `pollIntervalSec` 轮询 `GET /v1/mcpServer`。该接口为分页响应 `{ success, data: McpServer[], total, … }`，但查询参数中的分页字段省略时返回全部记录，因此插件不带分页参数。同时请求 `GET /system/info` 记录 Higress 版本；该接口在 2.2.6 返回**裸** `{ version, capabilities }`（无 `{success,data}` 包装），插件对两种形态都做了兼容。
3. **筛选与推导**：按 `includeTypes` / `includeNames` / `excludeNames` / `serverOverrides.<name>.disabled` 过滤，再按[上节规则](#端点-url-是如何推导的)得到 `serverName`、URL 与请求头；服务名必须匹配 DSH 工具命名正则 `[A-Za-z0-9_:@/.-]+`，不合法时给出明确的覆盖建议。
4. **对账（diff/reconcile）**：以 Higress 服务名为键对比"期望集合"与"运行实例"：新增则 `ctx.plugin(mcpClientPlugin, mcpConfig)`；端点/名称/请求头变化则先 `dispose()` 旧 Fiber 再拉起；删除且 `removeOrphans: true` 则回收。单个服务失败被隔离，不影响其他服务与轮询循环。
5. **失败重试与健康监督**：
   - 激活期不可达：给 `dsh-mcp-client` 传 `failOnStartupError: true`，让失败以 rejected Fiber 暴露，由本插件按 `retryInitialDelayMs → retryMaxDelayMs` 指数退避确定性重试（避免客户端以"零工具"假激活）。
   - 运行期断连：优先使用 `reconnect.*` 内置退避重连。
   - 重连预算耗尽：健康检查定期向端点发送一次真实 MCP `initialize`（带超时），连续 `healthFailuresBeforeRestart` 次失败即 `dispose()` 并重建实例。
6. **生命周期清理**：插件主循环与斜杠命令都注册在 Cordis effect 上；插件被 HMR 替换或从 profile 移除时，清理器停止定时器、注销命令并回收全部子 Fiber，不残留工具、命令或句柄。

## 斜杠命令

插件可选注册 `/higress-mcp`（依赖 DSH 命令服务 `commands`；在 automation-only / sdk-minimal 等无该服务的部署中会自动跳过，**不影响后台发现与同步主流程**）。

| 命令 | 作用 |
|---|---|
| `/higress-mcp` 或 `/higress-mcp status` | 显示控制台/网关地址、认证模式、最近同步时间与每个服务的状态、端点、失败次数、下次重试时间与错误 |
| `/higress-mcp sync` | 立即执行一次完整轮询与对账 |
| `/higress-mcp reload [服务名]` | 立即重建指定服务的 MCP 客户端；省略服务名时重建全部（用于手工强制重连） |

命令处理遵循 DSH 契约：handler 接收 `{ rawInput, … }`，返回 `{ kind: 'success' | 'error', text }`。

## Higress 侧注意事项

- 数据来源是 **Higress 控制台 → MCP 管理 → MCP 服务**列表，覆盖 `OPEN_API`、`DATABASE`、`DIRECT_ROUTE` 三种类型；从 Nacos MCP Registry 导入并出现在该列表的服务同样会被同步。
- 控制台账号需要 MCP 管理接口的访问权限。若控制台未开启 Basic 回退，请确保账号密码可正常调用 `/session/login`（`authMode: auto` 优先会话登录）。
- MCP 服务开启了**消费者鉴权**（Consumer 鉴权 / Key 认证）时，必须在 `headers`（全局）或 `serverOverrides.<name>.headers`（单服务）中携带凭证，否则 MCP 初始化握手会被网关以 401/403 拒绝，实例状态会显示 `failed`。
- MCP 服务绑定了**特定域名**（`domains` 非空且网关按 Host 路由）时，设置 `useServerDomains: true`（自动取 `domains[0]` 作为 `Host` 头），或用 `serverOverrides.<name>.url` 直接指定可访问地址。
- 控制台地址与网关地址不同属正常：控制台常用于管理（如 `:8001`/`:8080`），MCP 数据面走网关 80/443。推导后的默认网关是"同主机名 + 80/443"，若你的网关是另一个主机名或 NodePort，请显式配置 `gatewayUrl`。

## 设计符合性核查（2026-12-17）

本节回答"当前实现是否满足原始设计"。原始设计：**作为 DSH 插件，从 Higress 发现 MCP 并自动添加到 DSH 内**。

### 总体结论

**主设计闭环已满足**：插件可被 DSH 作为标准 Cordis 插件加载 → 轮询 Higress 控制台发现 MCP 服务 → 按公共契约逐个拉起 `@deepseek-ai/dsh-mcp-client` → 工具以 `mcp__*` 注册进 `ctx.tools` → 增删改自动对账，并具备失败退避、健康重启与卸载清理。本地内置 mock 控制台与 mock MCP 客户端的冒烟测试覆盖了认证回退、首次同步、删除/新增、激活失败退避、强制 reload、端点变更与卸载清理，结果 **ALL ASSERTIONS PASSED**；全部 JS 通过 `node --check`。

本轮对照 **deepseek-harness 官方仓库主干**、本机 `@deepseek-ai/cordis@4.0.4` 与 **higress-console v2.2.6 源码**逐项核对了关键外部契约，并修复了两个会影响真实环境可用性的缺陷。

### 已核对的关键契约

| 契约 | 核对结论 | 依据 |
|---|---|---|
| Higress 服务列表接口 | `GET /v1/mcpServer` 存在；返回 `PaginatedResponse extends Response<List<McpServer>>`，`data` 为数组；分页查询参数省略时返回全量 | higress-console v2.2.6 `McpServerController` / `CommonPageQuery` |
| Higress 登录 | `POST /session/login`，请求体 `{username,password,autoLogin:false}`，成功经 `Set-Cookie` 下发会话 | `SessionController` |
| Higress 版本接口 | `GET /system/info` 返回**裸** `SystemInfo{version,capabilities}`（非 `{success,data}` 包装） | `SystemController` |
| Higress MCP 数据面端点 | Streamable HTTP = `/mcp-servers/<name>`（**无 `/mcp` 后缀**）；SSE = `/mcp-servers/<name>/sse` | `frontend/src/pages/mcp/detail.tsx` 连接模板、`McpConstants.MCP_SERVER_PATH_PRE`、后端路由 |
| MCP 类型枚举 | 按 Java 枚举名序列化为大写 `OPEN_API` / `DATABASE` / `DIRECT_ROUTE`，与 `includeTypes` 默认值一致 | `McpServer.type` 与 `@Schema(allowableValues=…)` |
| DSH 插件形态 | 导出 `name` / `inject=['tools']` / `apply(ctx, config)`；不导出 Schemastery `Config` 以同时兼容 0.2.x/0.3.x | DSH 插件文档与同级已上线插件实践 |
| Cordis 生命周期 | `ctx.effect(execute, label?)` 支持返回异步清理函数；`ctx.plugin()` 返回 thenable Fiber 且具备 `dispose()`；`ctx.get(name, strict=true)` 服务缺失时返回 `undefined` 而非抛错 | 本机 `@deepseek-ai/cordis@4.0.4` 类型与实现（`fiber.d.ts`、`index.js#get`） |
| DSH 命令服务 | `commands.register(def)` 名称匹配 `^[a-z][a-z0-9_-]*$`，`input.hint` 为字符串，handler 收 `{rawInput,…}`，必须返回 `{kind:'success'|'error', text?}`；`register` 返回 disposer | deepseek-harness `packages/interaction/commands` |
| dsh-mcp-client 配置 | 支持 `serverName`、`transport:'streamable-http'`、`url`、`headers`、`toolCallTimeoutMs`、`failOnStartupError`、`reconnect{enabled,initialDelayMs,maxDelayMs,maxAttempts}`；工具名 `mcp__<serverName>__<tool>` | `@deepseek-ai/dsh-mcp-client` README/类型 |
| DSH CLI 安装 | `dsh plugin --profile <p> add <本地目录|tgz|registry|git>`；其底层为 profile 目录的包管理器操作 | deepseek-harness `apps/cli`（args/plugin）与本机 `~/.dsh/profiles/*` 实测结构 |

### 本轮修复与改进

1. **【真实缺陷】默认端点多出 `/mcp` 后缀**：旧默认 `pathSuffix:'/mcp'` 会生成 `…/mcp-servers/<name>/mcp`，该路径在标准 Higress 2.2.6 上不存在（404），等于开箱不可用。已将默认值改为 `''` 并在配置与注释中说明依据；保留 `pathSuffix` 与 `useDirectRoutePath` 作为非标准部署的逃生舱，冒烟测试新增了三种拼接路径的断言。
2. **【真实缺陷】Higress 版本识别恒为 `null`**：`/system/info` 是裸 `SystemInfo`，旧代码只读取 `json.data.version`。已改为同时兼容 `body.version` 与 `body.data.version`，冒烟 mock 也改为真实的裸响应形态。
3. **全量重命名**：包名/仓库名统一为 `dsh-higress-mcp-discovery`，Cordis 插件 id 与日志前缀统一为 `higress-mcp-discovery`，MCP 客户端 `clientInfo.name` 为 `dsh-higress-mcp-discovery`；斜杠命令保持简短稳定的 `/higress-mcp`。
4. **命令注册健壮性**：`ctx.get('commands', false)` + `try/catch` 隔离可选命令的失败；把 `commands.register` 返回的 disposer 挂到独立 effect，插件 HMR/卸载时注销命令，避免陈旧命令残留。
5. **打包元数据**：`package.json` 补齐 `repository/homepage/bugs`（指向新 GitHub 仓库）、`author`、`files`（含 `cordis.patch.yml`）、`npm test` / `npm run check` 脚本与关键词。

### 已知限制与遗留风险（上线前建议知悉）

1. **尚未完成真实 DSH + 真实 Higress 的端到端验证**：当前环境为 Windows 开发机，没有可运行的 dsh CLI 与 Higress 实例，验证手段是"源码级契约核对 + 内置 mock 冒烟 + 语法检查"。建议在测试环境按下方清单做一次真实 E2E。
2. **分发/一键安装通道**：本包目前采用与本机已验证的 `dsh-sysops` 相同的"包安装 + 在 profile `cordis.patch.yml` 手动追加 `insert`"模式，CLI/tgz/本地目录/git 安装均适用。包内**尚未声明** `dsh.bundle.patch` 组合包字段，因此 DSH Web 插件市场式的"一键安装并自动挂载"还不具备；若要上架市场或实现安装即引导配置（必填控制台地址/凭据），下一阶段需补 `dsh.bundle.patch` 与配置引导，并处理与 profile 手工 patch 的同 id 覆盖关系，避免重复 insert。
3. **传输协议仅 Streamable HTTP**：这是 `dsh-mcp-client` 的能力边界（无 SSE transport）。Higress 对三类服务都提供 HTTP 桥接端点，通常无影响；但若网关只暴露 SSE 或使用非标准路径，需要调整 `pathSuffix` 或 `serverOverrides.<name>.url`，SSE 直连暂不支持。
4. **`reconnect` 字段的版本差异**：不同版本的 `dsh-mcp-client` 对 `reconnect` 配置的支持程度可能不同；即使该字段被忽略，本插件的健康探测 + 实例重启仍提供外层兜底。
5. **凭据保管**：`cordis.patch.yml` 中的密码若以明文写入，请将 profile 目录文件权限收紧（类 Unix `chmod 600`）且不要提交到 git；优先使用 `!!js process.env.HIGRESS_PASSWORD` 环境注入。
6. **上游演进回归**：若未来 Higress 修改 `/v1/mcpServer` 的分页默认行为、响应包装、枚举值或 `/mcp-servers` 路径，需要重新核对并回归；当前结论锁定 v2.2.6 源码。

### 建议的真实环境验收清单

1. `npm test` 与 `npm run check` 通过；`npm pack` 得到 tgz。
2. `dsh plugin --profile <profile> add <tgz>` 成功，profile 的 `node_modules` 中出现本包。
3. 追加 patch（填写真实 `consoleUrl`/账号/`gatewayUrl`/必要的 `headers`）并重启或热加载。
4. 日志出现每个预期服务的 `registered ... -> http://.../mcp-servers/<name>`，无 401/404/超时。
5. `/higress-mcp status` 中各服务为 `up`；模型侧能列出并成功调用一个 `mcp__*` 工具。
6. 在 Higress 上新增一个测试 MCP 服务，≤30s 内自动出现；删除后自动消失；对一个停掉的服务执行 `/higress-mcp reload <name>` 能看到退避与恢复。
7. 从 profile 移除 patch/插件后重启，确认子 MCP 实例、工具与 `/higress-mcp` 命令均被清理。

## 排障

| 现象 | 排查与处理 |
|---|---|
| 插件加载即报 `config "consoleUrl" must be a non-empty string` | patch 未生效或缩进/层级错误：确认 `config:` 与 `name:` 同级，且整个 `- insert:` 是顶层数组项；修改后重启 profile |
| 日志 `Cannot reach Higress console` / 超时 | 检查 DSH 机器到 `consoleUrl` 的网络、端口、防火墙与 `requestTimeoutMs`；在 DSH 机器上直接 `curl http://<console>/system/info` 验证 |
| `Higress rejected the credentials` | 账号密码错误，或控制台未启用 Basic 回退且 `/session/login` 不可用；用 `authMode: session` 单独验证登录，必要时确认账号权限 |
| 服务全部 `failed` 且错误为 **404**，URL 形如 `.../mcp-servers/<name>/mcp` | 多为旧配置/旧示例带入了 `pathSuffix: '/mcp'`；删除该后缀（保持默认空值），或按实际网关路由用 `serverOverrides.<name>.url` 手写 |
| 激活失败 **401/403**（MCP 端点，非控制台） | MCP 服务开启了消费者鉴权：在 `headers` 或 `serverOverrides.<name>.headers` 配置 Consumer Token/Key |
| 激活失败且提示域名/路由相关错误 | 网关按 Host 路由：设置 `useServerDomains: true`，或用 `serverOverrides.<name>.url` 指向正确地址 |
| `cannot locate @deepseek-ai/dsh-mcp-client` | 该 profile 缺少 MCP 客户端包；安装 DSH `dsh-base`/对应组合，或设置 `mcpClientPath` 指向包目录（常见于 `profiles/<p>/node_modules/.pnpm/@deepseek-ai+dsh-mcp-client@*/node_modules/@deepseek-ai/dsh-mcp-client`） |
| `/higress-mcp` 命令不存在 | 当前部署未启用 DSH 命令服务（如 automation/sdk-minimal）；不影响自动同步。需要命令请在带交互的 profile（web/tui）中运行 |
| 注册成功但模型看不到/调不了工具 | 执行 `/higress-mcp status` 确认实例为 `up`；确认工具过滤/允许列表未屏蔽 `mcp__*`；查看 DSH 与 MCP 客户端日志中的初始化握手错误 |
| `duplicate serverName` / 名称不合法 | DSH 内已有同名 MCP Server，或 Higress 服务名含非法字符；设置 `serverNamePrefix` 或 `serverOverrides.<name>.serverName`（正则 `[A-Za-z0-9_:@/.-]+`） |
| 服务在 Higress 上存在但未被同步 | 检查 `includeTypes` 是否含其类型、`includeNames`/`excludeNames` 过滤、以及 `serverOverrides.<name>.disabled: true` |

## 开发与测试

本项目零运行时依赖，测试使用 Node 内置模块，无需 `npm install` 即可运行：

```bash
npm test          # 等价于 node test/smoke.mjs：内置 mock Higress + mock MCP 客户端 + 极简 Cordis ctx
npm run check     # 对 index.js 与 lib/*.js 执行 node --check 语法检查
npm pack          # 产出 dsh-higress-mcp-discovery-<version>.tgz
```

冒烟测试覆盖：会话登录与 Basic 回退、401 后重登、服务筛选、三种端点拼接规则（默认无后缀 / 全局 `pathSuffix` / `useDirectRoutePath`）、首次对账、增删与失败退避、强制 reload、端点变更不漂移、卸载清理，以及健康探测对非 MCP 端点的判定。

## 目录结构

```
dsh-higress-mcp-discovery/
├── index.js                     # 插件入口：name/inject/apply、主 effect、可选 /higress-mcp 命令
├── lib/
│   ├── config.js                # 配置归一化与校验、端点/服务名推导、筛选谓词
│   ├── higress-client.js        # Higress 控制台 REST 客户端（会话 Cookie + Basic 回退）
│   ├── mcp-client-resolver.js   # 运行时定位并动态导入 @deepseek-ai/dsh-mcp-client
│   └── sync-manager.js          # 轮询 diff、Fiber 拉起/回收、退避重试、健康探测与重启、状态渲染
├── test/
│   └── smoke.mjs                # 零依赖本地冒烟测试（mock 控制台 + mock MCP 客户端）
├── cordis.patch.yml             # 可复制进 profile 的带注释配置示例（同时打入 tgz）
├── package.json
└── README.md
```

## 许可证

MIT（以 `package.json` 中的 `"license": "MIT"` 声明为准；仓库尚未包含独立的 LICENSE 全文文件，发布公开仓库前建议补齐 MIT 许可证文本）。
