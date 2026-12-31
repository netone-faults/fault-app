@echo off
chcp 65001 >nul
title إيقاف جسر المايكروتك
powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*router-bridge.js*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force; Write-Host ('اتقفل: ' + $_.ProcessId) }"
echo تم.
pause
