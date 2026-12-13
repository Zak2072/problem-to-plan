@echo off
rem Starts Problem to Plan (if it isn't already running) and opens
rem Problem networks in your browser. Close the "Problem to Plan server" window to stop it.
title Problem to Plan launcher
cd /d "%~dp0"

rem 1. Ollama: start it if it isn't answering.
curl.exe -s -o nul http://127.0.0.1:11434/api/tags
if errorlevel 1 (
  echo Starting Ollama...
  if exist "%LOCALAPPDATA%\Programs\Ollama\ollama app.exe" (
    start "" "%LOCALAPPDATA%\Programs\Ollama\ollama app.exe"
    timeout /t 5 /nobreak >nul
  ) else (
    echo Ollama isn't installed where this file expects it. Local AI models won't work until it is running.
  )
)

rem 2. First run: fetch the one package it needs.
if not exist node_modules (
  echo Installing...
  call npm install
)

rem 3. The app: start it if it isn't answering.
curl.exe -s -o nul http://127.0.0.1:8300/
if errorlevel 1 (
  echo Starting Problem to Plan...
  start "Problem to Plan server" /min cmd /k "npm start"
  for /l %%i in (1,1,20) do (
    timeout /t 1 /nobreak >nul
    curl.exe -s -o nul http://127.0.0.1:8300/ && goto open
  )
  echo The app did not start. Look at the "Problem to Plan server" window for the error.
  pause
  exit /b 1
)

:open
rem 4. Open it: data\open-app.bat if you have made one (to pick a browser or profile), otherwise your usual browser.
if exist "data\open-app.bat" (
  call "data\open-app.bat"
) else (
  start "" http://localhost:8300/network.html
)
