@echo off
setlocal

echo ========================================================
echo      Web Agent + Claude Code MCP Canvas Launcher
echo ========================================================
echo.
echo Starting the Web Agent server (production server; rebuilds first
echo only if the sources changed). It opens your browser once it answers:
echo http://127.0.0.1:3000, or http://web-agent.localhost with portless.
echo   - Developing the app itself? Use "npm run dev" instead
echo     (hot reload, but each route compiles on first use).
echo Press Ctrl+C in this window or close it to stop the server.
echo ========================================================
echo.

call npm run app
pause
