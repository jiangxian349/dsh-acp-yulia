# 开源调研报告：插件独立代理（免系统代理 / 独享节点）

- **调研日期**：2026-12-21
- **调研目标**：为 `dsh-antigravity-acp` 设计一套「不开系统代理、不干扰 Clash 全局节点、支持热切换与自定义 HTTP/SOCKS5 代理」的插件独立代理方案。
- **搜索渠道**：GitHub 公开仓库（WebSearch + GitHub REST API 只读元数据/README/源码目录，因本地 `gh` token 失效已使用 API 替代并如实记录）、npm registry（`npm search`）、本机代码与实机 `agy.exe` / `verge-mihomo.exe` 只读实测。

## 1. 本地现状与实测结论

- **现有基础**：`doctor/clash.js` 已实现 Clash/Mihomo 控制器发现与节点管理；`doctor/env.js` 已实现 `discoverActiveProxy()` 与 `buildProxyEnv()`。
- **实机验证（2026-12-21）**：
  1. `agy.exe login --status` 与 `agy.exe acp --process-per-session` **100% 遵循 `HTTP_PROXY` / `HTTPS_PROXY` 环境变量**（优先级高于 Windows 系统代理）；未设环境变量时才回退读 Windows 系统代理。
  2. 本机 `verge-mihomo.exe -t` 对剥离端口/规则/TUN/GeoIP 后的 `mode: global` 隔离配置校验仅耗时 **17ms**，不生成 `cache.db`，不下载 GeoIP/GeoSite。
- **现存痛点**：与 Clash 全局分组强耦合、Clash 关闭即断网、`doctor/env.js` 优先级 bug（Clash 覆盖显式 `proxyUrl`）、`readSystemProxy()` 调裸 `reg` 在无 PATH 时误判、切换代理无法热生效、不支持纯 `socks5://` 上游（Go gRPC 限制）。

## 2. 候选开源项目评估表（6 维打分，1-5 分）

| 候选项目 | Stars / 活跃度 | License | 功能匹配 | 活跃度 | 社区 | 文档 | License 合规 | 依赖轻量 | 总分 | 结论 |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| [`yuaotian/antigravity-proxy`](https://github.com/yuaotian/antigravity-proxy) | 6,961 / 2026-12-18 | BSD-2-Clause | 4 | 5 | 5 | 5 | 5 | 2（C++ DLL） | 26 | **借鉴 UX 与排查设计，不采用 DLL 注入** |
| [`apify/proxy-chain`](https://github.com/apify/proxy-chain) | 1,064 / 2026-12-19 | Apache-2.0 | 5 | 5 | 4 | 5 | 5 | 3（含外部包） | 27 | **重点借鉴动态路由与隧道管理架构** |
| [`Rain-kl/PoolX`](https://github.com/Rain-kl/PoolX) | 298 / 2026-09-01 | MIT | 4 | 4 | 3 | 4 | 5 | 2（Go+React） | 22 | **借鉴 Mihomo 独立端口映射思路** |
| [`oyyd/http-proxy-to-socks`](https://github.com/oyyd/http-proxy-to-socks) | 573 / 2025-04-05 | MIT | 3 | 3 | 3 | 3 | 5 | 4 | 21 | **印证 HTTP→SOCKS5 桥接模式** |
| [`clash-verge-rev/clash-verge-rev`](https://github.com/clash-verge-rev/clash-verge-rev) | 166,166 / 2026-12-20 | GPL-3.0 | 3 | 5 | 5 | 4 | 1（GPL红线） | 1 | 19 | **仅参考 Sidecar/管道约定，绝不复制代码** |

## 3. 前 3 名深评与可借鉴点

### 3.1 `apify/proxy-chain`（Apache-2.0，1,064 stars）
- **借鉴什么**：
  1. `prepareRequestFunction` 模式：上游代理不是写死在启动参数里，而是**每次 CONNECT 请求动态计算**——从而做到切模式/切代理完全不重启 `agy.exe`。
  2. `src/chain.ts` 的 `sourceSocket.unshift(head)`（保留客户端随 CONNECT 提前发送的数据，兼容 HTTP/2）与 `halfClosedTunnelTimeoutMillis`（默认 60s 回收半关闭僵尸隧道）。
  3. `anonymizeProxy` 思路：本地只暴露干净回环代理，上游代理的账号密码由本地网关安全保管和注入。
- **不照搬什么**：不直接 `npm install proxy-chain`（它会引入 `socks`、`socks-proxy-agent`、`tslib`，破坏本插件 0 第三方 npm 依赖的轻量化约束；仅需其核心 ~180 行子集即可原生实现，并在代码注释中标明出处与 Apache-2.0 协议）。

### 3.2 `yuaotian/antigravity-proxy`（BSD-2-Clause，6,961 stars）
- **借鉴什么**：
  1. 解决的正是同一痛点：让 Antigravity / `agy acp` 不开 TUN、不接管系统其他流量也能稳定走代理。
  2. 极佳的用户体验设计：**端口协议错配自动提示**（HTTP 端口配成 SOCKS5 时主动提醒）、**出口地区/Gemini 可达性体检**、`port: 0` 代表直连。
- **不照搬什么**：绝不照搬它的 Windows C++ DLL 注入方案（`version.dll` / `agy-acp-proxy.exe`）。原因：我们已实测 `agy.exe` 原生服从 `HTTP_PROXY`/`HTTPS_PROXY`，用环境变量 + 本地网关方案**跨平台（Win/macOS/Linux）、零杀软误报、无需 VC++ 运行库、`agy` 自动更新后永不失效**。

### 3.3 `Rain-kl/PoolX`（MIT，298 stars）+ Mihomo `listeners` / `mode: global`
- **借鉴什么**：
  1. 复用用户已安装的 Mihomo 内核 + 订阅节点，为独立场景分配专属本地端口，不污染用户日常桌面代理。
  2. Mihomo 社区最佳实践：**不要把专属端口写死绑定单个不稳定节点，而是绑定到可动态切换的 Selector 分组**（隔离内核里用 `mode: global` 自带的 `GLOBAL` Selector，切节点无需重启内核）。
- **不照搬什么**：不照搬 PoolX 庞大的 Go+Gin+React+数据库多用户控制面板；不修改用户主 Clash 的 `clash-verge.yaml` 或共用其 `cache.db` 目录。

## 4. License 与安全核查

- 本插件为开源零依赖 Node.js 插件；所有参考均严格遵守 License 红线：
  - **绝不复制** `clash-verge-rev` / `mihomo`（GPL-3.0）的任何源码，仅通过操作系统子进程命令行参数与标准 HTTP/管道接口调用用户本机已安装的内核。
  - 参考 `apify/proxy-chain`（Apache-2.0）与 `yuaotian/antigravity-proxy`（BSD-2-Clause）的设计思想，自研零依赖实现并清晰标注出处。
