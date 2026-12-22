@echo off
cd /d "%~dp0"
echo Avvio Poker Live Advisor...

if exist "node_modules" goto CHECK_PY
echo [1/4] Installo pacchetti Web UI...
call npm install
if errorlevel 1 goto FAIL

:CHECK_PY
cd /d "%~dp0local-agent"
if exist ".venv\Scripts\python.exe" goto CHECK_DEPS
echo [2/4] Creo ambiente Python...
py -3.12 -m venv .venv >nul 2>nul
if errorlevel 1 python -m venv .venv
if not exist ".venv\Scripts\python.exe" goto FAIL

:CHECK_DEPS
.venv\Scripts\python.exe -c "import cv2, mss, websockets, numpy" >nul 2>nul
if not errorlevel 1 goto RUN_ALL
echo [3/4] Installo librerie Python...
.venv\Scripts\python.exe -m pip install -r requirements.txt
if errorlevel 1 goto FAIL

:RUN_ALL
echo [4/4] Avvio Agente Visione, Web UI e Browser...
start "Poker Vision Agent" cmd /k ".venv\Scripts\python.exe vision_agent.py"
cd /d "%~dp0"
if exist "node_modules\.vite" rmdir /s /q "node_modules\.vite" >nul 2>nul
if not exist "dist\index.html" call npx vite build
start "Poker Web UI" cmd /k "npx vite preview --host 0.0.0.0 --port 12000"
timeout /t 3 /nobreak >nul
start "" "http://localhost:12000"
echo FATTO. Non chiudere le altre due finestre finche usi l'app.
pause
exit /b 0

:FAIL
echo.
echo SI E' VERIFICATO UN ERRORE QUI SOPRA.
pause
exit /b 1
