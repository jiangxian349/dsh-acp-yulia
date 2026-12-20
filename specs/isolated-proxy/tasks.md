# 任务拆解清单：插件独立代理（`isolated-proxy`）

- **关联规划**：[plan.md](./plan.md) · [research.md](./research.md)
- **TDD 铁律**：每个带测试的功能先运行 RED（确认失败），再实现 GREEN（确认通过），最后清理 REFACTOR。

## Phase 1 · 本地动态代理网关与环境变量修复（Foundational + US1）

- [x] **T001 [US1] 编写本地中转网关与协议探测 TDD 失败测试** — `antigravity-acp/test/proxy-gateway.test.mjs`
  - 覆盖：HTTP CONNECT→HTTP 上游、HTTP CONNECT→SOCKS5 上游（含无鉴权与账密鉴权及远程域名解析 `ATYP=0x03`）、Direct 直连、回环地址强制直连护栏、`sourceSocket.unshift(head)` 提前负载、动态热切换上游不断开网关、`resetActiveTunnels()` 切断旧隧道、半关闭超时回收、随机本地 `Proxy-Authorization` 防蹭用、协议错配探测（HTTP vs SOCKS5）。
  - 验证：`node --test antigravity-acp/test/proxy-gateway.test.mjs` RED 失败（模块未实现）。
- [x] **T002 [US1] 实现零依赖本地代理网关 `LocalProxyGateway` 与端口协议探测** — `antigravity-acp/proxy/gateway.js`
  - 借鉴 `apify/proxy-chain` (Apache-2.0) 动态路由/隧道管理与 `oyyd/http-proxy-to-socks` (MIT) 协议桥接，代码注释标注出处。
  - 验证：`node --test antigravity-acp/test/proxy-gateway.test.mjs` 全绿。
- [x] **T003 [US1/US3] 补充 `doctor/env.js` 优先级、直连清空环境变量、`reg.exe` 全路径测试并修复** — `antigravity-acp/test/proxy-gateway.test.mjs`、`antigravity-acp/doctor/env.js`
  - 覆盖：显式 `DSH_AGY_PROXY` / `proxy.customUrl` / `doctor.proxyUrl` 优先于 Clash 端口；`direct` 模式主动删除继承的 `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`；`buildProxyEnv` 设置/清空 `ALL_PROXY`；`readSystemProxy()` 使用 `%SystemRoot%\System32\reg.exe`；新增 `buildProxyLoginCommand()` 为无系统代理环境生成带代理的 `agy login` 命令。
  - 验证：`node --test antigravity-acp/test/proxy-gateway.test.mjs` 与 `antigravity-acp/test/doctor.test.mjs` 全绿。

## Phase 2 · 极简隔离 Mihomo 独享内核（US2 + US4）

- [x] **T004 [US2/US4] 编写隔离 Mihomo 内核与 YAML 清洗 TDD 失败测试** — `antigravity-acp/test/mihomo-sidecar.test.mjs`
  - 覆盖：无依赖 YAML 清洗（剥离端口/listeners/tun/dns/rules/external-controller/profile，保留 proxies/proxy-groups/hosts/anchors）、`proxy-providers` 相对路径重写与只读隔离拷贝（防 Windows 文件锁）、`mode: global` 生成、`-t` 预检失败优雅降级、二进制与配置自动发现、懒启动/停止、孤儿 PID 命令行校验与安全回收、`mtime` 变更热重载。
  - 验证：`node --test antigravity-acp/test/mihomo-sidecar.test.mjs` RED 失败。
- [x] **T005 [US2/US4] 实现 `IsolatedMihomoSidecar` 与 `ProxyManager`** — `antigravity-acp/proxy/mihomo-sidecar.js`、`antigravity-acp/proxy/manager.js`
  - 借鉴 `Rain-kl/PoolX` (MIT) 独立端口隔离思路与 Mihomo 管道约定（零 GPL 代码复制）。
  - 验证：`node --test antigravity-acp/test/mihomo-sidecar.test.mjs` 全绿。

## Phase 3 · 全链路接入（配置、Doctor、ACP、额度、模型、中文报错）（US1-US4）

- [x] **T006 [US1/US2/US3] 编写配置持久化与 Doctor/ProxyManager 集成 TDD 测试** — `antigravity-acp/test/proxy-integration.test.mjs`
  - 覆盖：`deployment.js` `proxyConfig()`/`saveProxyConfig()` 规范化与向后兼容、`Doctor` 在 `clash_isolated` / `clash_shared` / `custom` / `direct` 四模式下的 L1/L2 诊断、自定义代理测试与协议错配中文提示、独立内核双控制器节点测速与手动/自动故障切换不触碰主 Clash、无系统代理下 `auth_required` 登录命令带代理前缀。
  - 验证：`node --test antigravity-acp/test/proxy-integration.test.mjs` RED 失败。
- [x] **T007 [US1/US2/US3] 接入 `deployment.js`、`doctor/clash.js`、`doctor/index.js`、`index.js`、`quota.js`、`models-catalog.js`、`errors.js`**
  - 统一经 `ProxyManager`（固定网关热切换），新增 `/api/agy-doctor/proxy`、`/api/agy-doctor/proxy/test`、`/api/agy-doctor/proxy/sync` 接口及 `antigravity_doctor` 工具扩展，插件退出时优雅回收网关与 sidecar。
  - 验证：`node --test antigravity-acp/test/proxy-integration.test.mjs` 与现有全部 22 组测试全绿。

## Phase 4 · 设置页 UI、打包清单与文档同步（US1-US4）

- [x] **T008 [US1/US2/US3] 扩展设置页 UI 与 UI 单元测试** — `antigravity-acp/client.js`、`antigravity-acp/test/errors-and-settings-ui.test.mjs`
  - 折叠栏摘要直观亮明「系统代理状态 + 插件当前出口」；展开顶部新增紧凑 4 档模式切换（独立节点 / 借用后台 Clash / 自定义代理 / 直连）、自定义代理输入框与「测试连通性」、独享模式「同步 Clash 节点」、远端 SSH 模式隔离说明、`auth_required` 带代理一键复制命令。
  - 验证：`node --test antigravity-acp/test/errors-and-settings-ui.test.mjs` 全绿。
- [x] **T009 [P] 更新双 `package.json` `files`、文档与更新日志** — `package.json`、`antigravity-acp/package.json`、`CHANGELOG.md`、`docs/project-guide.md`
  - 验证：双包 `npm pack --dry-run` 包含全部 `proxy/*.js`，文档内部链接 0 断链。

## Phase 5 · 全量回归、真机实测与 TDD 证据报告（Polish）

- [x] **T010 全量 `npm test` 回归 + 真机实测（隔离内核启动、绕过系统代理走指定节点、独立于主 Clash 验证、SOCKS5 桥接实测）+ 产出 `docs/testing/isolated-proxy.tdd.md`**
  - 验证：所有自动化测试 100% 通过、真机端到端实测通过、证据报告完整落盘。
