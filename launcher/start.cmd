@echo off
title Lead Outreach
where node >nul 2>nul
if errorlevel 1 (
    echo Node.js non trovato. Installa Node.js 22 o successivo da https://nodejs.org e riprova.
    pause
    exit /b 1
)
node "%~dp0launcher.mjs"
