. "$PSScriptRoot\msvc-env.ps1"

Write-Host "Paths configured. Starting cargo build..."
Push-Location "$PSScriptRoot\src-tauri"
try { cargo build } finally { Pop-Location }
exit $LASTEXITCODE
