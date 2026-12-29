# dsh-acp-yulia 项目文档

Windows x64 的 Release ZIP 和 TGZ 内置经校验的 Rust Node-API 内核。GitHub 源码安装默认走 JS 兼容路径。参阅[原生构建、回退与复测](../RUST.md)。6.2.0 的验收使用离线模拟 CLI 和真实 DSH 宿主库，既有实机说明保留作历史参考。

> 版本：**6.2.0**（2026-12-29）· 基于上游 [`angusggsimid/dsh-antigravity-acp`](https://github.com/angusggsimid/dsh-antigravity-acp)（MIT）衍生维护
>
> 适用：DeepSeek Harness（DSH）桌面版 / Host 插件；官方 Antigravity CLI（本文实机验证基于 `agy 1.6.1`）。
> 本文包含项目说明与分版本的**代码索引**，覆盖架构、模块符号索引、集成接口、环境变量、模型发现、提示词投递、配置、排障与测试。独立更新日志维护于 [CHANGELOG.md](../CHANGELOG.md)；早期 SSH 阶段设计稿见 [architecture.md](architecture.md)、[configuration.md](configuration.md)、[decisions.md](decisions.md)，冲突处以本文和 `CHANGELOG.md` 为准。

## 1. 项目是什么

`dsh-acp-yulia`（衍生自 `angusggsimid/dsh-antigravity-acp`）把官方 Antigravity CLI 的 ACP 服务接入 DeepSeek Harness，面向 Windows 提供开箱即用体验，让 DSH 的会话、系统提示词、工具调用与额度 UI 可以使用 Antigravity 提供的 Gemini / Claude 模型。

它的核心边界：

- **模型请求走官方进程**：由 `agy acp` / `agy.exe` 持有登录态并访问上游，本插件不复刻 Google HTTP 接口、不保存账号密码。
- **工具仍在 DSH 本机执行**：插件在本机启动 MCP 桥；`agy` 通过回环端口或 SSH 反向隧道回调插件，再由 DSH 执行读文件、写文件、运行代码等工具。
- **同一套逻辑支持两种部署**：本机原生直启（默认，无需 SSH / Git Bash）或 SSH 远端机器。可配置多条路线，每条路线有独立的 provider、进程、工具桥与额度信息。
- **模型目录动态发现**：模型 ID、展示名、思考档位和默认档位来自上游 ACP/CLI，不再在源码中写死矩阵。
- **提示词投递有大小预算**：主对话系统提示词走带内消息并受约 160 KB 模板保护；超长时优先保留头部规则和尾部说明，避免上游 EOF/429。

## 2. 当前能力概览

| 能力 | 当前实现 |
| --- | --- |
| 模型与思考强度 | 实时 ACP 探测 + `agy models` 兜底 + 磁盘缓存 + 被动同步；设置页可手动「刷新模型」 |
| 本机运行 | 自动定位官方 `agy`，隔离 `--gemini-dir` 与 `dsh-bridge` agent，原生 Unicode 路径可用 |
| 网络与自愈 | 自动发现 Clash / 系统代理；L1–L4 诊断（代理与 MCP、Google 连通性、登录态、ACP 进程）；节点优先级故障转移与 ACP 自动重启 |
| 会话 | DSH 会话与 ACP 会话分离映射；空闲回收、`session/resume` 零重放恢复；失效、工具集变化、系统提示版本变化时安全重建 |
| 工具桥 | 每会话 tenant + bearer；MCP 工具列表 `list_changed` 热更新；原生白名单工具进度显示与权限精确匹配 |
| 上下文 | 重复 `<system-reminder>` 同轮去重、跨轮快照去重；冷回放只裁剪历史，保留关键系统规则 |
| 额度 | 本机直接调用 `agy -p "/usage" --output-format json`；设置页、输入框徽章共享缓存；支持点击强刷 |
| 换机便携性 | 支持 `agy.cmd`/`.exe` 无弹窗直启、协议校验兜底代理探测、自建管道隔离、本地真实 Windows workspace、运行中 Clash 进程反查与 UTF-8 BOM 清洗 |
| 可观测性 | `diag.jsonl`、`models-cache.json`、`sessions.json`、`antigravity_doctor` 工具、设置页模型来源与档位展示 |

## 3. 目录结构与代码索引

**v6.2.0 常用入口**

| 任务 | 代码 |
| --- | --- |
| 注册、会话、流式回复 | [apply](../antigravity-acp/index.js#L4911)、[Runtime](../antigravity-acp/index.js#L2494)、[Conversation](../antigravity-acp/index.js#L985)、[Link](../antigravity-acp/index.js#L601)、[SessionStore](../antigravity-acp/index.js#L382) |
| 模型菜单筛选 | [ModelVisibility](../antigravity-acp/model-visibility.js#L3)、[Models](../antigravity-acp/client.js#L1855) |
| 模型和上下文窗口 | [ModelCatalog](../antigravity-acp/models-catalog.js#L621)、[resolveContextWindow](../antigravity-acp/index.js#L2431) |
| 订阅页与额度 | [Panel](../antigravity-acp/client.js#L1985)、[Badge](../antigravity-acp/client.js#L2624)、[applyQuota](../antigravity-acp/quota.js#L681) |
| 诊断和代理 | [applyDoctor](../antigravity-acp/doctor/index.js#L1553)、[ProxyManager](../antigravity-acp/proxy/manager.js#L50)、[LocalProxyGateway](../antigravity-acp/proxy/gateway.js#L593)、[IsolatedMihomoSidecar](../antigravity-acp/proxy/mihomo-sidecar.js#L548) |
| 详细日志 | [事件与字段筛选](../antigravity-acp/diagnostics.js#L32)、[导出接口](../antigravity-acp/diagnostics.js#L107)、[前端保存](../antigravity-acp/client.js#L85) |
| 复测 | [离线测试目录](../antigravity-acp/test/)、[性能与生命周期](../tools/perf/README.md) |

本地动态 MCP 端口在首次使用时监听，固定端口和 SSH 线路仍提前准备。默认 Gemini 窗口上限为 512,000 token，可通过配置覆盖。

> 下面 3.1 至 3.6 的详细行号、行数和测试数量保留为历史索引，基线为 [v5.9.0 的源码](https://github.com/jiangxian349/dsh-acp-yulia/tree/e4a54b6/antigravity-acp)。查阅新版时请使用上表或按符号定位。

### 3.1 仓库布局与运行入口

```text
dsh-acp-yulia/
├─ package.json                   仓库入口包（github: 安装入口；npm test 转发到子包）
├─ antigravity-acp.local.example.json  本机私有配置示例（运行态读 ~/.dsh/antigravity-acp.local.json）
├─ CHANGELOG.md                   独立更新日志（接手后所有变更统一记录于此）
├─ README.md / README.en.md       中英文对外说明与安装指南
├─ antigravity-acp/               实际插件子包（本机开发与打包真源；约 9,000 行源码）
│  ├─ package.json                子包清单与 25 组离线测试 / 实机测试脚本（发版须与根包同步）
│  ├─ cordis.patch.yml            Cordis 插件注册声明（id: antigravity-acp）
│  ├─ index.js          (~3645L)  适配器主干：SessionStore、Link、Conversation、Runtime、MCP 桥、apply()
│  ├─ errors.js          (~538L)  对话窗口全量中文报错翻译（原因+修复）、额度标签中文化与 DSH 安全错误码映射
│  ├─ models-catalog.js  (~811L)  动态模型与思考档位探测、解析、缓存与 ModelCatalog 状态机
│  ├─ tools-policy.js    (~667L)  白名单匹配、描述/Schema 清洗、原生进度、dsh-bridge.md 模板、快照去重
│  ├─ deployment.js      (~272L)  本地配置读写、多路线/窗口上限/Doctor/Tools 归一化
│  ├─ quota.js           (~588L)  本机 ACP 带内 `/usage`（零弹窗）/ CLI 兜底 / SSH 桥额度采集、中文标签/倒计时、缓存与 gemini_quota 工具
│  ├─ client.js         (~1500L)  精简 Web 设置页（诊断置顶、额度上移、默认折叠下拉区）与中文输入框额度徽章
│  ├─ doctor/
│  │  ├─ index.js       (~1030L)  Doctor L1–L4 诊断、双控制器代理管理、出错自愈与 HTTP/工具接口
│  │  ├─ clash.js        (~790L)  Clash/Mihomo controller 发现、测速、HTTP/SOCKS5 探测与节点故障转移
│  │  ├─ env.js          (~595L)  本机代理发现、reg.exe 全路径检测、agy 定位与带代理登录命令
│  │  └─ auth.js         (~106L)  agy 登录态探测与报错分类
│  ├─ proxy/
│  │  ├─ gateway.js      (~450L)  本地动态中转网关（热切换、HTTP→SOCKS5 远程 DNS、回环护栏、协议探测）
│  │  ├─ mihomo-sidecar.js (~450L) 极简隔离 Mihomo 独享内核编排、YAML 清洗与防孤儿回收
│  │  └─ manager.js      (~320L)  4 档插件独立代理编排与零重启热切换控制器
│  ├─ locale/{zh,en}.json         插件中英文元信息
│  ├─ icon.svg                    插件图标
│  └─ test/                       mock ACP、27 组离线单测与 2 组真实主机脚本
├─ specs/                         功能规划、开源调研与任务拆解文档（如 isolated-proxy/）
└─ docs/
   ├─ project-guide.md            本文：v5.10.0 权威文档 + 代码索引
   ├─ publishing.md               公开发布边界与双 package.json 维护说明
   ├─ setup.md / setup.en.md      部署与配置指南
   ├─ testing/                    功能级 TDD 验证与实测证据报告
   └─ architecture.md / configuration.md / decisions.md / history/  早期 SSH 阶段设计记录
```

- **双 `package.json` 约定**：外部 `github:jiangxian349/dsh-acp-yulia` 读根 [package.json](../package.json)，子包清单在 [antigravity-acp/package.json](../antigravity-acp/package.json)；升级版本号、增减源文件或调整 `exports`/`dsh` 字段时须两处同步。
- **零外部依赖**：纯 Node ESM，运行期依赖由 Cordis 通过 `export const inject = ['llm', 'credentials', 'connection', 'tools']`（[index.js:50](../antigravity-acp/index.js#L50)）注入。

### 3.2 高频改造任务导航（改什么去哪找）

| 改动目标 | 优先入口（文件与位置） | 对应回归测试 |
| --- | --- | --- |
| 对话流式输出、续写、空轮重试、取消/看门狗 | [index.js](../antigravity-acp/index.js) `Conversation`（:717）、`Runtime.#streamLocked`（:3185） | `adapter.test.mjs`、`turn-fence.test.mjs`、`recovery.test.mjs` |
| 上下文窗口上限、多步用量差分上报、429 软错误与压缩保护 | [index.js](../antigravity-acp/index.js) `toDshUsageChunk`（:1713）、`resolveContextWindow`（:1772）、`detectSoftErrorText`（:1797） | `usage-and-compaction.test.mjs`、`context-window.test.mjs` |
| ACP 会话创建/恢复/空闲回收/容量上限/丢失自愈 | [index.js](../antigravity-acp/index.js) `SessionStore`（:290）、`Runtime.ensureSession`（:2825）、`#sweep/#reclaim/#evictIdle`（:2646–2675） | `capacity.test.mjs`、`model-switch.test.mjs`、`session-lost*.test.mjs` |
| 主系统提示词投递、160KB/120KB 预算裁剪、历史回放 | [index.js](../antigravity-acp/index.js) `extractSessionSystemPrompt`（:365）、`fitInbandSystemPrompt`（:1387）、`renderTranscript`（:1488） | `system-prompt.test.mjs`、`prompt-shape.test.mjs` |
| 动态模型/思考档位发现、缓存、冷启动竞态、`configure()` | [models-catalog.js](../antigravity-acp/models-catalog.js) `ModelCatalog`（:550）、[index.js](../antigravity-acp/index.js) `Runtime.refreshModels`（:1880）、`Runtime.configure`（:3030） | `dynamic-models.test.mjs`、`context-window.test.mjs` |
| MCP 工具桥、SSE 响应、`tools/list_changed` 热更新 | [index.js](../antigravity-acp/index.js) `Runtime.#http`（:2676）、`#sseResult`（:2762）、`Runtime.toolDelta`（:2989） | `features.test.mjs`、`native-progress-and-hot-reload.test.mjs` |
| 原生工具白名单、描述/Schema 清洗、`dsh-bridge.md`、快照去重 | [tools-policy.js](../antigravity-acp/tools-policy.js) 全文件 | `tool-injection.test.mjs`、`native-progress-and-hot-reload.test.mjs` |
| 图片/PDF/音视频/Office 附件提示与分流 | [tools-policy.js](../antigravity-acp/tools-policy.js) `formatAttachmentHint`（:481）、[index.js](../antigravity-acp/index.js) `blocksFromContent`（:1397） | `file-attachment.test.mjs` |
| 本机原生启动、自动代理发现、`agy` 定位、Unicode 路径 | [doctor/env.js](../antigravity-acp/doctor/env.js) `discoverActiveProxy`（:207）、`resolveAgyBinary`（:306）、`buildLocalAgySpawnSpec`（:489） | `doctor.test.mjs` |
| 插件独立代理（本地中转网关、SOCKS5 桥接、隔离 Mihomo 独享内核、4 档热切换） | [proxy/gateway.js](../antigravity-acp/proxy/gateway.js) `LocalProxyGateway`、[proxy/mihomo-sidecar.js](../antigravity-acp/proxy/mihomo-sidecar.js) `IsolatedMihomoSidecar`、[proxy/manager.js](../antigravity-acp/proxy/manager.js) `ProxyManager` | `proxy-gateway.test.mjs`、`mihomo-sidecar.test.mjs`、`proxy-integration.test.mjs` |
| L1–L4 自动诊断、Clash 测速与节点故障转移、自愈触发 | [doctor/index.js](../antigravity-acp/doctor/index.js) `Doctor`（:87）、[doctor/clash.js](../antigravity-acp/doctor/clash.js) `failoverClashNode`（:631）、[doctor/auth.js](../antigravity-acp/doctor/auth.js) | `doctor.test.mjs` |
| 远端 SSH 反向隧道、端口轮换、孤儿隧道清理、旧二进制重启 | [index.js](../antigravity-acp/index.js) `Link`（:458）、`Runtime.#spawnTunnel/#verifyTunnel/#rotateRemotePort`（:2398–2580）、`#restartFront`（:2210） | `front-stale.test.mjs`、`recovery.test.mjs` |
| 对话窗口报错中文翻译（原因+修复）与 DSH 安全错误码映射 | [errors.js](../antigravity-acp/errors.js) `formatChatFailure`（:166）、`formatQuotaError`（:123）、`formatEmptyTurnMessage`（:55）；[index.js](../antigravity-acp/index.js) `mapFailure`（:1623） | `errors-and-settings-ui.test.mjs`、`usage-and-compaction.test.mjs` |
| 本地/远端订阅额度采集与缓存、`gemini_quota` 工具 | [quota.js](../antigravity-acp/quota.js) `collectLocalRoute`（:259）、`parseAcpUsageMarkdown`（:173）、`applyQuota`（:508）；[index.js](../antigravity-acp/index.js) `Runtime.queryLocalUsage`（:1957） | `quota-acp.test.mjs`、`doctor.test.mjs`、`client-badge.test.mjs` |
| 设置页（诊断置顶/额度上移/折叠区）与中文额度角标 UI | [client.js](../antigravity-acp/client.js) `CollapsibleSection`（:366）、`TopDiagnosisSection`（:610）、`Panel`（:910）、`Badge`（:1343） | `client-badge.test.mjs`、`errors-and-settings-ui.test.mjs` |
| 新增配置项 / 路线结构 / 本地配置文件读写 | [deployment.js](../antigravity-acp/deployment.js) `routes`（:159）、`normalizeDoctorConfig`（:191）、`normalizeToolsConfig`（:214） | `dynamic-models.test.mjs`、`doctor.test.mjs` |

### 3.3 核心源码文件与符号索引

#### 1) [antigravity-acp/index.js](../antigravity-acp/index.js)（~3643 行，核心适配器）

| 区块 / 符号 | 行号 | 说明 |
| --- | --- | --- |
| `export const inject` / 常量与策略配置 | `:50–261` | Cordis 注入声明；显式/默认窗口（`CONTEXT_WINDOW` :93）、超时、容量、重放预算（`REPLAY_BUDGET_BYTES` :235、`INBAND_SYSTEM_BUDGET_BYTES` :239）、错误正则 |
| `log` / `diag` | `:272`, `:282` | 日志与 `~/.dsh/cache/antigravity-acp/diag.jsonl` 结构化诊断事件写入 |
| `class SessionStore` | `:290–337` | `sessions.json` 持久化映射（`get` :302、`set` :304、`delete` :309、`save` :321） |
| 提示词与工具名辅助函数 | `:339–456` | `extractSessionSystemPrompt`（:365）、`normalizeToolName`（:405）、`exposedName`（:431）、`resolveToolName`（:443） |
| `class Link` | `:458–715` | `agy acp` 前台子进程（本机/SSH）与 stdio JSON-RPC 收发（`start` :481、`#start` :496、`#onNotification` :642、`#onRequest` :653、`request` :688、`stop` :708） |
| `class Conversation` | `:717–1290` | 单条 DSH 会话（`会话ID:用途`）状态机：`takeStepUsage`（:879，逐 step 用量差分）、`onUpdate`（:928，流式分块/`usage_update`/原生进度）、`onTool`（:1036）、`deliverResults`（:1095）、`beginTurn`（:1173）、`startWatchdog`（:1222）、`close`（:1279） |
| 提示词裁剪、用量归一化、窗口与软错误防护 | `:1292–1812` | `toolFingerprint`（:1298）、`fitInbandSystemPrompt`（:1387）、`blocksFromContent`（:1397）、`renderTranscript`（:1488）、`sanitizeToolText`（:1573）、`mcpContentOf`（:1596）、`mapFailure`（:1622）、`normalizeRawUsage`（:1664）、`toDshUsageChunk`（:1713）、`resolveContextWindow`（:1772）、`detectSoftErrorText`（:1797） |
| `class Runtime` — 生命周期、模型刷新与带内额度探测 | `:1814–2284` | 多路线运行时：`refreshModels`（:1880）、`queryLocalUsage`（:1957，复用隔离 ACP Link 执行 `/usage` 并共享模型探测）、`statusSnapshot`（:2112）、`start`（:2134）、`#restartFront`（:2210） |
| `class Runtime` — 隧道与容量回收 | `:2285–2675` | 远端隔离目录准备（`#prepareRemoteHome` :2285）、MCP 监听（`#listen` :2327）、SSH 反向隧道与健康校验（`ensureReachable` :2365，所有 `ssh` 子进程启用 `windowsHide: true`）、空闲回收（`#sweep` :2646） |
| `class Runtime` — MCP 服务与会话编排 | `:2676–3184` | `#http`（:2676）、`#sseResult`（:2762，内联 `notifications/tools/list_changed`）、`conversationFor`（:2793）、`ensureSession`（:2825）、`toolDelta`（:2989）、`configure`（:3030，模型与 `thought_level` 下发）、`stream`（:3127） |
| `Runtime.#streamLocked` | `:3185–3559` | 单轮执行主循环：带内系统提示组装、`session/prompt`、逐 step `takeStepUsage()`、软错误拦截、工具挂起返回、续写与空轮重试 |
| `createAdapter` / `export function apply` | `:3561`, `:3623` | 构造 DSH LLM Adapter（`listModels`、`resolveModel` 调用 `resolveContextWindow`、`prepareCall`），并在 `apply(ctx)` 挂载 Quota、Doctor 与各路线 Runtime |

#### 2) [antigravity-acp/models-catalog.js](../antigravity-acp/models-catalog.js)（~811 行，动态模型目录）

| 导出符号 | 行号 | 说明 |
| --- | --- | --- |
| `modelsCachePath` / `formatEffortLabel` / `sortEfforts` | `:25`, `:30`, `:45` | 缓存路径（支持 `DSH_AGY_MODELS_CACHE_FILE`）与思考档位排序/中文友好标签格式化 |
| `normalizeModelEntry` / `flattenConfigOptionChoices` | `:69`, `:99` | 模型条目规范化与 ACP `configOptions` 树形候选项展平 |
| `parseAcpConfigOptions` / `parseAvailableModels` / `parseAcpSessionCatalog` | `:125`, `:191`, `:335` | 解析 ACP `configOptions`、`models.availableModels` 及会话响应中的完整目录与默认档位 |
| `parseAgyModelsCliOutput` | `:314` | 解析 `agy models` TSV 输出并按最长前缀归并基础模型与思考档位 |
| `probeModelsOnSession` / `discoverModelsViaAcp` / `discoverModelsViaCli` | `:399`, `:452`, `:466` | 复用既有探测会话（`probeModelsOnSession`，供 `/usage` 强刷共享）或独立轻量探测会话 + 本机 CLI 兜底 |
| `class ModelCatalog` | `:550–811` | 磁盘读写（`#loadFromDisk` :577、`#saveToDisk` :600）、查询（`list` :631、`get` :643、`isStale` :624）、被动吸收（`ingestAcpSession` :691、`ingestConfigOptions` :722、`ingestBridgeModels` :786）、摘要输出（`summary` :799） |

#### 3) [antigravity-acp/tools-policy.js](../antigravity-acp/tools-policy.js)（~667 行，工具策略与上下文去重）

| 导出符号 | 行号 | 说明 |
| --- | --- | --- |
| `DEFAULT_ALLOWED_BUILTIN_TOOLS` / `DEFAULT_TOOL_DESC_MAX` / `MANAGED_AGENT_MARKER` | `:9`, `:15`, `:17` | 默认原生白名单（`generate_image`、`search_web`、`read_file`）、描述上限 8000、托管标记 `v2` |
| `resolveAllowedBuiltins` / `normalizeBuiltinToolName` / `matchAllowedBuiltinTool` / `isAllowedBuiltinTool` | `:52`, `:76`, `:92`, `:113` | 精确工具名匹配与白名单解析（本地配置 + `DSH_AGY_ALLOWED_BUILTINS`） |
| `classifyToolUpdate` / `nativeToolPhase` / `formatNativeToolProgress` | `:122`, `:151`, `:186` | `agy 1.6.x` 工具更新事件分类与思考区中文进度文案 |
| `truncateToolDescription` / `sanitizeSchema` / `formatToolSummary` | `:224`, `:262`, `:333` | 工具描述裁剪、JSON Schema 清洗（支持 `const`/可空 `anyOf`/`oneOf`）与 `<harness_tool_update>` 摘要 |
| `buildBridgeInstructionBody` / `buildBridgeAgentMarkdown` / `isManagedBridgeAgentFile` | `:374`, `:395`, `:424` | 生成与校验托管版 `dsh-bridge.md` |
| `buildSystemPreamble` / `buildToolRules` / `formatAttachmentHint` / `buildCompactToolInventory` | `:437`, `:442`, `:481`, `:503` | 系统规则、按文件类型分流的附件提示词与 `<harness_tools>` 清单 |
| `classifySnapshotMessage` / `dedupeDeltaContextMessages` / `compactTranscriptMessages` | `:519`, `:550`, `:610` | `<system-reminder>` 同轮去重、跨轮快照哈希去重与冷回放历史折叠 |

#### 4) [antigravity-acp/deployment.js](../antigravity-acp/deployment.js)（~272 行，本机配置与路线）

| 导出符号 | 行号 | 说明 |
| --- | --- | --- |
| `localFilePath` / `readLocalConfig` / `writeLocalConfig` | `:14`, `:18`, `:27` | `~/.dsh/antigravity-acp.local.json`（或 `DSH_AGY_LOCAL_FILE`）原子读写 |
| `normalizeConfiguredModels` / `routes` | `:68`, `:159` | 路线归一化、显式 `contextWindow`/`contextWindows` 解析、离线模型种子解析、多路线去重命名 |
| `normalizeDoctorConfig` / `doctorConfig` / `saveDoctorConfig` | `:191`, `:209`, `:236` | Doctor 与 Clash 优先级/屏蔽节点配置读取与持久化 |
| `normalizeToolsConfig` / `toolsConfig` | `:214`, `:231` | `tools` 配置项（白名单、描述上限、原生进度、快照去重） |
| `deployment` / `requireSsh` | `:257`, `:267` | 全局 `clientName`/`screenshotDir` 与 SSH 路线校验 |

#### 5) [antigravity-acp/quota.js](../antigravity-acp/quota.js)（~564 行，订阅额度）

| 导出符号 | 行号 | 说明 |
| --- | --- | --- |
| `groupsOf` / `publicStatus` | `:46`, `:81` | 额度分组解析（Gemini / Claude·GPT 5h 与周窗口）与对外 JSON 组装 |
| `parseLocalUsageOutput` / `parseAcpResetTime` / `parseAcpUsageMarkdown` | `:97`, `:137`, `:173` | 解析隔离 ACP `/usage` Markdown（按本地时区安全转换 `CST` 等缩写）及旧版 CLI JSON 兜底 |
| `collectLocalRoute` / `invalidateQuotaCache` / `applyQuota` | `:259`, `:398`, `:484` | 优先走 `runtime.queryLocalUsage`（零 MCP 启动/零黑框）+ 30 分钟登录态缓存、注册 `/api/agy-subscription/status`（:490）与 `gemini_quota` 工具（:520） |

#### 6) `antigravity-acp/doctor/`（~2236 行，诊断、代理、Clash 与登录）

| 文件与符号 | 行号 | 说明 |
| --- | --- | --- |
| [doctor/index.js](../antigravity-acp/doctor/index.js) `classifyRepairableError` | `:37` | 将对话错误归类为可自愈 / 认证 / 不可恢复 |
| [doctor/index.js](../antigravity-acp/doctor/index.js) `class Doctor` | `:87–713` | L1–L4 `diagnose`（:310）、出错回调 `onTurnFailure`（:277）、状态快照 `getStatus`（:144）、`testClashNodes`（:224）、`selectClashNodeManually`（:248）、`refreshModels`（:667） |
| [doctor/index.js](../antigravity-acp/doctor/index.js) `applyDoctor` | `:727` | 注册 7 个 `/api/agy-doctor/*` HTTP 接口（:736–765）与 `antigravity_doctor` 工具（:794） |
| [doctor/clash.js](../antigravity-acp/doctor/clash.js) `discoverController` / `getClashState` | `:165`, `:260` | 自动发现 Clash Verge / Mihomo Party / Nyanpasu / FlClash 命名管道、Unix Socket 与 YAML 配置 |
| [doctor/clash.js](../antigravity-acp/doctor/clash.js) `testClashNode` / `selectClashNode` / `closeGoogleConnections` | `:363`, `:386`, `:402` | Google 双端点测速、切换节点与清理旧 Google 连接 |
| [doctor/clash.js](../antigravity-acp/doctor/clash.js) `probeGoogleViaProxy` / `probeGoogleDirect` / `buildFailoverOrder` / `failoverClashNode` | `:542`, `:562`, `:589`, `:631` | 代理/直连双端点探测、优先级排序（排除 `disabledNodes`）与自动故障转移 |
| [doctor/env.js](../antigravity-acp/doctor/env.js) `discoverActiveProxy` / `readSystemProxy` / `probeCommonProxyPort` | `:207`, `:121`, `:189` | Clash `mixed-port` → 插件配置 → 环境变量 → 系统代理 → TUN → 常见端口逐级发现 |
| [doctor/env.js](../antigravity-acp/doctor/env.js) `resolveAgyBinary` / `ensureLocalBridgeAgent` / `buildLocalAgySpawnSpec` | `:306`, `:423`, `:489` | Unicode 安全定位 `agy.exe`、自动维护隔离目录 `dsh-bridge.md` 与空 `mcp_config.json`、构造无 Shell 启动参数 |
| [doctor/auth.js](../antigravity-acp/doctor/auth.js) `classifyAuthOutput` / `checkAgyAuth` | `:28`, `:84` | 只读检查 `agy login --status`（仅提示，不弹浏览器） |

#### 7) [antigravity-acp/client.js](../antigravity-acp/client.js)（~1500 行，浏览器端 UI）

| 区块 / 组件 | 行号 | 说明 |
| --- | --- | --- |
| 共享订阅 Store（`refresh` / `useSubscription`） | `:11–132` | `localStorage` 快照缓存（`dsh.agy.subscription.snapshot.v2`）、单飞去重、1 分钟新鲜期与 5 分钟轮询 |
| `doctorPost`、中文额度格式化与 UI 原语 | `:133–424` | `formatWindowLabel` / `formatGroupName` / `formatClientQuotaError`、`WindowCard`、`CollapsibleSection`（:366） |
| `useDoctorController` / `TopDiagnosisSection` / `ClashPolicyBody` | `:425–908` | 顶部紧凑诊断卡（默认折叠 4 层明细、`auth_required` 直显）与折叠区内的 Clash 策略/节点排序面板 |
| `Panel` | `:910–1170` | 精简设置页：诊断置顶 → 订阅额度（五小时额度/周额度）→ 默认折叠区（排查日志、代理与节点优先级、模型列表、连接与安全详情） |
| `Badge` | `:1172–1466` | 聊天输入框右侧中文额度角标（`五小时额度 XX% · 周额度 XX%`），含 `turnErrorMessage` 换行 CSS 注入与单击强刷 |
| 插件出口 `apply(ctx)` | `:1468–1499` | 注册 `settings.section`（:1472）与 `conversation.input.right`（:1483）两个前端槽位 |

### 3.4 DSH 集成点索引

| 类型 | 名称 / 路径 | 注册位置 | 作用 |
| --- | --- | --- | --- |
| **HTTP API** | `POST /api/agy-subscription/status` | [quota.js:513](../antigravity-acp/quota.js#L513) | 查询/强刷多路线订阅额度（`force: true` 时单会话同步刷新额度与模型目录） |
| **HTTP API** | `POST /api/agy-doctor/status` | [doctor/index.js:736](../antigravity-acp/doctor/index.js#L736) | 获取代理、Clash、模型目录与最近诊断摘要 |
| **HTTP API** | `POST /api/agy-doctor/check` | [doctor/index.js:740](../antigravity-acp/doctor/index.js#L740) | 执行只读 L1–L4 诊断 |
| **HTTP API** | `POST /api/agy-doctor/repair` | [doctor/index.js:744](../antigravity-acp/doctor/index.js#L744) | 执行自动修复（含撤离屏蔽节点、Clash 故障转移、重启 ACP） |
| **HTTP API** | `POST /api/agy-doctor/config` | [doctor/index.js:748](../antigravity-acp/doctor/index.js#L748) | 保存 Doctor / Clash 优先级与屏蔽列表配置 |
| **HTTP API** | `POST /api/agy-doctor/clash/select` | [doctor/index.js:755](../antigravity-acp/doctor/index.js#L755) | 手动切换 Clash 节点并清理旧连接 |
| **HTTP API** | `POST /api/agy-doctor/clash/test` | [doctor/index.js:759](../antigravity-acp/doctor/index.js#L759) | 批量测试候选 Clash 节点对 Google 端点延迟 |
| **HTTP API** | `POST /api/agy-doctor/models/refresh` | [doctor/index.js:763](../antigravity-acp/doctor/index.js#L763) | 强制探测所有路线的最新模型与思考档位 |
| **MCP 桥接** | `POST http://127.0.0.1:<port>/mcp/<tenant>` | [index.js:2556](../antigravity-acp/index.js#L2556) | 承接 `agy` 发来的 `tools/list` / `tools/call` 并经 SSE 回传结果与 `list_changed` |
| **DSH 工具** | `gemini_quota` | [quota.js:543](../antigravity-acp/quota.js#L543) | 供模型查询当前五小时额度与周额度剩余及本地重置时间 |
| **DSH 工具** | `antigravity_doctor` | [doctor/index.js:794](../antigravity-acp/doctor/index.js#L794) | 支持 `status`/`check`/`repair`/`test_clash`/`select_node`/`set_priority`/`refresh_models` |
| **前端槽位** | `settings.section` (`id: agy-subscription`) | [client.js:1472](../antigravity-acp/client.js#L1472) | 设置侧栏「Antigravity 订阅」精简面板 |
| **前端槽位** | `conversation.input.right` (`id: agy-subscription-quota`) | [client.js:1483](../antigravity-acp/client.js#L1483) | 输入框右侧可点击强刷的中文额度角标 |
| **Cordis 事件** | `ctx.emit('llm/models-updated', provider)` | [index.js:1868](../antigravity-acp/index.js#L1868) | 动态模型目录变更后通知 DSH 刷新模型选择器 |

### 3.5 环境变量索引（`DSH_AGY_*`）

| 分类 | 环境变量与源码定位 |
| --- | --- |
| **模型与探测** | `DSH_AGY_DYNAMIC_MODELS`（[index.js:106](../antigravity-acp/index.js#L106)）、`DSH_AGY_MODELS_TTL_MS`（:108）、`DSH_AGY_MODELS_TIMEOUT_MS`（:110）、`DSH_AGY_MODELS_CACHE_FILE`（[models-catalog.js:26](../antigravity-acp/models-catalog.js#L26)）、`DSH_AGY_MODEL_ID` / `DSH_AGY_MODEL_NAME`（[deployment.js:140–141](../antigravity-acp/deployment.js#L140-L141)）、`DSH_AGY_MOCK_CATALOG`（[index.js:112](../antigravity-acp/index.js#L112)）、`DSH_AGY_WARMUP`（:104） |
| **提示词与上下文** | `DSH_AGY_REPLAY_BYTES`（[index.js:235](../antigravity-acp/index.js#L235)）、`DSH_AGY_REPLAY_FOREIGN_TURNS`（:1554）、`DSH_AGY_META_SYSTEM_PROMPT`（:102）、`DSH_AGY_CONTEXT_WINDOW`（:99，零配置时 Gemini 系列默认锁 512K，显式上限优先且不被 `usage_update.size` 抬高）、`DSH_AGY_CONTINUATIONS`（:101） |
| **工具与去重** | `DSH_AGY_ALLOWED_BUILTINS`（[tools-policy.js:53](../antigravity-acp/tools-policy.js#L53)）、`DSH_AGY_TOOL_DESC_MAX`（[index.js:75](../antigravity-acp/index.js#L75)）、`DSH_AGY_NATIVE_PROGRESS`（:77）、`DSH_AGY_DEDUPE_CONTEXT`（:79）、`DSH_AGY_RELAY_AFTER_MS`（:118） |
| **会话与超时** | `DSH_AGY_SESSION_STORE`、`DSH_AGY_SESSION_STORE_MAX`、`DSH_AGY_RESUME`、`DSH_AGY_SESSION_REPAIRS`、`DSH_AGY_MAX_SESSIONS`、`DSH_AGY_MAX_SESSIONS_HARD`、`DSH_AGY_IDLE_MS`、`DSH_AGY_SWEEP_MS`、`DSH_AGY_PROMPT_TIMEOUT_MS`、`DSH_AGY_STALL_TIMEOUT_MS`（首响应卡死自动诊断阈值，默认读取 `doctor.stallTimeoutSec=45s`）、`DSH_AGY_IDLE_TIMEOUT_MS`（默认 180s）、`DSH_AGY_WORK_IDLE_TIMEOUT_MS`、`DSH_AGY_WATCHDOG_TICK_MS`、`DSH_AGY_INIT_TIMEOUT_MS` / `DSH_AGY_SESSION_NEW_TIMEOUT_MS` / `DSH_AGY_SESSION_RESUME_TIMEOUT_MS` / `DSH_AGY_CONFIG_TIMEOUT_MS`、`DSH_AGY_QUIET_MS` / `DSH_AGY_QUIET_MAX_MS` |
| **启动、代理与 SSH** | `DSH_AGY_LOCAL_FILE`（[deployment.js:15](../antigravity-acp/deployment.js#L15)）、`DSH_AGY_MODE`（:139）、`DSH_AGY_BINARY`（:149）、`DSH_AGY_LOCAL_HOME`（[doctor/env.js:410](../antigravity-acp/doctor/env.js#L410)）、`DSH_AGY_HOME`（[deployment.js:152](../antigravity-acp/deployment.js#L152)）、`DSH_AGY_CWD`（[index.js:222](../antigravity-acp/index.js#L222)）、`DSH_AGY_ACP_COMMAND`（:257）、`DSH_AGY_PROXY`（[doctor/env.js:246](../antigravity-acp/doctor/env.js#L246)）、`DSH_AGY_SSH_HOST` / `DSH_AGY_SSH_KEY`（[deployment.js:146–147](../antigravity-acp/deployment.js#L146-L147)）、`DSH_AGY_MCP_PORT`（:117）、`DSH_AGY_NO_TUNNEL`（[index.js:259](../antigravity-acp/index.js#L259)）、`DSH_AGY_TUNNEL_PORTS` / `DSH_AGY_TUNNEL_SPAWNS`（:198, :205） |
| **Doctor、Clash 与额度** | `DSH_AGY_DOCTOR`（[doctor/index.js:278](../antigravity-acp/doctor/index.js#L278)）、`DSH_AGY_CLASH_API` / `DSH_AGY_CLASH_SECRET`（[doctor/clash.js:166–167](../antigravity-acp/doctor/clash.js#L166-L167)）、`DSH_AGY_QUOTA_URL` / `DSH_AGY_QUOTA_CREDENTIAL`（[deployment.js:153–154](../antigravity-acp/deployment.js#L153-L154)）、`DSH_AGY_CLIENT_NAME` / `DSH_AGY_SCREENSHOT_DIR`（:263–264） |

### 3.6 测试文件索引（`antigravity-acp/test/`）

| 测试文件 | 行数 | 覆盖主题 |
| --- | ---: | --- |
| [mock-agy-acp.mjs](../antigravity-acp/test/mock-agy-acp.mjs) | 517 | 离线 stdio Mock ACP 服务器（支持延迟、故障注入、`MOCK_PROMPT_CAPTURE`、多步 `turnUsage` 与软错误模拟） |
| [flaky-acp.sh](../antigravity-acp/test/flaky-acp.sh) | 13 | 前 N 次启动失败的故障包装脚本（供 `recovery.test.mjs` 使用） |
| [adapter.test.mjs](../antigravity-acp/test/adapter.test.mjs) | 303 | 适配器端到端主流程、并发、工具调用与错误边界 |
| [capacity.test.mjs](../antigravity-acp/test/capacity.test.mjs) | 186 | 会话软/硬上限、空闲回收、跨会话隔离与拒绝文案 |
| [recovery.test.mjs](../antigravity-acp/test/recovery.test.mjs) | 195 | 启动失败不锁死 provider、单会话崩溃隔离恢复 |
| [model-switch.test.mjs](../antigravity-acp/test/model-switch.test.mjs) | 167 | 切换模型/思考档位、空闲恢复与外部插话重放 |
| [turn-fence.test.mjs](../antigravity-acp/test/turn-fence.test.mjs) | 159 | 轮次围栏：防止上一轮延迟尾部 chunk 串入下一轮 |
| [features.test.mjs](../antigravity-acp/test/features.test.mjs) | 128 | 带内工具增量、`dsh_call_tool` 逃生舱、长输出续写 |
| [file-attachment.test.mjs](../antigravity-acp/test/file-attachment.test.mjs) | 130 | 图片 base64、文件绝对路径、冷回放保留与全模态分流 |
| [context-window.test.mjs](../antigravity-acp/test/context-window.test.mjs) | 70 | `usage_update` 动态上下文窗口采纳与单轮 token usage |
| [front-stale.test.mjs](../antigravity-acp/test/front-stale.test.mjs) | 83 | `agy` 自更新后旧二进制 `.old` 报错触发前台自动替换 |
| [session-lost-wording.test.mjs](../antigravity-acp/test/session-lost-wording.test.mjs) | 80 | 多版本 `agy` 会话丢失报错文案（`-32002` / `trajectory not found`）识别 |
| [session-lost.test.mjs](../antigravity-acp/test/session-lost.test.mjs) | 153 | worker 丢失或前台重启后自动清理死会话并重建重放 |
| [session-lost-budget.test.mjs](../antigravity-acp/test/session-lost-budget.test.mjs) | 133 | 连续重试均丢会话时的预算上限与终止保护 |
| [prompt-shape.test.mjs](../antigravity-acp/test/prompt-shape.test.mjs) | 161 | 多条 user 块与注入消息转发形状回归 |
| [doctor.test.mjs](../antigravity-acp/test/doctor.test.mjs) | 513 | L1–L4 诊断、Clash 优先级故障转移、屏蔽节点撤离、代理发现与配置持久化 |
| [tool-injection.test.mjs](../antigravity-acp/test/tool-injection.test.mjs) | 340 | 8000 字工具描述、Schema 清洗、权限精确匹配、去重复注入与 `dsh-bridge.md` 同步 |
| [native-progress-and-hot-reload.test.mjs](../antigravity-acp/test/native-progress-and-hot-reload.test.mjs) | 376 | 原生工具进度推送、`<system-reminder>` 同轮/跨轮/冷回放去重、MCP `list_changed` 热更新 |
| [client-badge.test.mjs](../antigravity-acp/test/client-badge.test.mjs) | 436 | `client.js` 输入框额度角标点击强刷、状态机与单飞去重 |
| [dynamic-models.test.mjs](../antigravity-acp/test/dynamic-models.test.mjs) | 358 | ACP/CLI 模型发现、最长前缀分组、缓存、事件通知、`configure()` 冷启动竞态与静态锁定 |
| [system-prompt.test.mjs](../antigravity-acp/test/system-prompt.test.mjs) | 224 | 主系统提示词带内 120KB/160KB 预算拟合、旧坏 `_meta` 会话拦截与一次性 `options.system` |
| [usage-and-compaction.test.mjs](../antigravity-acp/test/usage-and-compaction.test.mjs) | 410 | Gemini 零配置默认 512K 与显式覆盖、多步工具循环逐 step 差分 usage、工具步间压缩重建轻会话与空回复/429 软错误 fail-closed 压缩保护（30 项断言） |
| [quota-acp.test.mjs](../antigravity-acp/test/quota-acp.test.mjs) | 264 | 隔离 ACP `/usage` 零黑框强刷、本地时区 `CST` 重置时间解析、登录态缓存、会话隔离与全仓 `windowsHide` 静态审计（9 项断言） |
| [errors-and-settings-ui.test.mjs](../antigravity-acp/test/errors-and-settings-ui.test.mjs) | 487 | 26 类对话窗口中文报错与 DSH 安全码校验、旧缓存额度中文化、设置页顺序与默认折叠下拉交互、软错误拦截与 `auth_required` 直显（18 项断言） |
| [auto-repair-stall.test.mjs](../antigravity-acp/test/auto-repair-stall.test.mjs) | 306 | 首响应卡死看门狗、全量运行报错分类、403/连续卡死切节点、独享内核重建、推理流实时反馈、单次无感重试、长工具防误判端到端回归（12 项断言） |
| [real-host.mjs](../antigravity-acp/test/real-host.mjs)（实机） | 120 | 真实 `agy` 双并发会话 + MCP 工具往返验收（`npm run test:real`） |
| [real-soak.mjs](../antigravity-acp/test/real-soak.mjs)（实机） | 845 | 长时并发、看护周期、worker/front 强杀与空闲恢复压测（`npm run test:real:soak`） |

## 4. 架构与数据流

### 4.1 对话链路

```text
DSH Agent Loop
  → adapter.prepareCall()/stream()
  → Runtime.stream()：预算、模型配置、会话锁、流式事件转换
  → Link JSON-RPC（stdio；本机直连或 SSH 隧道）
  → 官方 agy acp front（--process-per-session）
  → 每会话 worker
  → Google 只看到官方 agy
```

- 每条路线有一个 `Runtime`，持有共享的 `agy acp` 前台与一个 `ModelCatalog`。
- 每个 DSH `会话ID:用途` 对应一个 `Conversation`；用途包括 `main`、`session-title`、`compaction` 等，避免互相阻塞。
- 优先复用内存会话；空闲或宿主重启后尝试 `session/resume`；工具集或系统提示哈希失效、历史分叉、远端会话丢失时重建并重放。

### 4.2 工具桥

```text
agy worker
  → MCP HTTP/SSE  http://127.0.0.1:<port>/mcp/<tenant>（SSH 时为反向隧道）
  → 插件按 tenant/bearer 找到 Conversation
  → conversation.onTool() 把调用交给 DSH 执行
  → 结果经 SSE 返回 worker
```

- 工具调用热更新依赖 MCP `notifications/tools/list_changed`，新增工具无需重建会话。
- 插件只放行 policy 白名单的原生工具；浏览器控制、文件、Shell、run_code 等由 DSH 本机工具执行。
- 原生白名单工具（如生图、搜索、全模态读文件）会向思考区输出轻量中文进度，不污染正文。

### 4.3 额度链路

- **本机路线**：`quota.js` 优先复用已隔离（`--gemini-dir` + `--include-default-customizations=false`）的 `runtime.link` 在带内执行 `/usage` 斜杠命令（~250ms、零用户 MCP 启动、零 Windows 闪黑框，并共享登录态缓存）；仅在 ACP 不可用时回退至 `agy --no-server -p "/usage" --output-format json`。
- **SSH 路线**：仍可使用已配置的 `quotaUrl` / `quotaCredential` HTTP 桥。
- 设置页与输入框徽章读取同一缓存；超过 1 分钟在后台刷新，点击徽章/设置刷新可强制拉取。
- 强刷额度时在同一次轻量 ACP 探测会话中同步完成 `/usage` 与 `probeModelsOnSession`，避免重复拉起双探测会话。

## 5. 动态模型与思考强度发现

实现位于 [models-catalog.js](../antigravity-acp/models-catalog.js)，由 [deployment.js](../antigravity-acp/deployment.js) 与 [index.js](../antigravity-acp/index.js) 接入。

### 5.1 数据来源与优先级

1. **主要来源：实时 ACP 协议探测**
   - 通过已启动的 `agy acp` Link 新建一个轻量探测会话：`session/new`，`mcpServers: []`；
   - 从 `configOptions`（`model`、`thought_level`、`mode`）与 `models.availableModels` 读取上游模型及展示名；
   - 对每个模型发送 `session/set_config_option { configId: 'model', value }` 读取返回的 `thought_level` 候选、标签与默认值；
   - 立即 `session/close` 探测 worker，不占用实际对话槽位。
2. **本地 CLI 兜底**：若较旧 `agy` 的 ACP 不返回模型列表，则执行 `agy models` 并以 TSV 输出动态归并基础模型/档位。
3. **被动同步**：每次真实会话 `session/new`、`session/resume`、`session/set_config_option` 和 `config_option_update` 都会 `ingestAcpSession` / `ingestConfigOptions`，无需额外探测即可反映上游变化。
4. **磁盘缓存**：`~/.dsh/cache/antigravity-acp/models-cache.json` 保存上次成功快照、来源、时间、agent 版本与 modes；冷启动先读缓存，发现变化后通过 `llm/models-updated` 通知 DSH 刷新选择器。

### 5.2 何时会真正探测

| 场景 | 是否新建探测会话 |
| --- | --- |
| 插件/DSH 进程刚启动并预热 | 是，一次；单飞执行 |
| 同一进程内后续每轮聊天、新开多个 DSH 对话 | 否，复用 Runtime 的内存 Catalog |
| 正常已知模型调用 `configure()` | 否，只按需配置当前 ACP 会话 |
| `listModels()` 发现缓存超过 TTL（默认 5 分钟） | 后台刷新，不阻塞当前回复 |
| 首条消息在冷启动探测完成前到达 | 不重复探测，`configure()` 等待同一个 in-flight Promise |
| 请求了目录里不存在的模型、手动刷新、Doctor 修复/刷新模型 | 是，强制刷新一次 |
| 真实会话的被动 `config_option_update` | 否，直接吸收返回的配置 |

### 5.3 冷启动竞态修复（v5.9.0）

早期动态发现实现中，`configure()` 没有等待后台模型发现。空缓存冷启动且立刻对话时，会拿到未知占位模型并提前向 `agy` 下发配置；若代理同时出现 `loadCodeAssist` EOF，症状就是 `Unknown model ID: gemini-4-neon`。

修复：`configure()` 在模型未知时先 `await refreshModels()`（单飞），再重新读取 Catalog。实测空缓存、零等待启动可正常发现 8 个模型并完成回复。

### 5.4 配置与 UI

- 默认 **不硬编码默认模型**；`route.modelId` / `modelName` 可为空，DSH 从动态目录选择。
- `antigravity-acp.local.json` 的 `models` 仅在动态发现完成前作为离线种子；设置 `staticModels: true` 或 `DSH_AGY_DYNAMIC_MODELS=0` 时才完全使用静态配置。
- 设置页「模型」区显示来源（实时拉取 ACP/CLI/Bridge、本地缓存、配置兜底、静态锁定）、模型数量、每个模型的思考档位与默认档位，提供「刷新模型」按钮。
- 调试接口：`POST /api/agy-doctor/models/refresh`；`antigravity_doctor({ action: "refresh_models" })`。

## 6. 系统提示词投递与上下文预算（重要）

### 6.1 DSH 的两种系统提示来源

- **主对话**：DSH Agent Loop 将系统提示词放在 `messages` 开头的一个或多个 `role: 'system'` 消息中，`options.system` 通常为空。本机归档的实际长度为约 114 KB（关闭 cua-driver 后的当前提示）到 204 KB（含 cua-driver MCP 大量 schema 时）。
- **一次性辅助调用**：标题生成等通过 `options.system` 传递短规则。

插件用 `extractSessionSystemPrompt()` 把前导系统消息与后续历史分开，`systemTextOf()` 用双换行连接多段 system block。

### 6.2 为什么不能把大提示词塞进 `_meta`

`_meta.antigravity.systemPrompt.append` 是官方未公开字段。2026-12-20 的排查实测：

| 投递方式 | 结果 |
| --- | --- |
| `_meta` 约 53 字节 | 可返回 `OK` |
| `_meta` 16 KB | 首次 EOF，随后连续 HTTP 429；90 秒超时 |
| `_meta` 114–210 KB | 多次 EOF / 429，无法稳定完成 |
| 16 KB / 114 KB 提示词改为普通带内消息 | 真实 `agy 1.6.1` 返回 `OK` |
| 204 KB 提示词经 v5.9.0 裁剪为 120 KB 带内消息 | 返回 `OK`（直接原样带内发送 204 KB 曾返回无关旧文本，不可靠） |

关键结论：**429 `RESOURCE_EXHAUSTED` 不一定代表订阅余额耗尽**。当时 Gemini 周额度仍约 62%、5 小时额度约 56%，官方 CLI 小请求正常；大块系统提示词注入会被上游/代理以 EOF/429 拒绝。此外代理偶发 EOF 时小请求也可能先失败重试，不能把它误判为模型配置全部失效。

### 6.3 v5.9.0 的安全策略

1. **主系统提示词永不进 `_meta`**：仅短的一次性 `options.system` 保留原 `_meta` 路径；主 DSH 系统提示改由普通带内文本块 `[system]` 投递。
2. **系统提示词拟合**（`fitInbandSystemPrompt`）：
   - 总重放预算 `REPLAY_BUDGET_BYTES` 默认 **160,000 字节**；
   - 主系统提示词上限默认 **120,000 字节**（由预算扣除至少留存的历史空间得到）；
   - 不超过上限（如当前 114 KB 提示词）原样发送；
   - 超过上限（如旧会话 204 KB）时保留前 80% + 后 20%，中间插入明确标记 `[DSH system instructions trimmed ... middle section omitted ...]`；因此 **Timeline 规划规则、memory_context 等开头内容与收尾指令保留**，仅省略庞大 SDK 文档的中段。
3. **系统与历史共享总预算**：历史回放只用剩余额度（至少保留约 16 KB），由 `renderTranscript(..., { maxBytes })` 的 `tailByBytes` 裁剪旧历史；不会出现系统 120 KB 之外再叠满 160 KB 历史。
4. **稳态不重复**：同一 ACP 会话进入增量轮时不再重发开头系统提示；中途新增/替换工具说明的 `role:'system'` 增量会通过 `freshSystemBlocks` 正常转发。
5. **旧会话升级**：保存的 `systemHash` 仅反映 `options.system`。上一版错误实现写入的“大系统提示哈希”与新版本不匹配，会触发 `session/new` 重握手，避免继续恢复被超大 `_meta` 污染的 ACP 会话。
6. **冷回放保留规则**：外部模型插话、工具集失效、系统哈希变化等导致重建时，仍走上述带内预算路径；真实与 mock 回归均覆盖 210 KB 系统 + >180 KB 历史场景。

### 6.4 压缩被 429 文本污染的事故复盘

2026-12-20 19:26 的手动 `compact` 请求发给了当时异常的 Gemini 会话。worker 多次 EOF/429 后，将 `⚠ RESOURCE_EXHAUSTED (code 429)...` 作为**普通助手文本**结束；DSH 压缩器只在 `finish.kind === error/aborted/max-tokens` 时拒绝摘要，因此误将警告当成摘要提交，覆盖了 292 条历史、约 256,870 tokens。

- 根因链：超大 `_meta` 系统提示 → 上游 EOF/429 → `agy` 软错误文本 → DSH 按正常文本接收为摘要。
- 避免方式：出现持续 429 时不要手动压缩；修复后重启/重载并使用新会话。已提交的损坏活动上下文不会自动恢复，原始事件仍保存在会话日志中。

## 7. 配置速查

完整历史字段见 [configuration.md](configuration.md) 和示例 [antigravity-acp.local.example.json](../antigravity-acp.local.example.json)。本机配置在 `~/.dsh/antigravity-acp.local.json`，不要提交个人主机、密钥、令牌。

### 7.1 v5.9.0 新增/相关的模型与提示词选项

| 配置/环境变量 | 默认 | 作用 |
| --- | --- | --- |
| 路线 `models: [{ id, name?, efforts?, effortLabels?, defaultEffort? }]` | 空 | 显式配置的离线种子；动态发现成功后由上游目录覆盖 |
| 路线 `modelId` / `modelName` | 空 | 希望预选/静态锁定的模型；不再默认写死 Hydrogen |
| 路线 `staticModels: true` | `false` | 只用配置模型，不探测、不缓存动态目录 |
| `DSH_AGY_DYNAMIC_MODELS=0` | 开启 | 全局关闭动态发现，退回静态配置 |
| `DSH_AGY_MODELS_TTL_MS` | `300000`（5 分钟） | 目录 TTL；只在查询模型时检查并后台刷新 |
| `DSH_AGY_MODELS_TIMEOUT_MS` | `15000` | 单次实时探测超时 |
| `DSH_AGY_MODELS_CACHE_FILE` | `~/.dsh/cache/antigravity-acp/models-cache.json` | 模型缓存路径（测试可覆盖） |
| `DSH_AGY_REPLAY_BYTES` | `160000` | 重放/主提示词带内总量预算基准；系统上限跟随并封顶 120 KB |
| `DSH_AGY_META_SYSTEM_PROMPT=0` | 开启 | 关闭未公开 `_meta`；只影响短的一次性 `options.system`，主对话始终带内 |

### 7.2 其他常用选项

- 本机/远端模式：`routes[].mode`（`local` / `ssh`）、`sshHost`、`sshKey`、`home`、`agent`、`remotePort`。
- 本机 `agy` 覆盖：`DSH_AGY_BINARY`、`DSH_AGY_LOCAL_HOME`、`DSH_AGY_PROXY`。
- 自动代理与 Doctor：`antigravity-acp.local.json` 的 `doctor.clash.nodePriority` / `disabledNodes` / `group` / `controllerUrl`。
- 容量与重试：`DSH_AGY_MAX_SESSIONS`、`DSH_AGY_MAX_SESSIONS_HARD`、`DSH_AGY_IDLE_MS`、`DSH_AGY_REPLAY_BYTES`、`DSH_AGY_RESUME`、`DSH_AGY_WARMUP` 等详见配置文档。

## 8. 缓存与状态文件

| 路径 | 内容 | 何时重建/失效 |
| --- | --- | --- |
| `~/.dsh/cache/antigravity-acp/models-cache.json` | 上游模型、efforts/labels/default、modes、source、fetchedAt、agentVersion | 启动先读；超过 TTL 后台刷新；可安全删除，下次探测重建 |
| `~/.dsh/cache/antigravity-acp/sessions.json` | DSH `会话:用途` → ACP sessionId、toolKey、baseline 摘要、agentVersion、systemHash、snapshotHashes | 工具集/提示哈希/agent 版本变化或历史分叉时丢弃并新建 ACP 会话 |
| `~/.dsh/cache/antigravity-acp/diag.jsonl` | `session.new/resume/repair`、`models.updated`、`turn.failed` 等结构化诊断 | 追加日志，可截断 |
| `~/.dsh/cache/antigravity-acp/agy-home/antigravity-cli/log/acp-worker-*.log` | 官方 worker 内部日志：模型切换、EOF、429 重试、会话创建 | 排障首要证据 |
| `~/.dsh/sessions/.../session.v4.jsonl.zstd` | DSH 会话事件（多帧 zstd）：模型选择、工具调用、压缩摘要与 shadowedSeqs | DSH 持久化；请勿手动改活动会话 |

注意区分：

- **模型目录缓存** 只影响可选模型/档位与冷启动速度，不会缓存回答内容，也不会每轮重新探测。
- **sessions.json** 是 ACP 会话恢复映射；“旧会话仍报 429”属于它记录了旧 ACP 会话/旧提示哈希，不再是模型目录冷启动竞态。
- **压缩上下文** 是 DSH 会话日志中的 `compaction/summary` 事件，和以上两者不是同一层缓存。

## 9. 排障手册

1. **看额度先于下结论**：运行 `agy -p "/usage" --output-format json`（带代理环境）确认 5h / 周剩余；429 文本不等于余额一定为零。
2. **看模型选择是否真实**：worker 日志应出现 `Switching model ... to: Gemini Neon (High)` 等；若报 `Unknown model ID`，检查是否关闭动态发现却未配置有效模型，或先删除损坏的 `models-cache.json` 并重试刷新。
3. **看请求大小与系统提示路径**：若 429/EOF 只在大提示词出现、小提示词正常，确认运行的是 v5.9.0+ 且已重新加载 DSH Host；主系统提示不应再出现在 worker 的 `_meta` 入参中。
4. **区分代理瞬断与模型错误**：worker 的 `Post ... streamGenerateContent: EOF` 可能是代理链路瞬断，插件会重试并可能自动修复；持续 EOF 后转 HTTP 429 才伴随上面的大提示词问题。可比较官方 `agy -p "只回复 OK"` 是否成功。
5. **压缩变成报错文本**：不要在持续失败时手动压缩；查看 `compaction/summary` 的 `rawOutput` 与 `shadowedSeqs`。损坏摘要不会自动回滚，重启后建议新会话。
6. **空模型列表**：确认 `models-cache.json` 是有效 JSON；删掉后重启触发实时探测；设置页点「刷新模型」，或调用 `antigravity_doctor({ action: "refresh_models" })`。

## 10. 测试与验证

```bash
cd antigravity-acp
npm test                # 离线 mock：19 组，无网络、无额度消耗
npm run test:real       # 真实 agy：双会话 + MCP 工具往返
npm run test:real:soak  # 长时/并发/回收恢复/异常注入（耗时）
```

v5.9.0 的自动化重点：

- `test/dynamic-models.test.mjs`（10 项）：CLI/ACP 解析、最长前缀分组、未知未来档位、缓存落盘、事件通知、`configure()`、热增删、静态锁定。
- `test/system-prompt.test.mjs`（9 项）：提取、120 KB 拟合、带内而非 `_meta`、稳态增量、冷回放历史裁剪、空闲恢复不重发、旧坏哈希重握手、一次性 `options.system`。
- 全量 `npm test`：**19 组全部通过**。
- 实机 `agy 1.6.1` 验证（2026-12-20）：当前 114 KB 带内提示返回 `OK`；204 KB 旧提示裁剪到 120 KB 返回 `OK`；空模型缓存冷启动返回 `OK`。

## 11. 历史修改记录

> **更新日志已独立维护**：所有详细版本记录与后续开发变更统一写入仓库根目录的 [CHANGELOG.md](../CHANGELOG.md)（含 `[Unreleased]` 区块与维护约定）。本节仅保留阶段演进主线速览：

| 时间 / 版本 | 主要修改 |
| --- | --- |
| 2026-11-08 | 初始版本：DSH 通过 SSH 上的官方 `agy acp` 调模型，MCP 反向隧道让工具回本机执行；建立 MIT 与公开仓库。 |
| 2026-11-08 ～ 11-09 | 多路线共享一个插件、隧道健康门禁、重连一致性。 |
| 2026-11-15 ～ 11-17 | 稳定化：未知工具重握手、修复远端端口占用/隧道泄漏/worker 泄漏、内存与主机看护（后续移除部署脚本）；文件附件绝对路径；宿主丢失会话自愈。 |
| 2026-11-30 ～ 12-02 | 附件可读路径；跟随 `agy 1.5.21`：Gemini 4 Hydrogen、1M 上下文、实时 usage；清理孤儿隧道、处理旧二进制自更新。 |
| 2026-12-18 v5.6.0 | 零配置本机原生直启、自动代理发现、本机 CLI 实时额度、L1–L4 医生与 Clash 优先级故障转移、多模型/思考档位。 |
| 2026-12-18 v5.6.1 ～ v5.6.2 | 自动撤离被禁用节点；按官方 `agy 1.6.0` 校准思考档位并移除失效模型。 |
| 2026-12-18 v5.7.0 ～ v5.7.1 | 工具注入优化（取消 800 字硬截断、修复 Schema 清洗、去除系统提示重复、单一白名单源并同步 `dsh-bridge.md`、收紧权限匹配）；附件按类型走原生多模态/DSH 工具。 |
| 2026-12-18 v5.8.0 ～ v5.8.1 | 原生工具进度可见、快照去重、MCP `tools/list_changed` 热更新；输入框额度角标可点击强刷。 |
| 2026-12-20 v5.9.0 | **动态模型/思考强度**：移除硬编码目录，ACP 实时探测 + CLI 兜底 + 缓存 + 被动同步 + 模型刷新 UI/接口/Doctor；修复冷启动缓存竞态。**提示词投递**：主系统提示词改回带内并引入 160 KB 总量/120 KB 系统上限与首尾保留；拦截旧坏会话；补充事故复盘与回归。 |

### 版本号说明

- `5.9.0` 之前最后提交为 `2965f95`（v5.8.1）；v5.9.0 将此前工作区中的动态模型改造与本轮提示词安全修复合并发布。
- 开发期间曾尝试将完整主系统提示词提升到 `_meta.antigravity.systemPrompt.append`，实机证明大尺寸不可用，因此最终发布实现采用带内预算方案；该失败尝试未作为可用功能保留。
