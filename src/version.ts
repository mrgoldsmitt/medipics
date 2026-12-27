export const APP_VERSION = '1.0.3';
export const APP_NAME = 'MediPics';
export const APP_DOMAIN = 'medipics.mrgoldsmitt.work';

export interface ChangelogEntry {
  version: string;
  date: string;
  title: string;
  tag: 'Release' | 'Feature' | 'Sicherheit' | 'Design';
  changes: string[];
}

export const CHANGELOG: ChangelogEntry[] = [
  {
    version: '1.0.3',
    date: '2026-12-27',
    title: 'Changelog als Modal über die Versionsnummer',
    tag: 'Design',
    changes: [
      'Der obere Tab „Log“ wurde aus der Seitenleiste entfernt; die Navigation umfasst nun die 3 Bereiche Ordner, Tools und Tresor.',
      'Ein Klick auf die Versionsnummer unten im Footer der Seitenleiste öffnet den Changelog nun übersichtlich als Modal.',
    ],
  },
  {
    version: '1.0.2',
    date: '2026-12-27',
    title: 'Fließende Swipe-Geste für die Seitenleiste',
    tag: 'Feature',
    changes: [
      'Edge-Swipe am linken Bildschirmrand (32 px): Die mobile Seitenleiste lässt sich nun flüssig mit dem Finger direkt auf- und zuziehen.',
      'GPU-beschleunigte Nachführung (translate3d) inkl. synchroner Backdrop-Transparenz sowie positions- und geschwindigkeitsbasiertem Einrasten.',
      'Vertikales Scrollen sowie Range-Slider in der Seitenleiste bleiben vollständig ungestört.',
    ],
  },
  {
    version: '1.0.1',
    date: '2026-12-27',
    title: 'PWA Safe-Area-Korrektur (iOS Statusleiste)',
    tag: 'Design',
    changes: [
      'Oberen Safe-Area-Abstand (env(safe-area-inset-top)) für Header, Seitenleiste, Backdrop und Toasts ergänzt, damit die obere Leiste in der installierten iOS-PWA nicht mehr unter der Statusleiste / Dynamic Island liegt.',
      'iOS-Statusleisten-Stil von black-translucent auf black umgestellt für einen klaren schwarzen Hintergrund im Standalone-Modus.',
      'Service-Worker-Cache auf medipics-shell-v1.0.1 aktualisiert.',
    ],
  },
  {
    version: '1.0.0',
    date: '2026-12-27',
    title: 'Erstveröffentlichung — Medizinischer Bild- & 3D-Viewer',
    tag: 'Release',
    changes: [
      'Mobile-First Dark-Mode-PWA im MrGoldsmitt-Design (#000000 Hintergrund, #D35400 / #F39C12 Akzente) mit schwarzem MediPics-Logo und Offline-App-Shell.',
      'Zero-Knowledge Ende-zu-Ende-Verschlüsselung (PBKDF2-SHA256 310.000 Iterationen + AES-256-GCM) mit Wiederherstellungsschlüssel: Dateinamen, Ordnernamen, DICOM-Metadaten und Bilddaten werden ausschließlich im Browser verschlüsselt.',
      'Cloudflare-Backend (Workers + D1 + R2) unter medipics.mrgoldsmitt.work mit strenger CSP, __Host-HttpOnly-Cookies, Fetch-Metadata-Schutz, Rate-Limiting und vollständiger Kontolöschung (DSGVO Art. 17).',
      'Hierarchische Ordnerverwaltung (erstellen, umbenennen, verschachtelt verschieben mit Zyklusschutz, rekursiv löschen) sowie paralleler Massenupload inkl. Ordner-Drop und Serien-Autogruppierung.',
      'DICOM- & DICOMDIR-Engine: unterstützt unkomprimierte (Implicit/Explicit VR, 8/16-bit), RLE-Lossless, JPEG-Lossless und JPEG-Baseline-Dateien — auch ohne Dateiendung (z. B. 63, 64, DICOMDIR).',
      'Interaktiver 2D-Canvas-Viewer mit Fensterung (WW/WL), medizinischen Presets, LUTs (Graustufen, Invertiert, Hot-Iron, PET, Bone-Gold), Zoom, Pan, Lupe, Strecken-/Winkel-/ROI-Messung in mm/mm² und PNG-Export.',
      'Synchronisierte 3-Ebenen-MPR-Ansicht (Axial / Koronal / Sagittal) mit interaktivem Fadenkreuz.',
      'WebGL2-3D-Volumen-Raymarching (MIP, AIP, Isosurface, X/Y/Z-Schnittflächen, Schwellenwert & Z-Skalierung) sowie STL- und OBJ-3D-Mesh-Viewer.',
      'Integriertes 3D-MRT-Kopf-Phantom zum sofortigen Testen aller 2D-, MPR- und 3D-Funktionen ohne Upload.',
    ],
  },
];
