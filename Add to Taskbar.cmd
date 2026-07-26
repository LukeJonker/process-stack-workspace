@echo off
rem ============================================================
rem  Run this ONCE. It creates a "Process Stack Workspace"
rem  shortcut on your Desktop that you can pin to the taskbar.
rem  After that, just use the shortcut to launch the app.
rem ============================================================
echo Creating the Process Stack Workspace shortcut...
echo.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\make-shortcut.ps1"
echo.
pause
