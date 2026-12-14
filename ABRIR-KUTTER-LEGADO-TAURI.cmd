@echo off
setlocal
cd /d "%~dp0"
set "KUTTER_EXE=%CD%\.cache\cargo-target\release\kutter-desktop.exe"
if not exist "%KUTTER_EXE%" (
 echo Kutter ainda nao compilado. Execute BUILD-KUTTER.cmd.
 pause
 exit /b 1
)
start "Kutter" "%KUTTER_EXE%"
endlocal
