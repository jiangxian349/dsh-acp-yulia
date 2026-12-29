# Changelog

> 本文件是 `dsh-acp-yulia`（基于上游 `angusggsimid/dsh-antigravity-acp` MIT 衍生维护）的**独立更新日志**。架构说明与精确代码索引见 [docs/project-guide.md](docs/project-guide.md)。
>
> **接手开发维护约定**：
> 1. 日常开发改动先追加到下方 `## [Unreleased]`，按 `新增 / 优化 / 修复 / 文档 / 维护` 分类并注明涉及文件与验证结果。
> 2. 发版时将 `[Unreleased]` 切换为 `## x.y.z — YYYY-MM-DD`，同步更新根 [package.json](package.json) 与 [antigravity-acp/package.json](antigravity-acp/package.json) 的 `version`，并在需要时更新 [docs/project-guide.md](docs/project-guide.md) 的代码索引。

## 6.2.0 — 2026-12-29

- **新增** 在「Antigravity 订阅 → 模型列表」按模型勾选、全选或清空。选择保存在本地，按提供商和模型 ID 区分。菜单通过 DSH 的 `llm/models-updated` 事件刷新。涉及 `antigravity-acp/client.js`、`antigravity-acp/model-visibility.js`、`antigravity-acp/index.js` 和 `antigravity-acp/doctor/index.js`。
- **兼容** 优先使用 DSH 0.4 的 `remote:session` 服务，保留旧版入口。
- **验证** 使用 DSH 0.4.0-rc.1 宿主库与模拟上游验证主菜单、辅助模型、热重载及工具回传。离线面板测试覆盖连续点击、保存失败、响应丢失和窄屏布局。

## 版本总览

| 版本 | 日期 | Git 标记 / 提交 | 核心摘要 |
| --- | --- | --- | --- |
| `6.2.0` | 2026-12-29 | `v6.2.0` | 按线路勾选模型，联动 DSH 主菜单和辅助模型列表，适配 0.4 系列 |
| `6.1.0` | 2026-12-26 | `v6.1.0` | 一键导出本机诊断日志，按线路记录 ACP、工具回传和重试状态 |
| `6.0.0` | 2026-12-26 | `v6.0.0` | Rust 原生内核、JS 兼容模式、历史复用、取消隔离、工具重试与传输保护 |
| `5.11.0` | 2026-12-25 | `v5.11.0` | 订阅面板适配窄屏和大型节点列表，修复会话、额度、代理并发和卸载清理问题 |
| `5.10.2` | 2026-12-21 | `v5.10.2` (`714bc61`) | 内置 Gemini 系列模型默认 512K 上下文窗口上限（`DEFAULT_GEMINI_CONTEXT_WINDOW = 512_000`），换机零配置即可让 DSH 抢先接管压缩，同时保持 Claude 等非 Gemini 模型采用上游窗口并保留显式配置覆盖能力；27 组离线测试全通过 |
| `5.10.1` | 2026-12-21 | `v5.10.1` (`f9a9d52`) | 修复工具步间压缩后 ACP 会话未重建导致的连环重复压缩，以及压缩/辅助调用空回复被当正文写入 `<compacted-summary>` 污染摘要的问题；强化 1-for-1 摘要替换哈希检测、压缩纯文本重试与临时会话回收；27 组离线测试全通过 |
| `5.10.0` | 2026-12-21 | `v5.10.0` (`d0d8ea9`) | 插件更名为 `dsh-acp-yulia` 并补充上游 MIT 声明；全面加固 Windows 换机便携性（`.cmd` 无 `EINVAL`、协议校验代理探测、自建管道隔离、Doctor L3 `agyBinary`、本地真实 `workspace`、自定义 Clash 路径反查与 BOM 清洗、认证代理探测）；含独立代理与消息无响应自动修复；27 组离线测试全通过 |
| `5.9.0` | 2026-12-20 | `e4a54b6` | 动态模型与思考强度发现；主系统提示词带内 160KB/120KB 安全预算与冷启动竞态修复 |
| `5.8.1` | 2026-12-18 | `v5.8.1` (`2965f95`) | 输入框额度角标单击强刷与单飞状态反馈 |
| `5.8.0` | 2026-12-18 | `v5.8.0` (`43dcf07`) | 原生工具进度可见、`<system-reminder>` 上下文快照去重、MCP `tools/list_changed` 热更新 |
| `5.7.1` | 2026-12-18 | `v5.7.1` (`faecd5e`) | 附件按文件类型分流至反重力全模态 `read_file` / DSH 工具 |
| `5.7.0` | 2026-12-18 | `v5.7.0` (`013daf4`) | 工具注入优化：取消 800 字截断、Schema 清洗、去重复提示、`tools-policy.js` 单一真源 |
| `5.6.2` | 2026-12-18 | `v5.6.2` (`f8921ca`) | 按官方 `agy 1.6.0` CLI 校准各模型思考档位并移除失效模型 |
| `5.6.1` | 2026-12-18 | `v5.6.1` (`55ac07b`) | Clash 处于 `disabledNodes` 时修复自动撤离至健康节点 |
| `5.6.0` | 2026-12-18 | `v5.6.0` (`6d1d12c`) | 零配置本机原生直启、自动代理发现、本机 CLI 实时额度、L1–L4 医生与 Clash 故障转移 |
| `5.5.14–5.5.18` | 2026-11-17 ～ 12-05 | `7ea843d` 等 | `agy` 自更新旧二进制自愈、孤儿隧道回收、1M 上下文/实时 usage、附件绝对路径、丢会话自愈 |
| `5.1.0–5.5.13` | 2026-11-08 ～ 11-15 | `f41a425` 等 | 初始 SSH ACP 桥、多路线共享、隧道健康门禁、额度整合、公开包名 `dsh-antigravity-acp` |

---

## 6.1.0 — 2026-12-26

- 在「Antigravity 订阅 → 诊断与修复」新增「导出详细日志」。桌面端保存到下载文件夹，网页端通过浏览器下载 JSON。
- 分别记录各条 ACP 线路的进程、会话、首段输出、工具交接和重试状态。每条桥接线路保留最近 256 条事件，超出部分显示省略数量。
- 登录或额度读取卡住时仍能导出。日志接口不可用时，文件会标明原因，并保留最近 32 条界面请求的状态与耗时。
- 只记录排错所需的字段，排除聊天正文、工具参数与结果、账号、密钥和节点地址。文件保留在本机，分享前请先检查。
- 新增离线导出、脱敏与异常回归测试。打包工具兼容 npm 返回的数组和按包名索引的对象。

## 6.0.0 — 2026-12-26

- 新增 Rust Node-API 内核和可独立运行的 JS 兼容模式，支持 Windows 内容寻址文件、校验和热重载。可在连接详情中核对实际内核。
- 优化历史比对、流式 RPC 解析和大型代理节点配置的处理。复用历史快照，校验跨进程会话，处理计量并隔离已取消消息。
- 修复工具等待中途断线、重复结果、取消排队时误清活动状态、进程退出时丢失尾部和未注册会话的权限判断。限制长队列和重试缓存占用。
- 开发与双引擎测试见 [RUST.md](RUST.md)。离线回归包含真实宿主接口、模拟 CLI、工具重试、流式分帧和节点输入。

## 5.11.0 — 2026-12-25

### 设置页与启动性能

