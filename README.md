# MediPics

Mobile-first, dark-mode, installierbare PWA zum Öffnen und Verwalten medizinischer Bilder (**DICOM**, **DICOMDIR**, **PNG/JPEG/WebP/BMP**) sowie **3D-Volumen** und **3D-Meshes (STL/OBJ)** mit Zero-Knowledge-Ende-zu-Ende-Verschlüsselung auf Cloudflare.

**Live:** https://medipics.mrgoldsmitt.work

## Funktionen

- **Medizinischer 2D-, MPR- & 3D-Viewer**
  - **DICOM & DICOMDIR:** Unterstützt unkomprimierte (Implicit/Explicit VR, 8/16-bit), RLE-Lossless, JPEG-Lossless und JPEG-Baseline-Dateien — auch ohne Dateiendung (z. B. `63`, `64`, `DICOMDIR`).
  - **2D-Viewer:** Fensterung (`WW/WL`), medizinische Presets, Farbtabellen (LUTs: Graustufen, Invertiert, Hot-Iron, PET, Bernstein), Pinch-Zoom/Pan, Lupe, Strecken-/Winkel-/ROI-Messungen in `mm`/`mm²`, maskiertes HUD, DICOM-Tag-Inspektor und PNG-Export.
  - **3-Ebenen-MPR:** Synchronisierte Axial-, Koronal- und Sagittal-Ansichten mit interaktivem Fadenkreuz.
  - **3D-Viewer (Three.js WebGL2):** Volumen-Raymarching (`MIP`, `Isosurface`, `AIP`) mit Schwellenwert, Deckkraft, Z-Skalierung und X/Y/Z-Clipping sowie `STL`/`OBJ`-Mesh-Viewer (`Solid`, `Wireframe`, `X-Ray`).
  - **Demo-Phantom:** Integriertes 3D-MRT-Kopf-Phantom (32 Schichten) zum sofortigen Testen ohne Upload.
- **Zero-Knowledge Cloud-Tresor (E2EE)**
  - `PBKDF2-SHA256` (310.000 Iterationen) + `AES-256-GCM` mit zufälligem 12-Byte-IV pro Objekt im Browser.
  - Dateinamen, Ordnernamen, DICOM-Metadaten und Bilddaten werden ausschließlich clientseitig verschlüsselt, bevor sie in **Cloudflare D1** und **R2** gespeichert werden.
  - Wiederherstellungsschlüssel für Passwort-Reset ohne Datenverlust, Auto-Lock nach 15 Minuten Inaktivität, vollständige Kontolöschung inkl. R2-Objekten (Art. 17 DSGVO).
  - Keine externen Schriftarten, kein Tracking, keine Drittanbieter-CDNs.
- **Ordnerhierarchie & Massenupload**
  - Verschachtelte Ordner erstellen, umbenennen, verschieben (mit Zyklusschutz auf Client & Server) und rekursiv löschen.
  - Paralleler Massenupload per Datei-/Ordnerauswahl oder Drag-and-Drop inkl. Unterordner und optionaler automatischer DICOM-Seriengruppierung.
- **PWA & Design**
  - Dark Mode im Stil von [mrgoldsmitt.work](https://mrgoldsmitt.work), schwarzes Logo, Offline-App-Shell (Service Worker schließt `/api/*` strikt aus).
  - Seitenleiste mit 3 Bereichen: **Ordner**, **Tools** und **Tresor**. Der **Changelog** öffnet sich als Modal per Klick auf die Versionsnummer unten in der Seitenleiste.

## Entwicklung & Befehle

```powershell
npm.cmd install
npm.cmd run dev       # Lokaler Vite-Dev-Server
npm.cmd test          # Vitest-Testsuite (Crypto, Ordnerlogik, DICOM)
npm.cmd run icons     # Schwarze PWA-PNG/ICO-Icons aus logo.svg erzeugen
npm.cmd run build     # TypeScript-Prüfung + Vite-Produktions-Build
npx.cmd wrangler deploy
```

## Datenschutz & Hinweis

MediPics ist ein privates Visualisierungs- und Archivierungswerkzeug und kein zertifiziertes Medizinprodukt im Sinne der EU-MDR.
