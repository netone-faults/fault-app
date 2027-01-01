@echo off
chcp 65001 >nul
powershell -NoProfile -ExecutionPolicy Bypass -Command "$lnk=Join-Path ([Environment]::GetFolderPath('Startup')) 'NetOne Router Bridge.lnk'; if (Test-Path $lnk) { Remove-Item $lnk -Force; Write-Host 'Removed.' } else { Write-Host 'Nothing to remove.' }"
pause
