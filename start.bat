@echo off
setlocal enabledelayedexpansion

echo ========================================================
echo      Web Agent + Claude Code MCP Canvas Launcher
echo ========================================================
echo.

echo [1/3] Starting the Web Agent server on port 3000...
echo       (production server; rebuilds first only if the sources changed)
start /B "" npm run app

echo [2/3] Waiting for the server to answer...
:wait_ready
timeout /t 1 /nobreak >nul
powershell -NoProfile -Command "try { Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 http://127.0.0.1:3000/api/health | Out-Null; exit 0 } catch { exit 1 }"
if errorlevel 1 goto wait_ready

echo [3/3] Opening Web Agent Viewport in default browser...
start http://localhost:3000

echo.
echo ========================================================
echo   Web Agent is running!
echo   - Web Viewport: http://localhost:3000
echo   - Developing the app itself? Use "npm run dev" instead
echo     (hot reload, but each route compiles on first use).
echo ========================================================
echo Press Ctrl+C in this window or close it to stop the server.
echo.
pause
