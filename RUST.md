# dsh-acp-yulia · 6.0.0-rc.1

这是可单独安装的 Rust 候选版，使用原插件的标识和配置文件。当前提供 Windows x64 预编译包。其他平台可在目标机器编译，或者使用随包提供的 JavaScript 兼容实现。未对其他平台的原生构建做验收。

## 安装与回退

1. 记下原插件的安装路径和当前线路，等正在进行的工具调用结束。保留旧目录和配置。
2. 核对安装包 SHA-256，解压到独立的长期目录。使用本地 npm 包时，可运行下面的离线安装命令。
3. 在 DSH 的“设置 → 插件”中将原插件切换到新的根目录。该目录同时含有 `package.json` 与 `antigravity-acp/`。同名插件仅启用一份，然后执行热重载。
4. 打开“设置 → Antigravity 订阅 → 连接与安全详情”，核对“插件内核”。Windows x64 正常显示 **Rust · Node-API**。若显示 **JavaScript · 兼容模式**，请检查平台、文件完整性和运行时日志。
5. 回退时切回原目录并热重载即可。请保留原有 `~/.dsh/antigravity-acp.local.json`。不会迁移或删除账号、登录态和节点配置。

```powershell
npm install --offline --ignore-scripts --no-audit --no-fund --prefix ./dsh-rust ./dsh-acp-yulia-6.0.0-rc.1.tgz
# 插件根目录为 ./dsh-rust/node_modules/dsh-acp-yulia
```

如果校验一致但日志提示 `ERR_DLOPEN_FAILED`，请确认运行插件的 DSH 进程是 x64，且能加载 Microsoft Visual C++ x64 运行库（包括 `VCRUNTIME140.dll`）。默认自动模式会在加载失败时改用兼容实现。请勿从第三方网站单独下载 DLL。

源码版通过 `tools/build-native.mjs` 以相同方式构建。发布构建会移除本机的编译目录前缀，并在打包前再次检查。

## 运行边界

DSH 负责工具与审批，本机桥把请求交还 DSH。Antigravity CLI 负责 ACP 会话和模型通道。优先复用匹配的会话，压缩、编辑、模型来源变化或工具等待期间断开时重新核验。保留本机及 SSH 配置。只给活跃会话中明确允许的内置工具选择单次许可。最近 512 个已退役消息 ID 会被隔离，无 ID 的迟到通知仍受上游协议限制。

- Rust 通过 Node-API 8 在宿主进程中运行。每条连接有各自的字节缓冲区。仅在同一次读取内合并相邻且标识一致的普通文本增量，不等待批次，不跨过工具、用量和终态事件。
- Rust 处理历史快照、增量和重放、工具匹配、文本预算、用量换算、已结束的消息 ID 和上下文判断。
- Rust 还负责代理节点解析和配置预处理。JS 保留 DSH 插件接口、UI、异步 I/O、鉴权与生命周期，以及非标准消息的兼容路径。原有 CLI 和独立代理进程继续按需运行。Rust 不新增常驻服务。
- 单帧上限 64 MiB。每个输出步骤最多 64 Mi 个 UTF-16 码元，待读队列另计。超限会明确终止，避免截掉一部分后继续当成完整结果。上限保护插件自身的资源，不改变模型的 token 窗口。
- 每会话最近 256 个 MCP 请求保留结果或已完成标记。缓存有单独的大小上限。工具回复必须和已发出的调用一一对应。
- 自动加载校验平台、二进制的 SHA-256、引擎标识和必需方法。文件校验可检测损坏，无法证明来源可信。只安装可信构建。自动回退只发生在加载阶段，进程内原生代码崩溃无法通过 JS 回退恢复。

## 从源码构建

运行时 Node.js ≥ 20.12。此版验证使用 Node.js 24、Rust 1.101.0、Windows x64 MSVC 与 Windows SDK。测试与打包推荐 Node.js 24。工具目录内单独锁定 Rolldown，无插件运行期 npm 依赖，安装时不会运行下载或编译脚本。

