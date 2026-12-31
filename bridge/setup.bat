@echo off
chcp 65001 >nul
title إعداد جسر المايكروتك
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo Node.js مش متسطّب. نزّله من https://nodejs.org/en/download
  echo.
  pause
  exit /b 1
)
node setup.js
pause
