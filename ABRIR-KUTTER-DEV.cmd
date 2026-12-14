@echo off
setlocal
cd /d "%~dp0"
set "RUSTUP_HOME=%CD%\.cache\rustup-home"
set "CARGO_HOME=%CD%\.cache\cargo-home"
set "CARGO_TARGET_DIR=%CD%\.cache\cargo-target"
set "PATH=%CARGO_HOME%\bin;%PATH%"
call npm.cmd --workspace @kutter/desktop run tauri -- dev
set "CODE=%ERRORLEVEL%"
endlocal & exit /b %CODE%
