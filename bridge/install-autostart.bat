@echo off
chcp 65001 >nul
title تشغيل الجسر مع الويندوز
cd /d "%~dp0"
if not exist config.json (
  echo لازم تعمل الإعداد الأول: افتح start.bat واملأ البيانات.
  pause
  exit /b 1
)
powershell -NoProfile -ExecutionPolicy Bypass -Command "$startup=[Environment]::GetFolderPath('Startup'); $lnk=Join-Path $startup 'جسر المايكروتك.lnk'; $s=(New-Object -ComObject WScript.Shell).CreateShortcut($lnk); $s.TargetPath='wscript.exe'; $s.Arguments='\"' + (Join-Path (Get-Location).Path 'start-hidden.vbs') + '\"'; $s.WorkingDirectory=(Get-Location).Path; $s.Save(); Write-Host ('اتعمل اختصار في: ' + $lnk)"
echo.
echo تم. الجسر هيشتغل لوحده كل مرة الويندوز يقوم، من غير نافذة.
echo عايز تشغّله دلوقتي من غير ما تعيد التشغيل؟ دبل كليك على start-hidden.vbs
pause
