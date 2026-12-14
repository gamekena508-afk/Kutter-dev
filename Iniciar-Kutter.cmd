@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>&1 || (echo Node.js 24 e necessario.& pause & exit /b 1)
call npm run web -- %*
if errorlevel 1 pause
