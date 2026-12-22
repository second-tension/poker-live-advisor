@echo off
title Poker Live Advisor — Avvio Automatico
cd /d "%~dp0"

echo ============================================
echo  Poker Live Advisor - Avvio automatico
echo ============================================

if not exist "node_modules" (
  echo [1/4] Installo pacchetti Web UI (npm install)...
  call npm install
  if errorlevel 1 (
    echo ERRORE: npm install fallito. Verifica che Node.js sia installato.
    pause
    exit /b 1
  )
)

cd local-agent

if not exist ".venv\Scripts\python.exe" (
  echo [2/4] Creo ambiente Python locale...
  py -3.12 -m venv .venv 2>nul
  if errorlevel 1 (
    python -m venv .venv
  )
  if errorlevel 1 (
    echo ERRORE: Python non trovato. Installa Python 3.12 da https://www.python.org/downloads/windows/
    pause
    exit /b 1
  )
  echo [3/4] Installo librerie OpenCV / RapidOCR / WebSocket...
  call .venv\Scripts\activate.bat
  pip install -r requirements.txt
  if errorlevel 1 (
    echo ERRORE: pip install fallito.
    pause
    exit /b 1
  )
) else (
  call .venv\Scripts\activate.bat
)

cd ..

echo [4/4] Avvio Agente Visione + Web UI + Browser...
start "Poker Vision Agent" cmd /k "cd /d "%~dp0local-agent" && call .venv\Scripts\activate.bat && python vision_agent.py"
start "Poker Web UI" cmd /k "cd /d "%~dp0" && npm run dev"

timeout /t 3 /nobreak >nul
start "" "http://localhost:12000"

echo Tutto avviato! Clicca "Agente Locale" in alto nella pagina web.
pause
