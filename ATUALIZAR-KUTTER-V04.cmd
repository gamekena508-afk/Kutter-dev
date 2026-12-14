@echo off
setlocal
cd /d "%~dp0"
echo Kutter V04 - verificacao de candidato
echo Nenhum executavel instalado sera sobrescrito ou iniciado.
node scripts/recovery-candidate.mjs
set "RESULT=%ERRORLEVEL%"
if "%RESULT%"=="6" echo [BLOQUEADO] Assinatura confiavel ausente ou invalida.
if "%RESULT%"=="7" echo [PENDENTE] Assinatura valida. Homologacao nativa ainda necessaria.
if "%RESULT%"=="8" echo [FALHA] Nao foi possivel verificar o candidato.
echo Consulte docs\PLANO-RECUPERACAO-V04.md.
if /i not "%~1"=="--noninteractive" pause
endlocal & exit /b %RESULT%
