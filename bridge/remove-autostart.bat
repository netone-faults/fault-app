@echo off
chcp 65001 >nul
title إلغاء تشغيل الجسر مع الويندوز
powershell -NoProfile -ExecutionPolicy Bypass -Command "$lnk=Join-Path ([Environment]::GetFolderPath('Startup')) 'جسر المايكروتك.lnk'; if (Test-Path $lnk) { Remove-Item $lnk -Force; Write-Host 'اتشال.' } else { Write-Host 'مفيش اختصار أصلاً.' }"
pause
