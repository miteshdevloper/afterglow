$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $env:ANDROID_HOME) { $env:ANDROID_HOME = Join-Path $env:LOCALAPPDATA 'Android\Sdk' }
if (-not $env:JAVA_HOME) { throw 'Set JAVA_HOME to a JDK 17 installation.' }
$gradle = Get-Command gradle -ErrorAction SilentlyContinue
$cached = Get-ChildItem (Join-Path $env:USERPROFILE '.gradle\wrapper\dists\gradle-8.14.3-bin') -Recurse -Filter gradle.bat -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty FullName
if (Test-Path (Join-Path $root 'gradlew.bat')) {
    & (Join-Path $root 'gradlew.bat') -p $root assembleDebug
} elseif ($gradle) {
    & $gradle.Source -p $root assembleDebug
} elseif ($cached) {
    & $cached -p $root assembleDebug
} else {
    throw 'Gradle is unavailable. Open android/ in Android Studio or install Gradle 8.9+ and rerun.'
}
if ($LASTEXITCODE -ne 0) { throw "Android build failed ($LASTEXITCODE)." }
Write-Host "APK: $(Join-Path $root 'app\build\outputs\apk\debug\app-debug.apk')"
