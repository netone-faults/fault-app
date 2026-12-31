@echo off
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo Node.js مش متسطّب على الجهاز ده.
  echo نزّله من https://nodejs.org/en/download  واختار Windows Installer، وبعدها افتح الملف ده تاني.
  echo.
  pause
  exit /b 1
)
if exist config.json (
  node router-bridge.js
) else (
  node setup.js
)
pause
