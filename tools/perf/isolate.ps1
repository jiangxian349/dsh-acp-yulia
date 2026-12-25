param([switch]$RegistrationOnly)
$root=(Resolve-Path -LiteralPath "dist/perf-20261225").Path
$env:TMP=$env:TEMP=$env:TMPDIR="$root/tmp"
$env:npm_config_cache="$root/npm-cache"
$env:npm_config_update_notifier='false'
$env:PLAYWRIGHT_BROWSERS_PATH="$root/deps/browsers"
$testHome="$root/tmp/home"
New-Item "$testHome/AppData/Roaming","$testHome/AppData/Local","$testHome/.dsh" -ItemType Directory -Force | Out-Null
$env:HOME=$env:USERPROFILE=$testHome
$env:APPDATA="$testHome/AppData/Roaming"
$env:LOCALAPPDATA="$testHome/AppData/Local"
Get-ChildItem -Path Env: | Where-Object { $_.Name -match '^(DSH_|AGY_|ANTIGRAVITY_|HTTPS?_PROXY$|ALL_PROXY$|GOOGLE_|GEMINI_|MOCK_)' } | ForEach-Object { Remove-Item -LiteralPath ("Env:"+$_.Name) }
$env:DSH_AGY_LOCAL_FILE="$testHome/.dsh/offline.json"
$env:DSH_AGY_MCP_PORT='0'
$env:DSH_AGY_NO_TUNNEL='1'
$env:DSH_AGY_BINARY="$testHome/no-real-agy.exe"
$env:DSH_AGY_LOCAL_HOME="$testHome/.agy"
$env:DSH_AGY_SESSION_STORE="$testHome/.dsh/bench-store.json"

# Keep registration-only V8 import/heap measurements free of instrumentation.
# That isolated benchmark disables warmup, spawns no process and stubs all probes.
if(-not $RegistrationOnly) {
  $env:NODE_OPTIONS='--require="'+(Resolve-Path -LiteralPath "tools/perf/offline.cjs").Path+'"'
  $env:NODE_OPTIONS=$env:NODE_OPTIONS.Replace("\","/")
}
