@echo off
chcp 65001 >nul
node "%~dp0wizard.js"
echo.
pause
