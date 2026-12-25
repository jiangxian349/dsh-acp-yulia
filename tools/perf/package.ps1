# Invoke in a fresh PowerShell process, from the project root.
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/isolate.ps1"
$dest = Join-Path $root 'accepted'
$unpacked = Join-Path $root ('unpacked-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force $dest,$unpacked | Out-Null
npm pack --offline --ignore-scripts --pack-destination $dest --json | Set-Content -LiteralPath "$dest/pack.json" -Encoding utf8
if ($LASTEXITCODE) { throw 'npm pack failed' }
$manifest = @(Get-Content -LiteralPath "$dest/pack.json" -Raw | ConvertFrom-Json)[0]
$bundle = Join-Path $dest $manifest.filename
$paths = @(tar -tf $bundle)
if ($LASTEXITCODE -or $paths.Count -ne $manifest.entryCount) { throw 'Archive listing failed' }
foreach ($name in $paths) {
  if ($name -notmatch '^package/(antigravity-acp\.local\.example\.json|LICENSE|README(\.en)?\.md|RUST\.md|package\.json|antigravity-acp/(((doctor|proxy|locale)/)?[\w.-]+|native/(README\.md|[\w-]+\.(sha256|[a-f0-9]{64}\.node))))$') {
    throw "Unexpected path $name"
  }
}
tar -xf $bundle -C $unpacked
if ($LASTEXITCODE) { throw 'Extraction failed' }
$detail = foreach ($name in $paths) {
  $source = $name.Substring('package/'.Length)
  $entry = Join-Path $unpacked $name
  $hash = (Get-FileHash -LiteralPath $entry).Hash
  if ($hash -ne (Get-FileHash -LiteralPath $source).Hash) { throw "Package contents differ for $name" }
  if ($name.EndsWith('.js')) {
    node --check $entry
    if ($LASTEXITCODE) { throw "Syntax error in $name" }
  }
  [pscustomobject]@{file=$name;sha256=$hash}
}
$detail | Export-Csv -LiteralPath "$dest/packed-files.csv" -Encoding utf8
node tools/perf/lifecycle.mjs "$unpacked/package" "$dest/packed" *> "$dest/packed-lifecycle.log"
if ($LASTEXITCODE) { throw 'Packaged module lifecycle failed' }
Write-Output ("Verified " + $paths.Count + " entries with SHA-256, JS syntax, and isolated lifecycle")
Write-Output ("SHA-256 " + (Get-FileHash -LiteralPath $bundle).Hash + "  " + $manifest.filename)