```powershell
npm run build:rust
cargo fmt --manifest-path native/Cargo.toml -- --check
cargo clippy --manifest-path native/Cargo.toml --locked --all-targets -- -D warnings
npm run test:rust
New-Item -ItemType Directory -Force dist/perf-20261225 | Out-Null
. ./tools/perf/isolate.ps1
$env:DSH_YULIA_ENGINE = 'rust'
npm test
$env:DSH_YULIA_ENGINE = 'js'
npm test
```

在新的 PowerShell 进程中运行打包。需要可用的 Cargo 本机目标依赖和含标准库版权说明的 Rust 工具链。源码根目录的 `npm pack` 仅用于开发检查，正式候选包使用以下命令。

```powershell
npm ci --ignore-scripts --prefix tools/bundle
npm run pack:rust
```

输出位于 `dist/perf-rust/release/`。运行包内含编译后的入口、前端、语言包、图标、单个平台的内核和第三方声明。插件目录原有的 DLL 即使被 Windows 锁定，也不会进入新包。源码、单元测试和测量脚本在独立源码包内。

## 配对复测

在源码根目录执行。将 `$baseline` 设为未改动的 5.11.0 仓库绝对路径。测量仅使用本机模拟进程、回环或内存输入。先单独执行完整测试，暂停其他压测，再进行配对。

```powershell
New-Item -ItemType Directory -Force dist/perf-20261225,dist/perf-rust | Out-Null
. ./tools/perf/isolate.ps1
$env:DSH_YULIA_ENGINE = 'rust'
node tools/perf/wire.mjs $baseline dist/perf-rust/wire 15 .
node --expose-gc antigravity-acp/test/rust-acp-history.mjs $baseline
node antigravity-acp/test/rust-acp-resume.mjs $baseline
node --expose-gc tools/perf/rust-acp-history.mjs $baseline 21 2400
node tools/perf/rust-acp-stream.mjs $baseline 11 2400
node tools/perf/turn-isolation.mjs . dist/perf-rust/isolation.json 1000
```

`DSH_YULIA_ENGINE` 默认 `auto`。指定 `rust` 会在加载失败时直接报错，指定 `js` 可复核兼容实现。测试只设置当前进程及其子进程的环境，关闭该 PowerShell 即可还原。不要把测试用的隔离环境用于日常登录。

## 复核候选包

在独立的 PowerShell 中运行，每种引擎使用独立进程。设置 `$baseline` 为上文的旧版目录，`$installed` 为已安装的候选包根目录。脚本只针对本机测试数据。需要 Node.js 24，使用设置页面测试时需另备 Playwright Core、React 与 Chromium，详见 `tools/perf`。

```powershell
pwsh -NoProfile -File tools/perf/audit/run.ps1 -Engine rust -Strict
pwsh -NoProfile -File tools/perf/audit/run.ps1 -Engine js -Strict
pwsh -NoProfile -File tools/perf/audit/run.ps1 -Engine rust -History
New-Item -ItemType Directory -Force dist/perf-20261225,dist/perf-rust | Out-Null
. ./tools/perf/isolate.ps1
$env:DSH_YULIA_ENGINE = 'rust'
node --expose-gc tools/perf/rust-proxy.mjs $baseline 21 rust-proxy-rc.json
node tools/perf/rust-proxy-memory.mjs $baseline 9
$env:YULIA_BASELINE = $baseline
node tools/perf/lifecycle.mjs . dist/perf-rust/lifecycle
node tools/perf/first-turn.mjs $baseline dist/perf-rust/first 21 $installed
node --expose-gc tools/perf/acp-soak.mjs $installed 250 12
$env:DSH_AGY_QUIET_MS = '0'
node tools/perf/rust-acp-stream.mjs $baseline 11 2400
```

ACP 压测临时设为 12 个会话、10 ms 等待工具停靠、0 ms 静默期，以便重复验证回环工具调用。默认交互没有缩短旧版代理的保护时间。注册耗时另开 PowerShell，执行 `. ./tools/perf/isolate.ps1 -RegistrationOnly`，设置 `$env:DSH_PERF_REGISTER_ONLY = '1'` 和 `$env:DSH_YULIA_ENGINE = 'rust'`，再运行 `node tools/perf/server.mjs $baseline dist/perf-rust/server 21 $installed`。

工具往返和传输测试检验本地处理与资源回收。它们无法预测真实联网首字延迟、模型推理速度或长期可用率。
