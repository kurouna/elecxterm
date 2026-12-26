. "$PSScriptRoot\msvc-env.ps1"

Write-Host "Paths configured. Starting tauri dev..."
Push-Location $PSScriptRoot
try { npm run tauri dev } finally { Pop-Location }
exit $LASTEXITCODE
