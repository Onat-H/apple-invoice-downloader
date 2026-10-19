# Apple Invoice Downloader

Automatisierter Download aller Apple-Rechnungen von reportaproblem.apple.com

**Perfekt für die Steuererklärung!** 🎯

## ✨ Features

- ✅ Automatischer Durchlauf durch alle Käufe
- ✅ Session-Management (2FA nur einmal nötig)
- ✅ Family Sharing Support (optional)
- ✅ Intelligente Dateinamen: `2025-12-10_Apple_22.99EUR_ChatGPT_Plus_MM6310L345.pdf`
- ✅ Lädt automatisch das komplette aktuelle Jahr (Infinite Scroll)
- ✅ Überspringt Käufe ohne Beleg
- ✅ Detailliertes Logging
- ✅ Error Handling & Retry-Logic
- ✅ Kostenlos & Open Source

## 🚀 Quick Start

### Automatische Installation (empfohlen)

**macOS / Linux:**
```bash
chmod +x setup.sh
./setup.sh
node apple-invoice-downloader-v2.js
```

**Windows:**
```cmd
setup.bat
node apple-invoice-downloader-v2.js
```

Das war's! 🎉

## 📦 Manuelle Installation

### Voraussetzungen

- **Node.js** (Version 16 oder höher)
  - macOS: `brew install node`
  - Ubuntu/Debian: `sudo apt install nodejs npm`
  - Windows: [nodejs.org/download](https://nodejs.org/en/download/)

### Installation

```bash
npm install playwright
npx playwright install chromium
```

## 🎯 Verwendung

### Erster Start

```bash
node apple-invoice-downloader-v2.js
```

**Ablauf:**
1. 🌐 Browser öffnet sich automatisch
2. 🔐 **Du loggst dich manuell bei Apple ein** (inkl. 2FA)
3. ⏳ Script wartet automatisch bis Kaufhistorie sichtbar ist
4. 🔄 Wechselt zu "Alle" (falls Family Account)
5. ⏬ Scrollt durch Liste bis Einträge aus dem letzten Jahr erscheinen
6. 📋 Sammelt alle Bestellnummern mit Belegen
7. 📥 Lädt alle Rechnungen als PDF herunter

### Weitere Starts

```bash
node apple-invoice-downloader-v2.js
```

Die Session ist gespeichert - **kein Login mehr nötig!** 🎉

### Zeitraum eingrenzen

```bash
# Nur Belege ab einem Datum (inklusive)
node apple-invoice-downloader-v2.js --since 2026-04-01

# Nur Belege eines Jahres
node apple-invoice-downloader-v2.js --year 2025
```

Ohne Flag wird nicht gefiltert. Einträge, deren Datum sich nicht lesen lässt,
lassen beide Filter durch - lieber ein Beleg zu viel als ein fehlender.

### Lücken nachladen

```bash
# Nur fehlende Belege holen, vorhandene PDFs bleiben unangetastet
node apple-invoice-downloader-v2.js --year 2025 --skip-existing --out downloads/2025
```

`--skip-existing` erkennt vorhandene Belege an der Bestellnummer im Dateinamen.
`--out` legt den Zielordner fest (Standard: `downloads`).

## 📁 Ergebnis

Alle PDFs landen in:
```
./downloads/
├── 2025-12-10_Apple_22.99EUR_ChatGPT_Plus_MM6310L345.pdf
├── 2025-11-24_Apple_16.99EUR_iCloud_200GB_MM62Z5WVDZ.pdf
├── 2025-11-17_Apple_16.99EUR_Apple_Music_MNJ0QWF71V.pdf
└── ...
```

## 🐛 Troubleshooting

### "Beleg nicht abrufbar (Apple-API lieferte einen Fehler)"

Für manche Käufe - beobachtet bei AppleCare-Abos - antwortet Apples eigene
Beleg-Schnittstelle mit HTTP 400. Der Beleg lässt sich dann auch von Hand im
Browser nicht öffnen. Das Script speichert in dem Fall bewusst kein PDF, damit
kein leerer Beleg wie ein gültiger aussieht, und listet den Kauf am Ende unter
"Nicht geladen" auf. Hilft nur: später erneut versuchen oder bei Apple anfragen.

### Käufe ohne Beleg

Gratis-Käufe (0,00 €) bekommen von Apple grundsätzlich keinen Beleg
("Dieser Kauf ist kostenlos. Du erhältst daher keinen Beleg"). Sie werden
übersprungen und tauchen im Log mit `⊘` auf.

### "Session expired"
Einfach neu starten und dich im Browserfenster anmelden. Die Session wird nach
jedem erfolgreichen Laden der Kaufhistorie neu gespeichert, eine abgelaufene
`apple-session.json` wird dabei automatisch ersetzt.

### Script hängt beim Login
- Für Login inkl. 2FA hast du 5 Minuten Zeit
- Falls Timeout: einfach neu starten

### Node.js nicht gefunden
```bash
# macOS:
brew install node

# Ubuntu/Debian:
sudo apt install nodejs npm

# Test:
node -v
```

## 💡 Tipps

### Für Steuerberater
Perfekt um regelmäßig alle Belege zu sammeln:
```bash
# Einmal im Monat laufen lassen
node apple-invoice-downloader-v2.js

# PDFs zu Cloud uploaden
# Nach Datum sortiert archivieren
```

## 🔒 Sicherheit

- ✅ Session wird **lokal** gespeichert
- ✅ **Keine** Daten an Dritte
- ✅ Open Source
- ⚠️ `apple-session.json` niemals teilen!

## 📜 Lizenz

MIT License

## 🙏 Credits

- [Playwright](https://playwright.dev/)
- [Node.js](https://nodejs.org/)

---

**Happy Invoice Downloading! 🎉**
