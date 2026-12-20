# TDD 验证与证据报告：插件独立代理（`isolated-proxy`）

- **完成日期**：2026-12-21
- **规划文档**：[research.md](../../specs/isolated-proxy/research.md) · [plan.md](../../specs/isolated-proxy/plan.md) · [tasks.md](../../specs/isolated-proxy/tasks.md)

## 1. 保证事项与验证证据表

| 保证事项 | 测试文件 / 实测场景 | 类型 | 结果 | 验证命令 |
| :--- | :--- | :---: | :---: | :--- |
| 本地动态代理网关：HTTP CONNECT→HTTP（含账密）、HTTP→SOCKS5（含账密与远程域名解析 `ATYP=0x03`）、Direct、回环强直连护栏、407 防蹭用、热切换不断网关、`resetActiveTunnels()` 断旧隧道 | `antigravity-acp/test/proxy-gateway.test.mjs` | TDD 单元 | ✅ 通过（5/5） | `node --test antigravity-acp/test/proxy-gateway.test.mjs` |
| 端口协议错配探测（HTTP 端口误填 `socks5://`、SOCKS5 端口误填 `http://` 均给明确中文提示） | `antigravity-acp/test/proxy-gateway.test.mjs` | TDD 单元 | ✅ 通过 | `node --test antigravity-acp/test/proxy-gateway.test.mjs` |
| `doctor/env.js` 优先级修复（显式配置优先于 Clash）、`direct` 清空继承环境变量、`buildProxyLoginCommand()` 平台适配、Windows `reg.exe` 全路径修复 | `antigravity-acp/test/proxy-gateway.test.mjs` + 真机实测 | 单元 + 实测 | ✅ 通过 | `node --test antigravity-acp/test/proxy-gateway.test.mjs` |
| 无依赖 YAML 清洗（剥离端口/TUN/DNS/规则/控制器、保留 proxies/anchors/hosts、`proxy-providers` 隔离拷贝防写锁）、孤儿 PID 命令行校验安全回收、`-t` 预检失败不残留、4 模式编排与降级 | `antigravity-acp/test/mihomo-sidecar.test.mjs` | TDD 单元 | ✅ 通过（5/5） | `node --test antigravity-acp/test/mihomo-sidecar.test.mjs` |
| 配置持久化、双控制器隔离（独享模式下手动切换与故障转移只动独立内核，0 触碰主 Clash）、无系统代理下 `auth_required` 登录命令带代理前缀 | `antigravity-acp/test/proxy-integration.test.mjs` | TDD 集成 | ✅ 通过（3/3） | `node --test antigravity-acp/test/proxy-integration.test.mjs` |
| 设置页 UI：折叠摘要直显独立出口与系统代理状态、展开 4 档模式切换条、独享标题与同步按钮、`POST /api/agy-doctor/proxy` 热切换 | `antigravity-acp/test/errors-and-settings-ui.test.mjs` | 渲染单测 | ✅ 通过（21/21） | `node antigravity-acp/test/errors-and-settings-ui.test.mjs` |
| 仓库全量 25 组离线回归测试（含修复 `Doctor` 注入 `proxyManager` 触发 mock 自动恢复的回归） | `npm test`（全部 25 组测试） | 全量回归 | ✅ 通过（exit 0） | `npm test` |
| 真机端到端实测：真实 `verge-mihomo.exe`（v1.19.35）启动独立内核（7 节点）→ `LocalProxyGateway` 经独享节点连通 `cloudcode`（347ms）/`oauth2`（313ms）及真实 `agy.exe` → 切换独享节点后主 Clash `PROXY` 100% 未变 → 同端口热切至 `socks5://127.0.0.1:7897` 自动停掉独立内核且 `agy.exe` 经 SOCKS5 桥接继续成功 → 退出后 0 残留进程 | 真机端到端实测脚本 | 真机 E2E | ✅ 通过（0 报错 / 0 泄漏） | 本机实跑 `ProxyManager` + `IsolatedMihomoSidecar` + `agy.exe` |
| 双 `package.json` 打包完整性 | 根包（23 files / 166.0 kB）& 子包（20 files / 160.8 kB）均含 `proxy/{gateway,mihomo-sidecar,manager}.js` | 打包验证 | ✅ 通过 | `npm pack --dry-run` |

## 2. 开源借鉴与 License 合规清单

| 参考项目 | License | 借鉴内容 | 合规状态 |
| :--- | :---: | :--- | :---: |
| [`apify/proxy-chain`](https://github.com/apify/proxy-chain) | Apache-2.0 | Per-request 动态上游路由、`sourceSocket.unshift(head)`、半关闭隧道超时回收、本地网关封装上游账密 | ✅ 零依赖自研并在 `proxy/gateway.js` 头部标注出处 |
| [`oyyd/http-proxy-to-socks`](https://github.com/oyyd/http-proxy-to-socks) | MIT | 本地 HTTP CONNECT 透明桥接上游 SOCKS5 | ✅ 零依赖自研并在 `proxy/gateway.js` 头部标注出处 |
| [`yuaotian/antigravity-proxy`](https://github.com/yuaotian/antigravity-proxy) | BSD-2-Clause | 端口协议错配自动检测（HTTP vs SOCKS5）与排查 UX（未采用其 Windows DLL 注入） | ✅ 零依赖自研并在 `proxy/gateway.js` 头部标注出处 |
| [`Rain-kl/PoolX`](https://github.com/Rain-kl/PoolX) | MIT | 复用本机 Mihomo 为独立用途提供专属本地端口 | ✅ 零依赖自研并在 `proxy/mihomo-sidecar.js` 头部标注出处 |
| [`clash-verge-rev/clash-verge-rev`](https://github.com/clash-verge-rev/clash-verge-rev) | GPL-3.0 | 仅遵循普通用户 Sidecar 与命名管道公开 CLI 约定，**零代码复制** | ✅ 严守 GPL 红线 |

## 3. 已知边界与诚实说明

1. **首次 Google OAuth 网页授权阶段**：`agy login` 命令行换取 token 会通过插件生成的带代理命令走独立代理；但首次登录弹出的浏览器网页授权页依赖用户浏览器自身的网络环境（需浏览器能访问 `accounts.google.com`），登录完成后的全部日常对话、刷新额度、刷新模型与自愈均 100% 不再需要开启系统代理。
2. **老配置默认行为**：已升级老用户默认保持 `mode: 'auto'` 零破坏兼容，打开「设置 → Antigravity 订阅 → 代理与节点优先级」一键点「独享节点（推荐）」即可热生效。
