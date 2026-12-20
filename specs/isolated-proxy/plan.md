# 需求与技术规划：插件独立代理（`isolated-proxy`）

- **状态**：待用户确认（阶段 0 + 2 门控）
- **关联调研**：[research.md](./research.md)

## 1. 需求澄清与用户故事（Spec）

### 目标
让用户在**不开启系统代理、不开启 TUN** 的情况下，使 `dsh-antigravity-acp` 插件的所有流量（对话、额度、模型列表、登录校验）稳定走独立代理，且不干扰本机其他软件或 Clash 全局分组。

### 用户故事与验收标准

- **[P1] US1 — 不开系统代理也能在 DSH 用 Gemini，且支持 4 档代理模式与无感热切换**
  - **Given** Windows 系统代理已关闭、TUN 已关闭；
  - **When** 用户在设置页选择「借用后台 Clash」或「自定义代理（支持 HTTP / SOCKS5）」或「直连」；
  - **Then** 无需重启 DSH、不打断正在进行的对话，插件下一次请求立刻走新出口；设置页明确显示“系统代理状态”与“插件当前独立出口”。
- **[P1] US2 — 插件独享 Clash 节点（完整版核心，彻底脱离主 Clash 干扰）**
  - **Given** 本机安装过 Clash Verge / Mihomo 客户端并有本地节点配置，且系统代理关闭、主 Clash 切到直连模式甚至退出主 Clash；
  - **When** 用户开启「插件独享节点」并挑选节点（或配置自动容灾顺序）；
  - **Then** 插件按需拉起极简隔离 Mihomo 内核（~17ms 启动，仅绑定 `127.0.0.1`，不写主 Clash 目录），插件对话/测速/自动切换节点全部只作用于插件自己，完全不改主 Clash 全局分组，且 DSH 退出时自动回收进程。
- **[P2] US3 — 无系统代理下的故障自检与 `agy login` 闭环**
  - **Given** 系统代理关闭且发生登录过期或自定义代理协议填错；
  - **When** 触发 Doctor 诊断或报错；
  - **Then** 自动检测并提示 HTTP/SOCKS5 协议错配或出口地区受限；登录过期时一键复制的 `agy login` 命令自动附带插件本地代理前缀（并诚实说明浏览器首次授权页需浏览器本身可访问 Google）；修复 `readSystemProxy()` 调裸 `reg` 失效的 Bug。
- **[P3] US4 — 订阅更新同步与远端 SSH 路由清晰隔离**
  - **Given** 用户更新了 Clash Verge 订阅，或当前使用的是远端 SSH 路由；
  - **When** 点击「同步 Clash 节点」或打开设置页；
  - **Then** 隔离内核自动热重载新节点（支持 `proxy-providers` 隔离拷贝防锁冲突）；SSH 模式下清晰提示本机代理设置仅对本机路由生效。

### 待用户确认项 `[NEEDS CLARIFICATION]`
1. **范围拍板**：一次做完 **完整版（P1 全部：含插件独享隔离内核，关主 Clash 也能用）**，还是先只做 **轻量版（不含隔离内核，仅做本地网关 + 借用后台 Clash + 自定义 HTTP/SOCKS5 + 直连 + 热切换）**？
2. **默认模式**：老用户升级后，保持自动兼容（有后台 Clash 默认借用、显式配置优先），并在设置页一键切「插件独享节点」——是否符合预期？

## 2. 借鉴决策矩阵

| 模块 | 决策 | 借鉴出处（License） | 借鉴的具体点 | 明确不照搬的坑 |
| :--- | :--- | :--- | :--- | :--- |
| 本地代理网关（`proxy/gateway.js`） | **Build（借鉴架构，零依赖自研）** | `apify/proxy-chain` (Apache-2.0)、`oyyd/http-proxy-to-socks` (MIT) | Per-request 动态上游路由、`sourceSocket.unshift(head)`、`halfClosedTunnelTimeoutMillis` 防泄漏、HTTP→SOCKS5 透明桥接、上游账密封装 | 不引外部 npm 依赖，保持插件 `dependencies: {}` |
| 隔离节点内核（`proxy/mihomo-sidecar.js`） | **Compose（编排本机已装 Mihomo）** | `Rain-kl/PoolX` (MIT)、Mihomo `mode: global` + 管道控制器约定 | 复用本机已签名 `verge-mihomo` + 隔离 `-d` 目录 + `mode: global` 动态切节点 + 独立命名管道免端口冲突 | 绝不复制 GPL 代码；绝不改写主 Clash 的 YAML 或共用 `cache.db`；不引入 Web 面板/数据库 |
| 代理诊断与体验（`doctor/` + `client.js`） | **Extend（扩展现有 Doctor）** | `yuaotian/antigravity-proxy` (BSD-2-Clause) | 协议错配探测（HTTP vs SOCKS5）、出口地区受限识别、清晰状态指示 | 绝不用 Windows DLL 注入（`agy.exe` 实测原生认环境变量，免杀软误报且跨平台） |

