@echo off
setlocal
set "CLI=%LOCALAPPDATA%\Programs\magpie\magpie.com"
if not exist "%CLI%" set "CLI=magpie"
if not exist "%~dp0OpenHands-Cloud.mjs" (
  echo Keep OpenHands-Cloud.mjs beside this installer.
  pause
  exit /b 1
)
"%CLI%" plugin add "%~dp0OpenHands-Cloud.mjs"
if errorlevel 1 (
  echo Check the Magpie message above. No login was started.
  pause
  exit /b 1
)
echo OpenHands-Cloud added. Keep this folder in place.
echo Sign in to OpenHands-Cloud in Magpie, refresh models, then select a saved Cloud model.
pause
