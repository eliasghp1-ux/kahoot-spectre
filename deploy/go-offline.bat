@echo off
title SPECTRE - go offline
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0offline.ps1"
echo.
pause