## 3. 技术方案与架构设计

### 3.1 技术上下文与测试策略
- **运行环境**：Node.js ESM（0 第三方依赖），Windows / macOS / Linux。
- **测试框架**：项目现有 `node --test`（根 `package.json` `npm test` 运行 22 组 `antigravity-acp/test/*.test.mjs`），继续严格沿用，每个新模块 TDD 先红后绿。
- **配置存储**：`~/.dsh/antigravity-acp.local.json` 新增 `proxy` 节点（完全向后兼容旧 `doctor.proxyUrl` / `route.proxyUrl` / `DSH_AGY_PROXY`）。

### 3.2 核心组件设计（坚持简单性，无冗余预留）
1. **`antigravity-acp/proxy/gateway.js`（~200 行）**
   - 监听 `127.0.0.1:0`（随机空闲端口）+ 每次启动随机本地 `Proxy-Authorization` 防蹭用（日志/UI 脱敏）。
   - `agy.exe`、额度、模型、登录校验全生命周期固定指向此网关。
   - 收到 `CONNECT` 时按当前模式动态路由：
     - 回环/内网地址（`127.0.0.1` / `localhost` / `::1`）强制直连，保护本地 MCP 桥；
     - `clash_isolated` → 隔离内核端口；
     - `clash_shared` → 运行中 Clash `mixed-port`；
     - `custom` → HTTP CONNECT 或纯 Node SOCKS5（`ATYP=0x03` 远程域名解析，支持账密）；
     - `direct` → 直接 `net.connect`。
   - 提供 `resetActiveTunnels()`：切模式/切节点时只断开挂在旧出口的活跃 Google 隧道，`agy.exe` 进程零重启。
2. **`antigravity-acp/proxy/mihomo-sidecar.js`（~260 行，完整版）**
   - 自动发现本机 `verge-mihomo` / `mihomo` 可执行文件与源 YAML（支持运行中进程命令行 + 常见安装路径 + 用户手动指定）。
   - 清洗源 YAML：黑名单剥离端口/`listeners`/`external-controller*`/`tun`/`dns`/`rules`/`profile`/`geodata*`；保留 `proxies`、`proxy-groups`、`hosts` 及 YAML 锚点；`proxy-providers` 本地文件只读复制到隔离目录防止 Windows 文件锁冲突。
   - 生成 `runtime.yaml`（`mode: global`、`bind-address: 127.0.0.1`、`tun.enable: false`、`dns.enable: false`、`profile.store-selected: false`），先跑 `-t` 预检再拉起独立管道控制器，失败则优雅降级到 `clash_shared`。
   - 懒启动（仅选独享模式时启动，切走立刻停掉）；写 `sidecar.pid.json`，启动时校验命令行包含隔离目录标记再回收孤儿进程。
3. **现有模块最小联动改造**
   - `doctor/env.js`：修正优先级（`DSH_AGY_PROXY` > 显式配置 > Clash）、`direct` 显式清空代理环境变量、`readSystemProxy()` 改用 `%SystemRoot%\System32\reg.exe` 全路径。
   - `doctor/clash.js` & `doctor/index.js`：支持按模式切换控制器目标（独立管道 vs 主 Clash）、增加代理端口协议探测（HTTP/SOCKS5 错配提示）、无系统代理时给 `agy login` 自动拼代理前缀。
   - `index.js` / `quota.js` / `models-catalog.js`：统一走本地网关，新增 `/api/agy-doctor/proxy` 热切换接口，插件卸载时关闭网关与 sidecar。
   - `client.js` & `errors.js`：在「代理与节点优先级」折叠栏摘要显示当前隔离状态，展开顶部放 4 档模式切换条 + 自定义代理测试按钮。

## 4. 实施分阶段路线
- **Phase 1（网关基座 + Bug 修复）**：`gateway.js` + `env.js` 优先级/`reg.exe` 修复 + TDD 单元测试。
- **Phase 2（隔离内核，完整版）**：`mihomo-sidecar.js` + YAML 清洗与 `proxy-providers` 隔离拷贝 + 孤儿回收 + TDD 单元测试。
- **Phase 3（全链路接入 + UI + 真机实测）**：接入 `index.js`/`doctor`/`quota`/`models-catalog`/`client.js`/`errors.js`，更新双 `package.json` `files`，在真实机器上验证「关闭 Windows 系统代理 + 主 Clash 切直连 / 退出主 Clash」全流程。
