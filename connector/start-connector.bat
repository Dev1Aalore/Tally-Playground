@echo off
setlocal
title Tally Playground Local Connector

REM Default points to your hosted production app (override by setting APP_URL before running)
if "%APP_URL%"=="" set APP_URL=https://tally-playground-vi3a.onrender.com
if "%TALLY_URL%"=="" set TALLY_URL=http://127.0.0.1:9000
if "%POLL_INTERVAL%"=="" set POLL_INTERVAL=3000

echo Starting Tally Playground Local Connector...
echo APP_URL=%APP_URL%
echo TALLY_URL=%TALLY_URL%
echo.

node "%~dp0tally-connector.mjs"
pause
