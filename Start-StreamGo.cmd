@echo off
setlocal
cd /d "%~dp0"
if not exist "node_modules\electron\dist\electron.exe" (
  echo Electron has not been installed. Run npm.cmd ci from this folder first.
  pause
  exit /b 1
)
start "" "node_modules\electron\dist\electron.exe" .
