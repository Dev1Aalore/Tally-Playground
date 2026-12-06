@echo off
setlocal
title Tally Playground Local Connector

REM Edit APP_URL to your hosted website URL when testing online (e.g. https://your-app.onrender.com)
if "%APP_URL%"=="" set APP_URL=http://localhost:3000
if "%TALLY_URL%"=="" set TALLY_URL=http://127.0.0.1:9000
if "%POLL_INTERVAL%"=="" set POLL_INTERVAL=3000

echo Starting Tally Playground Local Connector...
echo APP_URL=%APP_URL%
echo TALLY_URL=%TALLY_URL%
echo.

node "%~dp0tally-connector.mjs"
pause