- 订阅页统一诊断、额度和折叠区布局。长节点列表只渲染视口周边条目，搜索结果仍支持键盘操作。切换账号、刷新超时和卸载时清理旧请求与订阅。
- 合并并发读取，避免过期额度和线路状态覆盖手动刷新。关闭网关时停止未完成的连接和探测。
- 本地动态端口的 MCP 桥推迟到首次需要时监听。固定端口和 SSH 仍预先准备。离线测得注册阶段缩短，注册后首条模拟请求的成本上升。
- 本版离线回归通过 301 项脚本断言、44 项 Node 测试和 15 项生命周期检查。复测方法见 [性能测试说明](tools/perf/README.md)。


### 修复（核心运行时、会话与稳定性）
- **ACP 前端重启、流解码与配置持久化加固（`index.js`、`deployment.js`、`test/core-ux-fixes.test.mjs`）**：
  - 串行化 `#restartFront` 与并发重启护栏，避免共享前端重启产生孤儿 waiter 或进程死锁；修复 `Link` 分块解码多字节 UTF-8 乱码，补充 `stdin` 错误监听。
  - 一次性辅助会话（`session-title` / `timeline-report` / `compaction` / `open-skydive` 等）走独立临时回收策略，避免污染 `sessions.json`、挤占并发配额或在失败时触发重启误杀主会话；同时为 `sessions.json` 引入哈希摘要与原子写盘，避免大体积同步阻塞与明文摘录落盘。
  - 修复冷回放 `renderTranscript` 提取文件附件被 `<system-reminder>` 挤出窗口的问题；保留 `compaction` 头尾关键内容并过滤纯空白空响应。
  - 优化 `dsh_await_result` 的 `openCalls` 校验、超长工具二次中继与 Abort 全链路响应；原生 `tool_call_update` 按 `toolCallId` 缓存元信息修复进度卡死与完成态误判。
  - 修复工具续接与高思考步误触发 45s 短看门狗及内外双重重试风暴；按模型隔离 `contextWindow` 避免跨模型切换污染；`ensureSession` 用 `configOptions` 初始化模型与档位，消除冗余 `set_config_option` RPC 并对首包短软错误做缓冲防重复气泡。
  - `deployment.js` 在本地 JSON 损坏时备份 `.corrupt.bak` 拒绝静默覆盖，并归一代理 `mode` 大小写与旧版 `proxyUrl` 迁移。
- **动态模型目录与工具策略修复（`models-catalog.js`、`tools-policy.js`、`test/core-ux-fixes.test.mjs`）**：
  - 修复非活跃模型档位标签覆盖导致的 `Extra` / `Extra High` 乒乓抖动、CLI `-xhigh` 变体归并、`_sawVariant` / `schemaVersion` 处理及 `ingestConfigOptions` 误塞回已下线模型问题，并为 `probeModelsOnSession` 增加总超时预算。
  - 修正工具规则中 `ImagePaths` 参数名、加固 `sanitizeSchema` 对 `null` / 联合类型处理、补充 SSH 模式下原生 `read_file` 路径警告，并让 `dedupeDeltaContextMessages` 改为无副作用计算，仅在成功提交后更新快照缓存。

### 优化与修复（设置面板 UI、订阅额度与报错提示）
- **报错分类与指引细化（`errors.js`、`test/ux-experience.test.mjs`）**：
  - 新增 `FORBIDDEN_DSH_CODES` 保护防止二次包装被 DSH UI 覆盖；精准区分 HTTP 407 / SOCKS5 代理认证失败、代理协议写反与 Google OAuth 登录失效。
  - 细分账号封禁/ToS 与地区 403、磁盘配额与订阅配额、安全/版权复述空回复、会话丢失与非模型 404；提取上游重置时间提示，区分「修复后待重发」与「重试后仍失败」文案，并标注 PowerShell `$env:` 登录命令环境。
- **订阅额度采集与缓存一致化（`quota.js`、`test/quota-acp.test.mjs`、`test/ux-experience.test.mjs`）**：
  - 增强多行带噪声 JSON、相对时长与 `####` 标题解析，区间钳位 `[0, 1]` 并使用无碰撞 Unicode 分组/窗口 slug；修复 Claude/GPT-only 不会误落入 Gemini 槽位，精简 `0 分`/`0 小时` 重置文案。
  - 对认证/缺失/407/超时等确定性 ACP 失败快速失败避免叠加 CLI 双超时；引入缓存 `epoch` 隔离阻断旧慢请求覆写新缓存，SWR 返回真实 `fetchedAt` 与 `stale: true`，`gemini_quota` 工具复用新鲜缓存。
- **设置页与输入框徽章体验升级（`client.js`、`icon.svg`、`locale/{zh,en}.json`、`test/ux-experience.test.mjs`）**：
  - 迁移语义主题色并修复深色模式下 `<select><option>` 黑字黑底与 560px 窄屏适配；通过 `ctx.effect` 随卸载清理注入 `<style>`。
  - 独立代理补回「自动检测」共 5 种模式；自定义代理支持前端协议校验、待保存徽章、回车提交与协议写反「一键改用」自动改写重测；节点列表支持 >10 节点搜索滚动、延迟排序、选中禁用节点自动恢复及 `isolatedFallback` 降级提醒；串行化 `persistConfig` 并保留自定义 `stallTimeoutSec`。
  - 顶部诊断卡片支持新额度成功后将旧 `auth_required` 降级为可复核提示，并补充复制失败提示；徽章支持 SWR 后台同步、分钟级倒计时刷新与瞬时失败保留上次有效额度；更新 `icon.svg`（36×36 去双边框）与中英文元数据描述。

### 修复（独立代理网关与自动诊断自愈）
- **本地代理网关与独享 Mihomo 侧车加固（`proxy/gateway.js`、`proxy/mihomo-sidecar.js`、`proxy/manager.js`、`test/net-proxy-doctor-fixes.test.mjs`）**：
  - 补全 CONNECT 建连期 `clientSocket` 错误捕获与早断取消上游建连；为空闲隧道引入回收与 KeepAlive、拆分 loopback 与外部隧道计数并防止预关闭泄漏；`start()` 合并并发调用。
  - 修复 `probeProxyProtocol` 将黑洞超时误判连通与分包首字节误判问题；支持纯 `socks-port` Clash 识别为 `socks5`、`https://` 代理走 TLS 建连。
  - 独享 Mihomo 补充 `spawn` 异步错误监听与启动中止能力、`discoverClashSourceYaml` 优先选择含节点的 Clash Verge 配置文件、`sidecar.pid.json` 记录 `ownerPid` 防止多实例误杀，并加固 YAML 清洗、禁用节点跳过与端口冲突重试。
  - `ProxyManager` 串行化 `applyConfig` 并支持运行态热生效独享节点/配置/内核路径变更；`resolveUpstream` 增加单飞合并与 sidecar 失败冷却。
- **L1–L4 诊断自愈与安全脱敏（`doctor/index.js`、`doctor/clash.js`、`doctor/auth.js`、`doctor/env.js`、`test/net-proxy-doctor-fixes.test.mjs`）**：
  - 状态接口、`antigravity_doctor` 工具输出与日志全链路脱敏 `customUrl` / `proxyUrl` 凭证及 `clash.secret`，并在设置页保存及同主机一键协议改写时安全保留原凭证（跨主机绝不复用）。
  - 为 `diagnose()` 引入全局单飞锁与独立 Abort 隔离；L4 重启校验 `streamingConversations > 1` 避免并发误杀其他会话；`custom`/`direct` 模式跳过主 Clash 读取与清连接；`failoverClashNode` 过滤信息节点、校验 Selector 并在失败时回滚；`testClashNodes` 限制并发度。
  - 修正 `auth.js` 将超时/Winsock/407/502/x509 误判掉登录的问题；修正 `env.js` Windows 大小写代理变量清理、`socks5h` 默认端口、macOS SOCKS 与 PowerShell `ALL_PROXY`；修正 `clash.js` YAML 缩进 `secret`/大文件截断、401 鉴权透传与 `oldNode` 连接精准清理。

