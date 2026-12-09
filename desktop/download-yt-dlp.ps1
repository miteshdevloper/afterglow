$ErrorActionPreference = 'Stop'
$destination = Join-Path $PSScriptRoot 'vendor\yt-dlp.exe'
$expected = 'AC8ABEF21E2C2A6A341CFF7969B05497AAD40390B22BEB5AB1BD1CDCF8792DF5'
$url = 'https://github.com/yt-dlp/yt-dlp/releases/download/2026.12.06/yt-dlp.exe'

if (Test-Path -LiteralPath $destination) {
  if ((Get-FileHash -LiteralPath $destination -Algorithm SHA256).Hash -eq $expected) { exit 0 }
  throw "Existing yt-dlp binary has an unexpected hash: $destination"
}

New-Item -ItemType Directory -Force (Split-Path -Parent $destination) | Out-Null
$temporary = "$destination.download"
try {
  Invoke-WebRequest -Uri $url -OutFile $temporary
  if ((Get-FileHash -LiteralPath $temporary -Algorithm SHA256).Hash -ne $expected) {
    throw 'Downloaded yt-dlp binary failed SHA-256 verification.'
  }
  Move-Item -LiteralPath $temporary -Destination $destination
} finally {
  Remove-Item -LiteralPath $temporary -ErrorAction SilentlyContinue
}
