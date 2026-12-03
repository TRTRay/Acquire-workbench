@echo off
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\acquire-ctl.ps1" -Action start
exit /b %errorlevel%