### 测试与验证
- 新增 3 组离线回归套件：`test/core-ux-fixes.test.mjs`（4 组核心运行时场景）、`test/ux-experience.test.mjs`（22 项前端/额度/报错回归）、`test/net-proxy-doctor-fixes.test.mjs`（19 项代理网关/侧车/诊断回归），并接入 `antigravity-acp/package.json` 的 `npm test`。
- 全量 `node --check`、30 组离线测试（24 组独立套件 + 6 组 `node --test` 共 44 用例）及根包/子包 `npm pack --dry-run` 全部通过。

## 5.10.2 — 2026-12-21

### 修复与优化
- **内置 Gemini 系列默认 512K 上下文上限（`index.js`、`test/context-window.test.mjs`、`test/usage-and-compaction.test.mjs`）**：
  - 新增 `DEFAULT_GEMINI_CONTEXT_WINDOW = 512_000` 与 `isGeminiModel()`，并在 `resolveContextWindow()` 中将 Gemini 系列模型（`gemini-*`）在零配置情况下默认锁定为 `512,000` 上限（若上游报告更小窗口仍向下收敛），消除新机器未手动配置 `DSH_AGY_CONTEXT_WINDOW=512000` 环境变量时 Gemini 退回 1M 窗口、被底层 `agy` 在 ~512K 偷偷内部压缩的换机漏洞。
  - 非 Gemini 模型（如 `claude-opus-5-5`、`claude-sonnet-5-5`）不受影响，仍默认 1M 并采纳上游 `usage_update.size`。
  - 保留显式配置优先权：用户在 `antigravity-acp.local.json` 的 `contextWindow` / `contextWindows` 或 `DSH_AGY_CONTEXT_WINDOW` 中显式指定数值时，仍可按需调低或主动调高（如显式启用 1M）。
  - 更新 `test/context-window.test.mjs`（5/5 通过）并扩充 `test/usage-and-compaction.test.mjs`（30/30 通过），全量 27 组离线测试全部通过。

## 5.10.1 — 2026-12-21

### 修复与加固
- **根治工具步间压缩连环重复触发与空回复污染上下文摘要（`index.js`、`errors.js`、`doctor/index.js`、`test/usage-and-compaction.test.mjs`、`test/mock-agy-acp.mjs`）**：
  - **工具续航阶段检测 DSH 历史压缩并重建轻量化 ACP 会话**：新增 `isCompactionCheckpointMessage()` 与 `hasHistoryCompaction()`，并在 `snapshotOf()` 中为 `<compacted-summary>` 摘要记录独立 `checkpoint` 标识（解决 206 字符固定前言导致 1-for-1 摘要替换在前缀前 160 字截断下无法区分的盲区）。当 DSH 在 `agent/pre-step` 完成历史压缩后，即使当前步处于工具结果续航，插件也会关闭旧的高占用 ACP 会话并重置占用/快照缓存，使用压缩后的短历史重建新 ACP 会话（`renderTranscript()` 同步保留 `[tool-call]` 摘要并使用工具续接尾注），彻底消除“压完占用没降 → 连环二次压缩”的雪崩。
  - **辅助调用（含 `purpose: "compaction"`）空回复 fail-closed 拦截**：对 `purpose !== "main"` 的调用遇到持续空响应时，不再输出 `【本轮未收到模型输出】` 普通正文，而是抛出 `EMPTY_RESPONSE` 错误中断压缩，让 DSH 安全放弃失败压缩并完整保留既有上下文与旧摘要；`classifyRepairableError()` 跳过对该错误的自动修复，避免触发 L4 共享 ACP 进程重启。
  - **压缩请求专项优化**：`purpose: "compaction"` 跳过 `<harness_tools>` 清单注入并清空 MCP 工具表；空回复单次重试改发纯文本摘要提示词而非误报“调用被禁用内置工具”；首响应看门狗自动放宽至至少 90s（或用户设置 2 倍，封顶 `IDLE_TIMEOUT_MS`）以减少长摘要深度思考误杀；压缩结束后立即关闭并清理临时 `:compaction` ACP 会话。
  - **回归验证**：`test/usage-and-compaction.test.mjs` 扩充至 25 项用例，全量 27 组离线测试 100% 通过。

## 5.10.0 — 2026-12-21

