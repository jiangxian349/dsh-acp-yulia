# Create an offline ZIP from an isolated, dependency-free installation of
# the local tgz. Checks both entry points and file hashes after extraction.
param(
  [Parameter(Mandatory)][string]$Installed,
  [string]$Destination = 'dist/perf-rust/release'
)
$ErrorActionPreference = 'Stop'
$base = (Resolve-Path -LiteralPath $Installed).Path
$outDir = (New-Item -ItemType Directory -Path $Destination -Force).FullName
Push-Location -LiteralPath (Join-Path $PSScriptRoot '../..')
try {
  $id = Get-Content -Raw -LiteralPath 'dist/perf-rust/release/package-manifest.json' | ConvertFrom-Json
  $file = $id.name + '-' + $id.version + '-' + $id.target + '.zip'
  if ($file -notmatch '^dsh-(acp|gpt)-yulia-[0-9A-Za-z.-]+\.zip$') {throw 'Unexpected ZIP filename'}
  $archive = Join-Path $outDir $file
  if (Test-Path -LiteralPath $archive) {throw "Existing archive $archive"}
  node tools/bundle/verify.mjs $base
  if ($LASTEXITCODE) {throw 'Input package verification failed'}
  $temp = (New-Item -ItemType Directory -Path ('dist/perf-rust/zip-' + [guid]::NewGuid().ToString('N'))).FullName
  $candidate = Join-Path $temp $file
  $unpack = Join-Path $temp 'extracted'
  [IO.Compression.ZipFile]::CreateFromDirectory($base,$candidate,[IO.Compression.CompressionLevel]::Optimal,$false)
  [IO.Compression.ZipFile]::ExtractToDirectory($candidate,$unpack)
  node tools/bundle/verify.mjs $unpack
  if ($LASTEXITCODE) {throw 'ZIP verification failed'}
  foreach ($item in $id.files) {
    $old = (Get-FileHash -LiteralPath (Join-Path $base $item.path) -Algorithm SHA256).Hash
    $new = (Get-FileHash -LiteralPath (Join-Path $unpack $item.path) -Algorithm SHA256).Hash
    if ($old -ne $new) {throw "ZIP differs at $($item.path)"}
  }
  [IO.File]::Copy($candidate,$archive,$false)
  Write-Output ("PASS " + $id.files.Count + " files  " + (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash + "  " + $file)
} finally {
  Pop-Location
}
