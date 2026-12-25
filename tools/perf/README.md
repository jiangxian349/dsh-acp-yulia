# ACP 离线性能与回归测试

从 dsh-acp-yulia 项目根目录运行。测试使用 Windows PowerShell 7、Node.js 24.15.0、系统安装的 Chrome、React 与 React DOM 19.2.3、playwright-core 1.56.1。生产模块不需要这些测试依赖。生命周期测试用到了 Node.js 24 的同步模块钩子，仅在测试内读取会话上限。

所有产物都位于 `dist/perf-20261225`。首次改动生产代码前，将当时的包清单、项目根文件和完整的 `antigravity-acp` 源码复制到其下的 `before`，包含本地修改。已冻结的 `before` 应保持原样。浏览器依赖放在 `deps/node_modules`，可通过 `PERF_DEPS` 指定另一份离线依赖目录，通过 `CHROME_PATH` 指定本机 Chrome。使用新目录 `rerun` 保留已交付的测量记录。

```powershell
$root = (Resolve-Path -LiteralPath 'dist/perf-20261225').Path
$out = Join-Path $root 'rerun'
New-Item -ItemType Directory -Force $out | Out-Null
$env:TEMP = $env:TMP = $env:TMPDIR = "$root/tmp"
$env:PLAYWRIGHT_BROWSERS_PATH = "$root/deps/browsers"

node tools/perf/panel.mjs "$root/before" "$out/baseline" screens
node tools/perf/panel.mjs . "$out/accepted" screens
node tools/perf/panel.mjs . "$out/accepted" verify
node tools/perf/panel.mjs . "$out/accepted" logs
node tools/perf/panel.mjs "$root/before" "$out/paired" paired 11 .

. ./tools/perf/isolate.ps1 -RegistrationOnly
node tools/perf/server.mjs "$root/before" "$out/paired" 11 .

. ./tools/perf/isolate.ps1
node tools/perf/first-turn.mjs "$root/before" "$out/paired" 11 .
node tools/perf/summary.mjs "$out/paired"
node tools/perf/lifecycle.mjs "$root/before" "$out/baseline" baseline
node tools/perf/lifecycle.mjs . "$out/accepted"
npm test *> "$out/npm-test.log"
```

请在专用子进程中运行上述命令。隔离脚本只改当前 PowerShell 进程及其子进程的环境变量，使用项目内临时用户目录、空配置和假 ACP。注册测量关闭预热，不加载预置的网络拦截器，避免将拦截器带来的模块缓存计为启动优化。完整测试与首条模拟消息启用 `offline.cjs`，仅开放本地测试服务及模拟 ACP 的回环访问。浏览器使用独立临时配置、离线网络和模拟 fetch，不需要 DSH 实例。不要调用 `test:real`。

打包校验可在新进程运行 `pwsh -NoProfile -File tools/perf/package.ps1`，会在 `accepted` 重新生成测试包与校验日志。该命令不会安装或发布。打包的模块还要通过与源码相同的生命周期测试。

## 指标

- 每对测量都交替决定基线和候选的先后顺序。比较 11 次观测的中位数，P95 取最近秩，11 组时等于样本最大值。CSV 的 `changePct` 是中位数变化百分比，`factor` 为基线除以候选，`wins` 表示 11 对中候选值更小的次数。
- `registration` 使用全新 Node 进程，从导入前计时至同步 apply 返回。固定 MCP 端口、SSH、后台预热、模型网络与宿主启动均不在该指标中。`mock` 另起新进程测完整首条回复，包含命令行模拟子进程与延迟创建的 MCP 桥。
- `normal` 和 `large` 分别提供 12、600 个节点。每个观测使用全新浏览器上下文，挂载生产 React 面板。读布局确保更新已提交。`readyMs` 包括前端脚本解析、组件挂载以及模拟额度和状态响应。`initialMs` 仅含初次挂载。`openMs` 指展开节点折叠组。`searchMs` 和 `detailsMs` 为每次观测中 12 次切换的中位数。
- JS 堆指主动回收后相对空测试框架的增量，不包含浏览器原生 DOM 开销、GPU、宿主或外部进程。`openHeap` 在展开后采集，`updateHeap` 在搜索、清空及详情开关后采集。后端 `idleRss` 是当前 Node 进程相对导入前的驻留增量，不表示 DSH 总占用。不同内存口径不能相加。
- 软件计时器异常测试只提前触发目标接口实际注册的截止计时器，核对预算、AbortSignal 和界面状态。别名接口没有刷新按钮。所有模拟数据仅用于验证 UI 及控制流。
