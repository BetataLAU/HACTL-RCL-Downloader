@echo off
cd /d "%~dp0"
powershell -NoProfile -Command "if (Get-NetTCPConnection -LocalPort 3003 -State Listen -ErrorAction SilentlyContinue) { exit 0 } else { exit 1 }"
if %ERRORLEVEL%==0 exit /b 0
start "hactl-rcl" /min cmd /c "set NO_OPEN=1&& node server.js >> rcl-autostart.log 2>&1"