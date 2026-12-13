@echo off
rem my-agent panel. node runs as a child of this window: closing it stops the panel.
chcp 65001 >nul
title my-agent
cd /d "%~dp0"
echo.
echo   my-agent panel: http://127.0.0.1:8790
echo   Close this window to stop it. Ctrl+C stops first.
echo.
node server\index.mjs
set code=%errorlevel%
if not "%code%"=="0" (
  echo.
  echo   panel exited with code %code%. Closing in 8 seconds.
  timeout /t 8 >nul
)
