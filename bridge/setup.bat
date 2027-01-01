@echo off
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 goto nonode
node setup.js
goto end
:nonode
echo.
echo Node.js is not installed. Download it from https://nodejs.org/en/download
echo.
pause
:end
pause
