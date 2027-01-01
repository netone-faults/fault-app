@echo off
chcp 65001 >nul
cd /d "%~dp0"
if not exist config.json goto noconfig
powershell -NoProfile -ExecutionPolicy Bypass -Command "$startup=[Environment]::GetFolderPath('Startup'); $lnk=Join-Path $startup 'NetOne Router Bridge.lnk'; $s=(New-Object -ComObject WScript.Shell).CreateShortcut($lnk); $s.TargetPath='wscript.exe'; $s.Arguments='\"' + (Join-Path (Get-Location).Path 'start-hidden.vbs') + '\"'; $s.WorkingDirectory=(Get-Location).Path; $s.Save(); Write-Host ('Created: ' + $lnk)"
echo.
echo Done. The bridge now starts with Windows, in the background.
echo To start it right now without restarting: double-click start-hidden.vbs
echo.
pause
exit /b 0
:noconfig
echo.
echo Run start.bat first and fill in your routers.
echo.
pause
