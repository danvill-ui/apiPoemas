$ErrorActionPreference = "Stop"

$cursorFile = Join-Path $PSScriptRoot "logs\cursor_after.txt"
$logFile    = Join-Path $PSScriptRoot "logs\barrido.log"
New-Item -ItemType Directory -Force -Path (Join-Path $PSScriptRoot "logs") | Out-Null

$after = 0
if (Test-Path $cursorFile) {
  $saved = (Get-Content $cursorFile -Raw).Trim()
  if ($saved -match '^\d+$') { $after = [int]$saved }
}

$limit = 500
$batch = 50
$delay = 150
$iter  = 0

while ($true) {
  $iter++
  $header = "=== Lote #$iter | after=$after | limit=$limit | $(Get-Date -Format 'HH:mm:ss') ==="
  Write-Host $header -ForegroundColor Cyan
  Add-Content -Path $logFile -Value $header

  $output = node (Join-Path $PSScriptRoot "scorePendingPoems.js") --after=$after --limit=$limit --batch=$batch --delay=$delay --force 2>&1
  $output | Tee-Object -FilePath $logFile -Append | ForEach-Object { Write-Host $_ }

  if ($LASTEXITCODE -ne 0) {
    Write-Host "Error en lote #$iter (exit=$LASTEXITCODE). Cursor guardado en $after." -ForegroundColor Red
    break
  }

  $summaryLine = ($output | Select-String -Pattern 'Resumen:\s*(\{.*\})' | Select-Object -Last 1)
  if (-not $summaryLine) {
    Write-Host "No se encontró Resumen en la salida. Revisa $logFile." -ForegroundColor Yellow
    break
  }

  $summary = ($summaryLine.Matches[0].Groups[1].Value | ConvertFrom-Json)
  if ($summary.total_requested -eq 0 -or $null -eq $summary.last_id) {
    Write-Host "Barrido completado en after=$after." -ForegroundColor Green
    break
  }

  $nextAfter = [int]$summary.last_id
  if ($nextAfter -le $after) {
    Write-Host "El cursor no avanzó ($nextAfter <= $after). Detenido." -ForegroundColor Yellow
    break
  }

  $after = $nextAfter
  Set-Content -Path $cursorFile -Value $after -NoNewline
  Start-Sleep -Milliseconds 500
}
