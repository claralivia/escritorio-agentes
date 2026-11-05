@echo off
cd /d "%~dp0"
start "" /b cmd /c "timeout /t 2 >nul && start http://127.0.0.1:4747"
node server.js
