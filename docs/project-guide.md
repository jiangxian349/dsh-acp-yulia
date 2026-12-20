# dsh-antigravity-acp 项目文档

> 版本：**5.9.0**（2026-12-20）
>
> 适用：DeepSeek Harness（DSH）桌面版 / Host 插件；官方 Antigravity CLI（本文实机验证基于 `agy 1.6.1`）。
> 本文是当前版本的权威说明，覆盖架构、模型发现、提示词投递、配置、排障、测试与版本演进。早期 SSH 阶段的设计稿见 [architecture.md](architecture.md)、[configuration.md](configuration.md)、[decisions.md](decisions.md)，与本文冲突处以本文和 [CHANGELOG.md](../CHANGELOG.md) 为准。

## 1. 项目是什么

`dsh-antigravity-acp` 把官方 Antigravity CLI 的 ACP 服务接入 DeepSeek Harness，让 DSH 的会话、系统提示词、工具调用与额度 UI 可以使用 Antigravity 提供的 Gemini / Claude 模型。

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
| 可观测性 | `diag.jsonl`、`models-cache.json`、`sessions.json`、`antigravity_doctor` 工具、设置页模型来源与档位展示 |

## 3. 目录与模块职责

```text
dsh-antigravity-acp/
├─ package.json                   仓库入口包，npm test 转发到子包
├─ antigravity-acp/               实际插件包（DSH link: 指向此目录）
│  ├─ index.js                    适配器主体：Runtime、Link、会话、提示词、流式转换、工具桥、Doctor 接入
│  ├─ models-catalog.js           动态模型/思考档位解析、探测、磁盘缓存、ModelCatalog 状态机
│  ├─ deployment.js               本机配置读取、路线归一化、模型静态种子/动态开关、工具配置
│  ├─ doctor/                     L1–L4 诊断、代理发现、Clash 节点切换、登录检查、环境探测
│  ├─ quota.js                    本地 CLI 或 HTTP 桥额度采集、缓存、HTTP API、gemini_quota 工具
│  ├─ tools-policy.js             工具白名单、描述/Schema 清洗、原生工具进度、快照去重
│  ├─ client.js                   浏览器端设置页、模型来源/档位展示、刷新按钮、输入框额度徽章
│  ├─ test/                       mock ACP、19 组离线自动化测试与真实主机脚本
│  └─ README.md                   包内开发说明（历史细节较多）
├─ docs/project-guide.md          本文：v5.9.0 项目文档
├─ docs/architecture.md 等        早期 SSH 阶段设计记录
└─ CHANGELOG.md                   按版本累计的完整修改记录
```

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

- **本机路线**：`quota.js` 直接执行官方 CLI `agy -p "/usage" --output-format json`，解析 Gemini / Claude·GPT 分组与 5h / 周窗口；不再必须部署 HTTP 桥。
- **SSH 路线**：仍可使用已配置的 `quotaUrl` / `quotaCredential` HTTP 桥。
- 设置页与输入框徽章读取同一缓存；超过 1 分钟在后台刷新，点击徽章/设置刷新可强制拉取。
- 强刷额度时会并发触发对应 Runtime 的 `refreshModels({ force: true })`，让额度分组与最新模型列表同步。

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

完整条目、测试数量与细节见 [CHANGELOG.md](../CHANGELOG.md)。以下为按时间整理的主线：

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