### 优化与新增
- **插件更名为 `dsh-acp-yulia` 并补充上游声明（`package.json`、`antigravity-acp/package.json`、`cordis.patch.yml`、`client.js`、`tools-policy.js`、`LICENSE`、`README*.md`、`docs/`）**：
  - 正式更名为 `dsh-acp-yulia` 并指向独立维护仓库 `github:jiangxian349/dsh-acp-yulia`，补充 `"engines": { "node": ">=20.12.0" }`；在 `LICENSE`、中英文 `README` 与文档中如实保留上游 [`angusggsimid/dsh-antigravity-acp`](https://github.com/angusggsimid/dsh-antigravity-acp)（MIT）版权与衍生说明；配置文件、缓存目录与 `dsh-bridge.md` 托管标记均向后兼容。
- **Windows 换机可移植性全面加固（`doctor/env.js`、`doctor/auth.js`、`doctor/clash.js`、`doctor/index.js`、`proxy/mihomo-sidecar.js`、`proxy/manager.js`、`deployment.js`、`index.js`、`quota.js`、`models-catalog.js`、`test/windows-portability.test.mjs`）**：
  - **修复 Windows `.cmd`/`.bat` 执行 `spawn EINVAL`**：新增 `buildExecSpec()`，对 `.exe` 仍零 shell 直启，对 `.cmd`/`.bat` 包装脚本改由 `cmd.exe /d /s /c` + `windowsVerbatimArguments` 安全调用，覆盖 ACP 启动、登录检查、CLI 额度与 CLI 模型发现，并扩展常见 Windows `agy` 候选安装路径。
  - **协议校验兜底代理探测**：移除 `COMMON_PROXY_PORTS` 中易误伤本地 Web 服务的 `8080`，新增 `detectLoopbackProxyProtocol()` 实测 SOCKS5 握手与 HTTP `CONNECT` 响应，杜绝劫持本地开发服务器并正确识别纯 SOCKS5 端口（如 v2rayN `10808` 返回 `socks5://`）。
  - **修复 Doctor L3 自定义 `agyBinary` 失效与命名管道冲突**：`doctor/auth.js` 与 `doctor/index.js` L3 透传 `route.agyBinary` / `DSH_AGY_BINARY`；`deployment.js` 存在 `routes` 数组时首路线亦兜底读取 `DSH_AGY_BINARY` / `DSH_AGY_LOCAL_HOME`；`doctor/clash.js` 扫描 Windows 命名管道时通过 `filterMainClashPipeNames()` 排除插件自建的 `dsh-agy-mihomo-*` 管道。
  - **本地真实工作区、独享内核自定义安装发现与 BOM 清洗**：`Runtime.workspace()` 在本机模式返回真实绝对目录（不再向 `session/new` 传入字面量 `$HOME/.dsh-antigravity/workspace`）；`mihomo-sidecar.js` 新增 UTF-8 BOM 剥离、统一各 Clash 客户端 YAML 候选列表、并在标准目录未命中时自动从运行中 Mihomo/Clash 进程反查非默认盘符/便携版安装路径；`ProxyManager.syncIsolatedNodes()` 透传 `mihomoBinary` / `clashConfigPath` 并保留用户显式清空的 `disabledNodes: []`。
  - **认证代理与直连文案修复、系统路径加固与脱敏**：`auto` 模式下带账密 HTTP 代理走 `probeGoogleViaProxyUrl`；纯直连无代理电脑在 L1 准确展示「直连模式（未检测到本地代理）」；`killProcessTree` 优先定位 `%SystemRoot%\System32\taskkill.exe`；清理测试与日志中的个人姓名与本机节点名示例。
- **消息长时间无响应或报错时自动运行一次诊断修复（`index.js`、`doctor/index.js`、`deployment.js`、`errors.js`、`client.js`、`test/auto-repair-stall.test.mjs`）**：
  - **首响应卡死看门狗 & 收敛 RPC 超时**：不再默认盲等 10 分钟（`IDLE_TIMEOUT_MS` 600s→180s）或 3 分钟配置卡死（`session/set_config_option` 180s→25s）；发出消息后默认 **45 秒**（`doctor.stallTimeoutSec` / `DSH_AGY_STALL_TIMEOUT_MS`，设置页下拉实时生效且无需重启）未收到任何模型输出时自动中断盲等并触发一次诊断修复；本地 MCP 工具运行期间仍受 `WORK_IDLE_TIMEOUT_MS` 保护，且 `deliverResults()` 会重置静音计时避免长工具误报。
  - **全面覆盖运行期报错与分层修复**：`classifyRepairableError` 新增覆盖 403/地区受限（主动切换优先节点）、`DEADLINE_EXCEEDED`/408/504、500/`INTERNAL`/`UNAVAILABLE`/`-32603`、`ENOTFOUND`/管道断开以及兜底未知通道错误（仍跳过用户中止、配额/429、上下文超限、安全拦截、未知模型、参数错误、丢会话与旧二进制）；L1 修复支持自动重建异常退出的独享 Mihomo 侧车，L2/L3 保持先校验登录态再对同一节点连续卡死或高延迟（≥3s）执行切节点，L4 重启前主动清理本地中转隧道与 Clash 卡死旧连接。
  - **实时对话反馈 & 单次无感重试修复**：触发自动诊断时会在推理流即时显示 `⏳ 超过 XX 秒未收到模型响应 / 🔧 请求出现异常，正在自动运行一次诊断与修复…` 与修复结果；修复前无真实输出时自动回滚失败 baseline、重建干净会话并以不冲突的 block index 无感重试一次，且修复了 `#restartFront()` 未清理 `conversation.failed` 导致重试误抛旧错的缺陷；重试仍失败或生成中途异常时，错误卡片完整保留已执行的诊断修复摘要且绝不重复触发。
- **插件独立代理（免开系统代理 + 独享 Clash 节点 + 零重启热切换）（`proxy/gateway.js`、`proxy/mihomo-sidecar.js`、`proxy/manager.js`、`deployment.js`、`doctor/`、`index.js`、`quota.js`、`client.js`）**：
  - 新增零依赖本地动态代理中转网关 `proxy/gateway.js`（借鉴 `apify/proxy-chain` Apache-2.0 与 `oyyd/http-proxy-to-socks` MIT）：`agy.exe`、额度与模型刷新全生命周期固定指向 `127.0.0.1` 随机端口网关（附随机本地鉴权防蹭用、回环强制直连保护 MCP 桥、半关闭隧道超时回收），切换代理模式或节点时无需重启对话；支持将 HTTP CONNECT 透明桥接至 HTTP/HTTPS/SOCKS5（远程域名解析 `ATYP=0x03`）或直连。
  - 新增极简隔离 Mihomo 内核编排 `proxy/mihomo-sidecar.js`（借鉴 `Rain-kl/PoolX` MIT 思路，不复制任何 GPL 代码）：复用本机已安装的 `verge-mihomo` 与 Clash 节点配置，剥离冲突端口/TUN/GeoIP/规则并以 `mode: global` + 独立命名管道启动（实测 17ms 校验通过），只读拷贝 `proxy-providers` 防锁冲突、懒启动与命令行校验防孤儿回收；**不依赖系统代理、不改动主 Clash 全局分组，甚至退出主 Clash 仍可独立对话与故障转移**。
  - 新增代理协议错配探测 `probeProxyProtocol`（借鉴 `yuaotian/antigravity-proxy` BSD-2-Clause），自定义代理填错 `http://` 与 `socks5://` 时给出明确中文指引；无系统代理下登录过期自动拼装带插件代理的 `agy login` 命令。
  - 修复 `doctor/env.js` 两项历史缺陷：显式 `DSH_AGY_PROXY` / `proxyUrl` 现在正确优先于运行中 Clash 端口；`readSystemProxy()` 改用 Windows `%SystemRoot%\System32\reg.exe` 全路径避免无 `PATH` 时误判；`direct` 模式显式清空继承的代理环境变量。
  - 设置页「代理与节点优先级」折叠摘要直显插件出口与系统代理开关状态，展开顶部新增 4 档热切换（`独享节点（推荐）` / `借用后台 Clash` / `自定义代理` / `直连`）、自定义代理连通测速与「同步 Clash 节点」按钮；新增 `/api/agy-doctor/proxy`、`/api/agy-doctor/proxy/test`、`/api/agy-doctor/proxy/sync` 接口与 `antigravity_doctor` 工具扩展。
- **精简设置页布局（`client.js`）**：保持「诊断与修复」在最顶部并收紧为单行状态卡片（4 层诊断详情默认折叠，点击「立即诊断 / 诊断并修复」时自动展开，登录失效 `auth_required` 红色指引直显不折叠）；将「订阅额度」紧随其下直接上移至首屏；新增统一 `CollapsibleSection` 折叠面板，将「排查日志」、「代理与节点优先级」、「模型列表」与「连接与安全详情」默认全部收起，点击才下拉展示；同时拆分 `doctorNotice` / `clashNotice` 并在单路线额度读取失败时提供原位「重试读取」按钮。
- **额度展示全面去英文，统一为「五小时额度」与「周额度」（`errors.js`、`quota.js`、`client.js`）**：对话输入框右侧角标改为 `五小时额度 XX% · 周额度 XX%`，悬停提示改为 `五小时额度：剩余 XX%，...后重置` / `周额度：剩余 XX%，...后重置`，设置页卡片标题与 `gemini_quota` 工具输出同步改为「五小时额度 / 周额度」与中文分组名（`Gemini 模型` / `Claude 与 GPT 模型`），按 5 小时优先稳定排序，避免单窗口重复渲染，并兼容清洗 `localStorage` 旧英文缓存；`gemini_quota` 重置时间补齐本地化中文倒计时。
- **对话窗口全部报错改为带原因和修复方法的详细中文（`errors.js`、`index.js`、`quota.js`、`doctor/clash.js`、`doctor/index.js`、`client.js`）**：
  - 新增零依赖集中式错误翻译模块 `errors.js`（并同步登记至根与子包 `package.json` 的 `files` 清单），覆盖 20+ 类异常（登录失效、403 地区受限、上下文超限、429 限流/容量/配额、模型不可用、安全拦截、底层会话失效、并发上限、工具同步冲突、响应超时、SSH 隧道、`agy` 缺失或自更新旧文件、ACP 进程退出、代理/TLS/EOF、端口/权限、5xx、400、手动中止及兜底），每条均给出中文标题、详细原因（自动融合 Doctor 诊断结论）与可执行修复步骤。
  - **规避 DSH 宿主 UI 静默覆盖漏洞**：DSH `dsh-client-ui-chat` 会将 `code: AUTH` 强行替换为「API 密钥无效」、将 `code: QUOTA` 替换为「当前请求的额度已用尽」而吞掉详细提示；现改用 DSH 规范错误码 `INVALID_CREDENTIAL` 与 `RATE_LIMIT`（上下文超限归入 `CONTEXT_WINDOW_EXCEEDED` 以便触发自动压缩），并通过 `[class*="turnErrorMessage"] { white-space: pre-line }` 保证多行中文报错清晰换行。
  - 补齐 `Runtime.stream()` 前置准备阶段（`this.ready`、`conversationFor` 并发上限、`lock`）的异常捕获格式化；扩展 `detectSoftErrorText()` 拦截 `❌` 横幅与无图标的裸容量/鉴权报错；中文化 `doctor/clash.js` 套接字错误与 `formatEmptyTurnMessage()` 空轮提示。
- **新增回归测试（`test/errors-and-settings-ui.test.mjs`）**：覆盖 26 项中文报错分类与 DSH 错误码安全性校验、旧缓存额度中文化、设置页顺序与 4 个默认折叠区下拉交互、软错误扩展检测及 `auth_required` 直显（18 项断言），离线回归测试扩展至 22 组全部通过。

### 修复
- **多步工具循环逐 step 精确 `usage` 差分上报（`index.js`）**：实测 `agy 1.6.1` 在一个 `session/prompt` 内多步调用工具时，每步推送 `usage_update { used, size, _meta.antigravity.turnUsage }`（`turnUsage` 与最终 `result.usage` 均为本轮累计总账单），此前直接透传给 DSH 会导致 16 步累计的 ~1.8M 被 `dsh-token-meter` 当成单步上下文占用，界面爆红 `100% ~1.8M / 1M` 并误触发 `compaction/prune` 顺带打穿 ACP 会话缓存。现新增 `normalizeRawUsage()` / `toDshUsageChunk()` 与 `Conversation.takeStepUsage()`，按相邻 `turnUsage` 差分在每一步 `tools` 与 `done` 上报真实单步用量（同时满足 DSH `turn-usage.js` 严格恒等式：`totalTokens === input + cacheRead + cacheWrite + output` 且 `reasoningTokens <= outputTokens`）；针对无 `turnUsage` 的旧版 `agy` 增加 `usage_update.used` 比例限幅兜底。
- **尊重显式上下文窗口上限并修复模型窗口串写（`deployment.js`、`index.js`）**：新增 `resolveContextWindow()` 与路线配置 `contextWindow` / `contextWindows` 解析；显式配置的 `DSH_AGY_CONTEXT_WINDOW`（如 `512000` 对齐反重力内部 512K Checkpointer 上限）或路线配置上限不再被 `agy` 的 `usage_update.size`（1,048,576）向上覆写（仅当上游真窗口更小时向下收敛）；同时 `onUpdate()` 不再在 `configure()` 确认模型前将初始 `usage_update.size` 误写入默认模型。
- **拦截 `agy` 429/5xx 软错误横幅，阻止污染 DSH 压缩摘要（`index.js`）**：新增 `detectSoftErrorText()`，当 `agy` 以 `stopReason: end_turn` 仅输出短上游错误横幅（如 `⚠ RESOURCE_EXHAUSTED (code 429): ...`）时主动抛出错误，使流以 `finish.kind = 'error'` 结束，确保 `dsh-compaction-basic` 拒绝提交而不再污染 `compaction/summary`；正常提及 429 的多段正文不受影响。
- **彻底消除 Windows 点击「刷新额度」闪黑框并大幅提速（`quota.js`、`index.js`、`models-catalog.js`）**：定位此前 `agy -p "/usage"` 不支持 `--include-default-customizations=false` 且触发 `agy` 上游缺陷，每次刷新都会拉起用户全局全部已禁用 MCP 服务（16+ 子进程，含 `cmd.exe`、`windows-mcp.exe`、`vmware-mcp.exe` 及周期性 `--bg-updater`），并在每次点击重复拉起 `agy login --status`。现改为优先复用已隔离的 `runtime.link` 在带内执行 ACP `/usage`（新增 `Runtime.queryLocalUsage()`、`parseAcpUsageMarkdown()`、`parseAcpResetTime()`），并在同一次探测会话共享 `probeModelsOnSession()` 刷新模型；新增 30 分钟登录态缓存（`invalidateQuotaCache()` 时清除）；旧版 CLI 兜底追加 `--no-server`；全仓 `index.js` 所有 `ssh` 子进程补齐 `windowsHide: true`。

### 测试
- 新增 `test/usage-and-compaction.test.mjs`（16 项断言）与 `test/quota-acp.test.mjs`（9 项断言，含全仓 `windowsHide: true` 静态审计）并扩展 `test/mock-agy-acp.mjs`；隔离 `test/context-window.test.mjs` 对宿主机 `DSH_AGY_CONTEXT_WINDOW` 环境变量的依赖；全量 `npm test` 升级为 **21 组离线测试全部通过**，并在本机实测 `agy 1.6.1` 与运行中 DSH 会话端到端验证通过。

### 文档
- **建立完整代码索引（`docs/project-guide.md`）**：扩充第 3 节为「目录结构与代码索引」，补齐仓库布局与双 `package.json` 约定、13 类高频改造任务导航表、10 个核心源码文件的类/方法/导出精确行号索引、14 项 DSH 集成点（HTTP API / 工具 / UI 槽位 / Cordis 事件）、49 个 `DSH_AGY_*` 环境变量索引及全部 22 个测试文件索引。
- **独立规范化更新日志（`CHANGELOG.md`）**：补齐接手开发维护约定、`[Unreleased]` 区块、版本总览速查表，并依据 Git 历史为历史版本补全发布日期。

## 5.9.0 — 2026-12-20

- **动态模型与思考强度发现（`models-catalog.js`、`deployment.js`、`index.js`）**：
  - 移除源码内写死的模型列表与 `DEFAULT_EFFORTS` / `THREE_LEVEL_EFFORTS` 矩阵；`route.models` / `modelId` 仅在显式配置时作为离线种子或 `staticModels: true` / `DSH_AGY_DYNAMIC_MODELS=0` 的静态锁定。
  - 通过实时 ACP 轻量探测（`session/new` + 每模型 `session/set_config_option`，随后关闭探测会话）读取上游模型、展示名、每模型 `thought_level` 档位/标签/默认值；较旧 `agy` 可用 `agy models` CLI 兜底。
  - 新增磁盘缓存 `~/.dsh/cache/antigravity-acp/models-cache.json`（TTL 默认 5 分钟、后台刷新）、真实会话被动同步及 `llm/models-updated` 通知；`listModels()` / `resolveModel()` 直接返回实时目录。
  - 修复冷启动缓存竞态：`configure()` 遇到未知模型先等待单飞 `refreshModels()` 再配置，避免空缓存首轮发出未就绪 ID 报 `Unknown model ID`。
  - 设置页新增模型来源、数量、各档位与上游默认值展示及「刷新模型」；新增 `POST /api/agy-doctor/models/refresh` 与 `antigravity_doctor({ action: 'refresh_models' })`；额度强刷会并发同步模型目录，额度分组按当前模型族动态匹配。
  - 新增 `test/dynamic-models.test.mjs`（10 项断言），`package.json` 打包列表加入 `models-catalog.js`。
- **系统提示词安全投递与预算（`index.js`、`test/system-prompt.test.mjs`、`test/mock-agy-acp.mjs`）**：
  - 实机确认 `agy 1.6.1` 只在很小的 `_meta.antigravity.systemPrompt.append` 下稳定；16KB～210KB 的注入会出现 EOF / HTTP 429，即使订阅额度仍充足。主对话前导 `role: 'system'` 改回普通带内 `[system]` 文本，只有短的一次性 `options.system` 保留 `_meta` 路径。
  - 新增 `fitInbandSystemPrompt()`：主提示词上限 120 KB、系统与历史合计按 `REPLAY_BUDGET_BYTES`（默认 160 KB）预算；超长时保留前 80% / 后 20% 并插入省略标记，Timeline、memory_context 等开头规则与收尾指令不被尾部截断。历史回放改用剩余预算；稳态增量仍转发中途系统更新。
  - `systemHash` 记录规范化；旧版错误大 `_meta` 会话恢复时自动重握手，不再复用。
  - 新增 / 重写 `test/system-prompt.test.mjs`（9 项断言）；mock ACP 支持 `MOCK_PROMPT_CAPTURE` 抓取完整带内提示用于预算断言。
- **验证**：全量 `npm test` 19 组自动化测试通过；真实 `agy 1.6.1` 实测 114 KB DSH 系统提示带内返回 `OK`、204 KB 旧提示裁剪至 120 KB 返回 `OK`、空模型缓存冷启动返回 `OK`。详细架构、事故复盘、配置与历史见 [docs/project-guide.md](docs/project-guide.md)。

## 5.8.1 — 2026-12-18

- **输入框额度角标单击直接刷新（`client.js`）**：
  - 将聊天输入框右侧的额度角标（如 `5h 34% · 周 4%`）升级为可单击按钮，单击即可直接调用 `/api/agy-subscription/status`（`force: true`）实时拉取最新额度，无需再切去「设置 → Antigravity 订阅」页面刷新。
  - 细节打磨：附带轻量刷新小图标（刷新中旋转、成功后短暂绿色 `✓` 确认、失败时琥珀色提示并保留上次有效额度供单击重试不消失）；单飞防连点去重；`onMouseDown` 阻止抢焦点不影响输入框打字；悬停提示补齐上次更新时间和「单击刷新额度」指引；与设置页共享手动刷新状态。
  - 新增 `test/client-badge.test.mjs`（12 项断言），全量 17 组自动化测试全部通过。

## 5.8.0 — 2026-12-18

- **反重力原生工具实时进度可见 + 修复 `agy 1.6.0` `tool_call` 字段识别（`tools-policy.js` + `index.js`）**：
  - 修复 `Conversation.onUpdate()` 在 `agy 1.6.0` 下未能识别 `update.name`（`mcp_dsh_*` 与白名单原生工具）导致误记入 `builtinCalls` 的 bug。
  - 调用白名单原生工具（`generate_image` 生图、`search_web` Google 搜索、`read_file` 读取 PDF/视频/音频/冷门图）时，实时向 DSH 思考区（`reasoning` 流）推送轻量中文进度状态（开始与完成/失败按 `toolCallId` 去重，绝不污染正文回复与空轮诊断），告别漫长静默转圈；支持通过 `tools.showNativeProgress: false` 或 `DSH_AGY_NATIVE_PROGRESS=0` 关闭。
- **重复 `<system-reminder>` 与上下文快照智能去重（`tools-policy.js` + `index.js`）**：
  - **同轮去重**：自动折叠同一轮里重复注入的 `<system-reminder>` 与快照块。
  - **跨轮去重**：对具备覆盖语义的上下文快照（`session-context`、`skill-catalog`、`runtime-context`）按内容哈希追踪，内容未变化时不再跨轮重复发送（例如省去每轮重复发送 7KB 技能目录）；任一字符变化立即重新下发，且跨 `session/resume` 持久记忆；支持 `tools.dedupeContext: false` 或 `DSH_AGY_DEDUPE_CONTEXT=0` 关闭。
  - **冷回放压缩**：会话重建回放（`renderTranscript`）时自动折叠历史中已被覆盖的旧快照，仅保留最新一份，释放更多历史上下文窗口。
- **MCP 工具列表真·热更新（`index.js`）**：
  - 经 `agy 1.6.0` 实测验证，桥接 MCP Server 升级声明 `capabilities.tools.listChanged: true` 并下发 `mcp-session-id`；会话中途新增 DSH 工具或变更参数 Schema 时，除当轮通过 `<harness_tool_update>` 立即提供参数签名供 `dsh_call_tool` 调用外，在最近一次 `tools/call` SSE 响应内联推送 `notifications/tools/list_changed`，触发 `agy 1.6.0` 实时重拉 `tools/list`，零重建、零丢缓存将新工具升级为一等原生声明工具。
- **打包与测试完善**：补齐 `package.json` `files` 中的 `tools-policy.js` 与 `npm test` 完整 16 组测试脚本；新增 `test/native-progress-and-hot-reload.test.mjs`（16 项断言），全量 16 组自动化测试与实机 `agy 1.6.0` 端到端验证全部通过。

## 5.7.1 — 2026-12-18

- **附件按文件类型精准分流全模态工具（`tools-policy.js` + `index.js`）**：修复 `[file name -> path]` 附件提示词与系统全模态策略冲突的问题——PDF / 视频 / 音频 / BMP·HEIC·HEIF·TIFF 附件在放行 `read_file` 时直接引导走反重力原生全模态 `read_file`；常见图片引导走 DSH `read_image`；Office 文档引导走 DSH `office` 技能；其余代码/文本引导走 DSH `read` / `run_code`。

## 5.7.0 — 2026-12-18

- **工具注入核心优化（`tools-policy.js` + `index.js` + `doctor/env.js` + `deployment.js`）**：
  - **移除 800 字符硬截断 & 修复复杂 Schema 失真**：MCP `tools/list` 描述上限由 800 提升至 8000 字符（可通过 `DSH_AGY_TOOL_DESC_MAX` 或本地配置 `tools.descriptionMaxChars` 调整），完整保留 DSH PTC `run_code` 全量使用规范；升级 `sanitizeSchema()`，正确处理 `const`、可空 `anyOf`/`oneOf` 及字面量联合类型，不再误转为 `{ type: "object" }`。
  - **消除 System Prompt 重复注入与每轮前缀粘连（直接节省 Token 额度）**：修复首轮 `options.system` 在 `_meta.antigravity.systemPrompt.append` 与首条用户消息中双倍发送的 bug；启用 `--agent dsh-bridge` 时不再把 `SYSTEM_PREAMBLE` 重复拼接在 `dsh-bridge.md` 后方；每轮工具清单精简为独立 `<harness_tools>` XML 块并带 `\n\n` 分隔（不再与用户正文粘连），且仅在会话建立/恢复/变更时发送，稳态后续轮次零额外前缀开销。
  - **单一配置真源 & 自动同步 `dsh-bridge.md`**：抽取 `tools-policy.js` 统一管理本地与远端 SSH 模式的白名单与提示词模板（支持 `antigravity-acp.local.json` `tools.allowedBuiltins` 或 `DSH_AGY_ALLOWED_BUILTINS` 统一配置）；`ensureLocalBridgeAgent()` 自动创建空的 `config/mcp_config.json` 隔离外部 MCP，并在插件升级或白名单变更时自动同步托管版/旧版 `dsh-bridge.md`（保留用户手写自定义文件）。
  - **收紧运行时权限门禁**：`session/request_permission` 与 `session/update` 改为精确工具名匹配（`isAllowedBuiltinTool`），移除不安全的 `.includes()` 子串放行。
  - **增强中途工具变更与 Schema 指纹**：`<harness_tool_update>` 附带新增工具的参数签名与简短描述；`toolFingerprint()` 纳入描述与参数 Schema 哈希，确保跨重启感知参数更新。
  - 新增 `test/tool-injection.test.mjs`（20 项断言），全量 15 组自动化测试与实机 `agy 1.6.0` 端到端验证全部通过。

## 5.6.2 — 2026-12-18

- **按官方 `agy 1.6.0` CLI 校准每个模型的思考档位（`deployment.js` + `index.js`）**：
  - `gemini-4-neon`、`gemini-4-hydrogen` 保留 4 档（`low` / `medium` / `high` / `xhigh`）。
  - `gemini-4-carbon`、`claude-opus-5-5`、`claude-sonnet-5-5` 校准为真实 3 档（`low` / `medium` / `high`），不再虚标 `agy` 会拒绝的 `xhigh`。
  - 移除 `agy 1.6.0` 已下线且会报 `Unknown model ID` 的 `gemini-4-argon`。
  - `configure()` 对外部传入的 `max`/`xhigh` 保持平滑降级到最高可用档位；新增单元测试验证完整档位矩阵。

## 5.6.1 — 2026-12-18

- **屏蔽节点自动撤离（`doctor/index.js`）**：当 Clash 当前停留在用户 `disabledNodes` 屏蔽列表中的节点（例如 `DIRECT` 或已被屏蔽的间歇性不稳定 Hy2 节点）时，只读检查给出明确告警，执行「诊断并修复」或触发出错自愈时直接按优先级列表切回健康节点，不再因单次短探测偶发通过而继续停留在屏蔽节点上。

## 5.6.0 — 2026-12-18

- **零配置原生本地直启**：未配置 `sshHost` 时默认走本地模式，直接 `spawn(agy.exe, ...)` 启动官方 `agy acp`，彻底摆脱 Windows 下对 `sh.exe` / Git Bash PATH 与硬编码 `DSH_AGY_ACP_COMMAND` 的依赖；原生 Unicode 路径定位 `agy`，完整兼容含中文字符的用户目录（如 `C:\Users\测试用户`），并自动在隔离目录生成 `dsh-bridge.md`（同时放行白名单原生工具 `generate_image` / `search_web` / `read_file`）。
- **免硬编码代理自动发现（`doctor/env.js`）**：按 Clash 实时 `mixed-port` → 插件配置 → 进程环境变量 → 系统代理（Windows WinInet 注册表 / macOS `scutil`）→ Clash TUN 直连 → 常见代理端口探测自动匹配；若旧 `DSH_AGY_ACP_COMMAND` 写死了过时端口会自动动态重写并给出告警。
- **本地免额度桥实时额度（`quota.js` + `client.js`）**：本地模式未配置 `quotaUrl`/`quotaCredential` 时，直接通过自动匹配的代理调用 `agy -p "/usage" --output-format json` 与 `agy login --status`，完整解析并展示 **Gemini Models** 与 **Claude and GPT models** 全部配额组的 5h / 周进度和重置时间；设置页支持主动强刷，输入框角标按当前所选模型自动切换显示对应额度组；`gemini_quota` 工具同步支持本地直读。
- **按需 4 层自动诊断与 Clash 节点优先级故障转移（`doctor/` + 设置页 UI）**：对话出错时按 L1（本地代理/MCP 桥）→ L2（Google 双端点连通性）→ L3（`agy` 登录态，仅提示不弹窗）→ L4（ACP 进程）自动排查；支持 Clash Verge / Mihomo Party / Nyanpasu / FlClash 命名管道、Unix Socket 及本地 YAML `external-controller`/`secret` 自动发现，支持自定义节点拖拽排序、单节点屏蔽与自动顺序切换（含单飞防抖与故障节点隔离）；内置 `antigravity_doctor` 工具。
- **多模型默认目录与稳定性加固**：默认暴露完整 6 模型目录（Gemini 4 Neon / Carbon / Hydrogen / Argon、Claude Opus 5.5 / Sonnet 5.5）并支持 `low|medium|high|xhigh` 思考档位；动态读取 `antigravity-acp.local.json`；补齐 `AcpLink` spawn error 处理、本地模式隧道短路、精准原地剥离工具返回内嵌 base64 而保留周围有效文本；完整 14 组自动化测试全部通过。

## 5.5.18 — 2026-12-02

- agy 自更新后的自愈：前端进程若还在跑被改名的旧二进制，创建会话或切换 model/effort（都会重启 worker）会报
  `starting worker: fork/exec …/agy.<ts>.old: no such file or directory`。插件识别这类错误后重启 ACP 前端
  （MCP 桥不动，会话 id 作废），DSH 的重试落到新二进制上，用户侧一般看不到失败。
- 新增 `test/front-stale.test.mjs`：模拟「切到 xhigh 触发 worker 重启 → 旧二进制报错 → 换前端 → 重试成功」。

## 5.5.17 — 2026-12-02

- 启动时回收上一条 DSH 进程遗留的隧道 ssh（`-N -R`，同 key 同 host）：被强杀的应用会把隧道子进程留成孤儿，它继续占着远端端口，新进程的每条转发都被拒绝，重试 20 次后整条线路进入 hold-off。
- 端口被占导致的换端口不再计入 spawn 预算：陈旧转发是环境问题，三次换端口不该把预算烧光（实测重启后 2 秒内即恢复）。

## 5.5.16 — 2026-12-02

- 跟随 agy 1.5.21：默认模型改为 `gemini-4-hydrogen`（"Gemini 4 Hydrogen"），`thought_level` 支持 `xhigh`，上下文窗口默认 1,048,576。
- 采纳 ACP 的 `usage_update {used, size}`：把 agent 报告的窗口大小作为该路线的真实容量（`resolveModel` 返回它），不再写死 256k。
- agy 1.5.8 起在 prompt 结果里回传 token usage（input/output/reasoning），旧的 `usageChunk` 映射自动生效——这轮实测拿到 1,440 输入 / 33 输出。
- 会话恢复加固：`-32002` 与 "trajectory not found" 都视为会话丢失；store 记录 agent 版本，升级后不尝试 resume 旧版本会话（1.5.20 拒绝其它程序创建的会话）。

## 5.5.15 — 2026-11-30

- 文件附件改为把存储路径交给模型（`[file 名称 -> 绝对路径]`），并修掉 replay 路径丢弃 file 块的问题；此前模型只能看到裸文件名，读不到内容。

## 5.5.14 — 2026-11-17

- 会话被宿主丢掉时自愈：prompt 返回 "Session not found" 后清掉死会话并重建，而不是把 5 次重试全部打在同一具尸体上。
- 关闭时冲刷会话 store；停止过程中启动的隧道子进程直接丢弃。
- 远端 OAuth token 只在隔离目录里没有可用副本时才播种，避免覆盖 agy 已轮换的 token。

## 5.5.13 — 2026-11-15

- 包名从 `@local/dsh-antigravity-acp` 改为 `dsh-antigravity-acp`，并去掉 `private`。还没有发布到 npm。本机 desktop profile 的依赖名已跟着改。

## 5.5.12 — 2026-11-15

- README 加了两张 Grok Imagine 配图。商店用的位图图标在 `docs/images/icon-180.png`。

## 5.5.11 — 2026-11-15

- 路线可以写 `modelId`。默认仍是 `gemini-3.8-flash`；Antigravity CLI 接受的其他模型 id 用同一条隧道。之前这个 id 写死，只有显示名能改。
- README 改成这个说法，并加了两张路径图。

## 5.5.10 — 2026-11-15

- 本机额度隧道的看护加了安装脚本和 LaunchAgent 模板（`scripts/install-local-watch.sh`、`scripts/launchd/`），换一台 Mac 不用手写 plist。

## 5.5.9 — 2026-11-15

- 反向隧道换新之前先关掉旧的，并且旧进程退出时不再把「当前隧道」清掉。之前退出回调无条件把 `this.tunnel` 置空，新隧道的引用丢失，旧的 ssh 继续跑，一台机器上会同时留下好几条 `-R`。
- 拉起新的 `agy` 之前先结束上一份。初始化失败也会把刚拉起的进程杀掉，避免失败重试在远端堆前端。
- 看护默认只留 1 个 `agy acp` 前端（最新的那个）；sshd 会话超过 3 分钟且没有 TCP 连接就清掉；`gemini-bridge` 没在跑就拉起来。sshd 打开 `ClientAliveInterval 30`。
- 本机额度隧道加了 `scripts/local-tunnel-watch.sh`：`ssh -L` 进程还在但端口不回答时杀掉它，让 launchd 重连。这就是重启后额度面板 `fetch failed` 的原因，插件重启管不到这条隧道。

## 5.5.8 — 2026-11-15

- 强制重建会话前先给远端发 `session/close`。之前直接丢掉会话 id，旧 ACP 会话连同它的 worker 留在同一台机器上，直到把内存吃光：17:35 到 17:48 从 5 个涨到 9 个、可用内存从 691M 掉到 78M，就是这么来的。

## 5.5.7 — 2026-11-15

- 看护加了 worker 数量上限（`AGY_MAX`，默认 4）：超出时结束最老的几个。泄漏的 ACP 会话父进程仍是正常的 `agy` 前端，靠「父进程已死」抓不到，只能按数量兜底。
- 内存动作的触发点从 150M 提到 400M。实测从 313M 跌到 78M 只用了 90 秒，等 150M 再动手已经赶不上。

## 5.5.6 — 2026-11-15

- 服务器脚本加内核看门狗（softdog）：用户态完全停住时，systemd 喂不上狗，机器 120 秒后自己重启。上一版只在用户态能跑时才有用，而这次事故恰恰是用户态没了。
- 不再建议配置任何报警规则。内存、磁盘、孤儿 worker、sshd 卡死、机器冻死都已自动处理。

## 5.5.5 — 2026-11-15

- 服务器看护从「只记录」改成「自动处理」：每分钟一次，回收父进程已消失的 worker，内存不足时结束最大的 worker，磁盘吃紧时收缩日志，sshd 连续两次拿不到 banner 时重启它，内存临界且 sshd 已无应答时重启机器。全部动作写进 `/var/log/antigravity-guard.log` 的 `action=` 行。
- 不需要人守报警：告警只保留「实例不可达」这一种兜底。

## 5.5.4 — 2026-11-15

- 隧道尝试加了总量预算：每路线每 10 分钟最多 20 次，超出就停手并说明原因，可用 `DSH_AGY_TUNNEL_SPAWNS` 调整。一次事故里同一端口在 15 分钟内被重试了 1336 次，这种风暴会把小内存机器连同 SSH 一起拖死。
- 退出时先等 `session/close` 发出去（最多 1.5 秒）再拆隧道和链路。之前是先拆链路，正常退出也会在远端留下 worker。
- 启动时报告远端 worker 数、可用内存和 swap；没有 swap 会提示去跑服务器脚本。
- 新增 [`scripts/server-guard.sh`](scripts/server-guard.sh) 与 [docs/ops/server.md](docs/ops/server.md)：swap、日志上限、每 5 分钟记录资源并回收无主 worker。

## 5.5.3 — 2026-11-15

- 远端端口不再写死。转发端口被上一次 DSH 留下的会话占着时（特征是端口能连上却永远不应答），自动换一个远端端口重连，并让受影响的会话在下一轮重建，不再报「隧道在但到不了本地工具桥」。最多试 5 个端口，可用 `DSH_AGY_TUNNEL_PORTS` 调整。
- 能区分「端口被占」和「SSH 根本连不上」：后者不换端口。已有隧道时照常放行这一轮并记一条日志，只有隧道本身不在了才报连不上主机。
- 新增可选的 `remotePort`（每路线一条），需要把远端端口固定住时用它；不填就由插件自己选。

## 5.5.2 — 2026-11-15

- 工具调用被退回 `unknown tool` 时，不再把那份失效的工具名单带到后面每一轮：下一轮开始前确认反向隧道可通，然后丢掉旧 ACP 会话、重新握手，并把当前对话重放进去。每个会话最多重建两次，可用 `DSH_AGY_SESSION_REPAIRS` 调整。
- 恢复旧会话时，如果它记录的是一份和当前不同的工具名单，直接新建会话，不再沿用。
- 重建或重连会话时清空旧会话的工具调用去重缓存，避免新会话拿到上一轮的结果。

## 5.5.1 — 2026-11-15

- 仓库根目录的 `package.json` 指向 `antigravity-acp/`，因此 `github:angusggsimid/dsh-antigravity-acp` 可以直接安装。原来的 `link:` 目录不变，包仍然不发布到 npm。

## 5.5.0

- 订阅设置页、输入框额度徽章和 `gemini_quota` 工具并入本插件。额度仍通过原来的 HTTP 桥读取，数据格式和刷新节奏不变。
- 不再单独安装 `@local/dsh-gemini-quota`。

## 5.4.0

- 前台进程被替换时，未完成的调用会失败，而不是一直等。
- 看门狗发现链路已死就结束这一轮，并在工具步骤之间保持布防。
- 会话记下自己属于哪一次前台进程；前台换过之后用 `session/resume` 接回同一个 ACP 会话。
- 默认容量保持在较小的软上限和硬上限。每个 ACP 会话会留下自己的 worker，远端机器较小就不要再调高。
- 空闲回收默认 2 分钟。`agy` 不会自己回收 ACP worker，只有 `session/close` 会让 worker 退出。

## 5.3.0

- 静态系统提示写进远端 agent 文件正文。`_meta` 只附带 DSH 这一轮传来的系统提示。正文这条路在关掉 `_meta` 之后仍然有效。

## 5.2.0

- 隔离目录的 `toolPermission` 使用官方值 `always-proceed`。
- 修正传给远端的路径引号，`--gemini-dir` 会展开成真实家目录，而不是一个名字就叫 `$HOME` 的目录。

## 5.1.0

- 1.5.1 及以后的 agent 不再为了静默排空多等一轮。更早的版本仍保留排空。
- 认证失败按 JSON-RPC `-32000` 识别。
- 工具声明带 `antigravity/alwaysLoad`。
- `session/new` 同时发送 `cwd` 和 `additionalDirectories`。
