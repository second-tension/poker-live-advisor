# Poker Live Advisor — Local Vision Agent (Windows 11)

Agente locale ad alte prestazioni (`mss` + `OpenCV` + `RapidOCR` + `WebSocket`) per sostituire l'OCR lento nel browser quando analizzi replay/video o schermate su Windows 11 (mazzo a 2 colori rosso/nero).

> **Nota**: pensato esclusivamente per analisi offline di replay, video registrati, test e studio.

## Avvio con 1 click su Windows 11 (consigliato)

Fai doppio click su **`AVVIA_ADVISOR.bat`** nella cartella principale del repository:
- installa automaticamente `node_modules` e l'ambiente Python `.venv` (se mancano)
- apre l'agente vision (`ws://127.0.0.1:8765`), la web app (`http://localhost:12000`) e il browser.

---

## 1. Installazione manuale su Windows 11 (opzionale)

Apri PowerShell o Prompt dei Comandi nella cartella del repository:

```powershell
cd local-agent
python -m venv .venv
.\.venv\Scripts\activate
pip install -r requirements.txt
```

## 2. Avvio rapido

1. Avvia l'app React dal repository root (o usa la build locale):
   ```powershell
   npm run dev
   ```
2. Avvia l'agente locale in un secondo terminale:
   ```powershell
   cd local-agent
   .\.venv\Scripts\activate
   python vision_agent.py
   ```
3. Nella barra in alto della pagina web, clicca **Agente Locale** (si connette a `ws://127.0.0.1:8765`).

### Opzioni utili di `vision_agent.py`

- `--monitor 1` (default `1`, oppure `2` per il secondo schermo)
- `--window-title "VLC"` (opzionale: cattura solo la finestra con quel titolo invece dell'intero monitor)
- `--interval-ms 65` (intervallo polling, default `65 ms`)
- `--sb 0.01 --bb 0.02` (blinds usati nello snapshot)

## 3. Estrazione template reali (opzionale ma consigliato -> ~99.9% precisione)

Se hai uno screenshot del tuo replay con carte note (es. `hero` = `As Qh`, `board` = `Kd 7c 2s`):

```powershell
python extract_templates.py screenshot.png --hero A s Q h --board K d 7 c 2 s
```

I crop esatti dei font vengono salvati in `local-agent/templates/ranks/` e caricati automaticamente al prossimo avvio di `vision_agent.py`.
