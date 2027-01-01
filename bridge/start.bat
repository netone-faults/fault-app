@echo off
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 goto nonode
if exist config.json goto run
node setup.js
goto end
:run
node router-bridge.js
goto end
:nonode
echo.
echo Node.js is not installed on this computer.
echo Download it from https://nodejs.org/en/download  (Windows Installer LTS)
echo Then open start.bat again.
echo.
pause
:end
pause
