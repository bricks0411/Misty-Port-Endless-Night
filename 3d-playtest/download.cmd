@echo off
setlocal
cd /d "%~dp0.."
if not exist "runtime\node.exe" (
  echo [3D playtest] runtime\node.exe not found. Put this folder inside the game repository.
  pause
  exit /b 1
)
if not defined HTTPS_PROXY if defined http_proxy set HTTPS_PROXY=%http_proxy%
echo [3D playtest] downloading and extracting ...
runtime\node.exe tools\fetch-3d-demo.mjs
if errorlevel 1 (
  echo.
  echo [3D playtest] failed. Check network/proxy, or download the ZIP manually:
  echo https://github.com/bricks0411/Misty-Port-Endless-Night/releases/tag/3d-explore-v0.4.0
  pause
  exit /b 1
)
echo.
echo [3D playtest] done. Restart the game server, then enter the warehouse scene.
pause
