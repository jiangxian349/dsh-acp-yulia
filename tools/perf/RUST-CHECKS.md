# ACP 发布包验收

先阅读 [构建与配对复测](../../RUST.md)。额外检查在源码根目录运行，推荐 PowerShell 7、Node.js 24。每次使用新的目标目录，下面的命令不连接模型或日常 DSH。运行在线测试前须退出本次测试的隔离 PowerShell。

```powershell
$ErrorActionPreference = 'Stop'
$location = "dist/perf-rust/check-$([guid]::NewGuid().ToString('N'))"
$pkg = Get-Content -Raw dist/perf-rust/release/package-manifest.json | ConvertFrom-Json
$archive = Join-Path dist/perf-rust/release $pkg.artifact
if ((Get-FileHash $archive -Algorithm SHA256).Hash -ne $pkg.sha256) { throw 'Digest mismatch' }
npm install --prefix $location --offline --ignore-scripts --no-fund --no-audit --no-save --no-package-lock $archive
if ($LASTEXITCODE) { throw 'Installation failed' }
$installed = (Resolve-Path "$location/node_modules/dsh-acp-yulia").Path
pwsh -NoProfile -File tools/bundle/zip.ps1 -Installed $installed -Destination "$location/output"
if ($LASTEXITCODE) { throw 'ZIP failed verification' }
```

验证包含两次入口导入检查、每个文件的大小和 ZIP 解压前后散列、原生库校验、导出类型与前端资源对比。破坏性测试只修改临时副本，覆盖内核损坏、无效选择文件和选择文件缺失。校验同一构建的完整性时应比对随包校验清单，仅凭内部摘要不能证明发布者身份。

## 取消后的事件隔离

将 `$baseline` 设为 5.11.0 源码目录。每轮人为安排一条已知旧消息在下一轮到达，检查文本、活动时间与用量是否受到污染。模拟器中的触发率仅描述这一固定事件顺序。

```powershell
New-Item -ItemType Directory -Force dist/perf-20261225 | Out-Null
. ./tools/perf/isolate.ps1
node tools/perf/turn-isolation.mjs $baseline "$location/before.json" 1000
foreach ($mode in 'rust','js') {
  $env:DSH_YULIA_ENGINE = $mode
  node tools/perf/turn-isolation.mjs . "$location/$mode.json" 1000
  if ($LASTEXITCODE) { throw 'Isolation test failed' }
}
```

脚本只检查具有可识别消息 ID 的迟到事件。不含 ID 的通知无法仅凭单帧内容还原来源。双插件共存及并发加载脚本在 GPT 源码的 `tools/perf` 下。

## 指标口径

- 首答与状态使用本地模拟进程。历史对比和传输测试使用源码入口，读取私有类，模拟端点或管道。代理测试使用相同字节或本地回环响应。
- 延迟比较采用同一指标的两组中位数。耗时倍率等于旧耗时除以新耗时。单次计量步骤或工具名查找的微秒数不可当作整轮响应时间。
- 进程峰值 RSS 包含 V8、原生模块和输入，不能与单次 GC 后的 JS 堆大小相加。结果受系统分配器、热缓存和调度影响。
