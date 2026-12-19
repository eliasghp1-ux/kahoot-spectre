@echo off
setlocal
cd /d "%~dp0"
if not exist node_modules (
  echo [spectre] installing dependencies...
  call npm install
  if errorlevel 1 goto :fail
)
if "%1"=="demo" (
  node server/index.js --demo
) else (
  node server/index.js
)
goto :eof
:fail
echo [spectre] install failed. run: npm install
pause
