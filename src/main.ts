import './styles/main.css';
import { APP_VERSION, CHANGELOG } from './version';
import { api, runConcurrentQueue } from './api/client';
import {
  decryptBlob,
  decryptJson,
  deriveAuthAndKek,
  deriveRecoveryCredentials,
  encryptBlob,
  encryptJson,
  generateRecoveryKey,
  generateVaultMasterKey,
  hashUsername,
  randomSalt,
  unwrapVaultKey,
  wrapVaultKey,
} from './crypto/e2ee';
import {
  buildVolumeFromSlices,
  detectFileKind,
  parseDicomDir,
  parseDicomFile,
  parseStandardImage,
  sortSeriesSlices,
  type ParsedDicomDir,
  type ParsedSlice,
  type Volume3D,
} from './dicom/dicomEngine';
import { generateBrainPhantomSeries } from './dicom/phantomGenerator';
import {
  collectSubtreeIds,
  formatBytes,
  getFolderBreadcrumbs,
  getFolderPathLabel,
  wouldCreateCycle,
  type FolderNode,
} from './state/folderUtils';
import { LUT_OPTIONS, WINDOW_PRESETS, type LutId } from './viewer/lut';
import { Viewer2D, type Viewer2DTool } from './viewer/viewer2d';
import { MprViewer } from './viewer/mprViewer';
import { Viewer3D, type MeshShadingMode, type VolumeRenderMode } from './viewer/viewer3d';

interface EncryptedFolderMeta {
  name: string;
}

interface EncryptedFileMeta {
  name: string;
  kind: 'dicom' | 'dicomdir' | 'stl' | 'obj' | 'image';
  mime?: string;
  modality?: string;
  seriesDescription?: string;
  seriesInstanceUid?: string;
  instanceNumber?: number | null;
  rows?: number;
  columns?: number;
  origSize?: number;
}

interface VaultFileItem {
  id: string;
  folderId: string | null;
  name: string;
  kind: 'dicom' | 'dicomdir' | 'stl' | 'obj' | 'image';
  sizeBytes: number;
  meta: EncryptedFileMeta;
  isCloud: boolean;
  localBuffer?: ArrayBuffer;
  parsedSlice?: ParsedSlice;
  parsedDicomDir?: ParsedDicomDir;
  createdAt: string;
}

type ViewMode = '2d' | 'mpr' | '3d';
type AuthMode = 'login' | 'register' | 'recover';

const desktopMq = window.matchMedia('(min-width: 1024px)');
const AUTO_LOCK_MS = 15 * 60 * 1000;

const state = {
  view: '2d' as ViewMode,
  isCloudUnlocked: false,
  hasCloudSession: false,
  vmk: null as CryptoKey | null,
  usernameDisplay: '',
  totalCloudBytes: 0,
  folders: [] as FolderNode[],
  files: [] as VaultFileItem[],
  currentFolderId: null as string | null,
  searchQuery: '',
  activeSeriesSlices: [] as ParsedSlice[],
  activeSliceIndex: 0,
  activeVolume: null as Volume3D | null,
  activeFileId: null as string | null,
  uploadAbort: null as AbortController | null,
  authMode: 'login' as AuthMode,
  folderEditId: null as string | null,
  confirmAction: null as ((password?: string) => Promise<void>) | null,
  autoLockTimer: 0 as number,
  activeDicomDir: null as ParsedDicomDir | null,
};

// DOM helper
function $(id: string): HTMLElement {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Element #${id} fehlt`);
  return el;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function toast(message: string, kind: 'info' | 'success' | 'error' = 'info'): void {
  const container = $('toast-container');
  const item = el('div', `toast ${kind}`, message);
  container.appendChild(item);
  window.setTimeout(() => item.remove(), 4200);
}

// Initialize Viewers
const viewer2d = new Viewer2D($('canvas-2d') as HTMLCanvasElement, {
  onStateChange(vs) {
    const wwInput = $('range-ww') as HTMLInputElement;
    const wlInput = $('range-wl') as HTMLInputElement;
    wwInput.value = String(Math.round(vs.windowWidth));
    wlInput.value = String(Math.round(vs.windowCenter));
    $('lbl-ww').textContent = String(Math.round(vs.windowWidth));
    $('lbl-wl').textContent = String(Math.round(vs.windowCenter));
    mprViewer.setWindow(vs.windowCenter, vs.windowWidth, vs.lut, vs.invert);
  },
  onReadout(r) {
    const target = $('cursor-readout');
    if (!r) {
      const s = state.activeSeriesSlices[state.activeSliceIndex];
      target.textContent = s ? `${s.filename} (${s.metadata.modality})` : 'Bereit — Dateien ablegen oder öffnen';
      return;
    }
    target.textContent = `X ${r.x}  Y ${r.y}  •  ${r.value}`;
  },
  onWheelSlice(delta) {
    if (state.activeSeriesSlices.length > 1) {
      setActiveSlice(state.activeSliceIndex + delta);
    }
  },
});

const mprViewer = new MprViewer({
  axial: $('canvas-mpr-axial') as HTMLCanvasElement,
  coronal: $('canvas-mpr-coronal') as HTMLCanvasElement,
  sagittal: $('canvas-mpr-sagittal') as HTMLCanvasElement,
});

let viewer3d: Viewer3D | null = null;
function ensureViewer3D(): Viewer3D {
  if (!viewer3d) {
    viewer3d = new Viewer3D($('container-3d'));
  }
  return viewer3d;
}

// Auto-lock timer
function resetAutoLock(): void {
  if (state.autoLockTimer) window.clearTimeout(state.autoLockTimer);
  if (state.isCloudUnlocked) {
    state.autoLockTimer = window.setTimeout(() => {
      lockVault();
      toast('Tresor nach 15 Minuten Inaktivität automatisch gesperrt.', 'info');
    }, AUTO_LOCK_MS);
  }
}

for (const ev of ['pointerdown', 'keydown', 'wheel']) {
  window.addEventListener(ev, resetAutoLock, { passive: true });
}

// Populate static UI options
function initStaticUi(): void {
  $('header-version').textContent = `v${APP_VERSION}`;
  $('sidebar-version').textContent = `MediPics v${APP_VERSION}`;

  const lutSelect = $('select-lut') as HTMLSelectElement;
  for (const opt of LUT_OPTIONS) {
    const o = el('option', undefined, opt.label);
    o.value = opt.id;
    lutSelect.appendChild(o);
  }

  const presetWrap = $('window-presets');
  for (const preset of WINDOW_PRESETS) {
    const btn = el('button', 'preset-pill', preset.label);
    btn.type = 'button';
    btn.addEventListener('click', () => {
      const slice = state.activeSeriesSlices[state.activeSliceIndex];
      const wc = preset.wc ?? slice?.metadata.windowCenter ?? 128;
      const ww = preset.ww ?? slice?.metadata.windowWidth ?? 256;
      viewer2d.setState({ windowCenter: wc, windowWidth: ww });
      presetWrap.querySelectorAll('.preset-pill').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
    });
    presetWrap.appendChild(btn);
  }

  // Render Changelog in modal
  const cl = $('changelog-list');
  cl.replaceChildren();
  for (const entry of CHANGELOG) {
    const card = el('article', 'changelog-entry');
    const head = el('div', 'changelog-head');
    head.appendChild(el('span', 'changelog-ver', `Version ${entry.version}`));
    head.appendChild(el('span', 'changelog-badge', entry.tag));
    card.appendChild(head);
    card.appendChild(el('div', 'changelog-date', `${entry.date} • ${entry.title}`));
    const ul = el('ul', 'changelog-list');
    for (const item of entry.changes) {
      ul.appendChild(el('li', undefined, item));
    }
    card.appendChild(ul);
    cl.appendChild(card);
  }

  // Fallback for <dialog closedby="any"> in browsers without native closedBy (Safari)
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    const outside = (e: PointerEvent, dlg: HTMLDialogElement) => {
      const r = dlg.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    document.querySelectorAll<HTMLDialogElement>('dialog[closedby="any"]').forEach((dlg) => {
      let pressedOutside = false;
      dlg.addEventListener('pointerdown', (e) => {
        pressedOutside = outside(e, dlg);
      });
      dlg.addEventListener('pointerup', (e) => {
        if (pressedOutside && outside(e, dlg)) dlg.close();
      });
    });
  }

  // Reset dialog returnValue on close (Modern Web Guidance)
  document.querySelectorAll<HTMLDialogElement>('dialog').forEach((dlg) => {
    dlg.addEventListener('close', () => {
      dlg.returnValue = '';
    });
  });

  $('sidebar-version').addEventListener('click', () => {
    ($('dialog-changelog') as HTMLDialogElement).showModal();
  });

  // Close buttons for dialogs
  document.querySelectorAll<HTMLButtonElement>('[data-close-dialog]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const dlgId = btn.dataset.closeDialog;
      if (dlgId) (document.getElementById(dlgId) as HTMLDialogElement)?.close();
    });
  });
}

// Sidebar Drawer (Responsive: docked on desktop, modal slide-over on mobile)
const sidebar = $('app-sidebar');
const sidebarBackdrop = $('sidebar-backdrop');
const sidebarToggle = $('btn-sidebar-toggle');
const viewerMain = $('viewer-main');

function openSidebar(): void {
  if (desktopMq.matches) return;
  sidebar.classList.add('open');
  sidebarBackdrop.classList.add('open');
  sidebar.setAttribute('role', 'dialog');
  sidebar.setAttribute('aria-modal', 'true');
  viewerMain.inert = true;
  sidebarToggle.setAttribute('aria-expanded', 'true');
}

function closeSidebar(): void {
  sidebar.classList.remove('open');
  sidebarBackdrop.classList.remove('open');
  sidebar.removeAttribute('role');
  sidebar.removeAttribute('aria-modal');
  viewerMain.inert = false;
  sidebarToggle.setAttribute('aria-expanded', 'false');
}

sidebarToggle.addEventListener('click', () => {
  if (sidebar.classList.contains('open')) closeSidebar();
  else openSidebar();
});
sidebarBackdrop.addEventListener('click', closeSidebar);
desktopMq.addEventListener('change', () => {
  if (desktopMq.matches) closeSidebar();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && sidebar.classList.contains('open')) {
    closeSidebar();
    sidebarToggle.focus();
  }
});

// Fluid fingertip-tracked edge swipe gesture for mobile drawer
(() => {
  const EDGE_ZONE_PX = 32;
  const INTENT_LOCK_PX = 6;
  const SNAP_OPEN_RATIO = 0.38;
  const VELOCITY_THRESHOLD = 0.35; // px/ms

  let tracking = false;
  let dragging = false;
  let startX = 0;
  let startY = 0;
  let startOpen = false;
  let lastX = 0;
  let lastTime = 0;
  let velocity = 0;
  let currentProgress = 0;
  let drawerWidth = 300;

  const isDialogOpen = () => Boolean(document.querySelector('dialog[open]'));

  const isInteractiveControl = (target: EventTarget | null) => {
    if (!(target instanceof Element)) return false;
    return Boolean(target.closest('input[type="range"], select, textarea'));
  };

  const applyDragProgress = (progress: number) => {
    const p = Math.max(0, Math.min(1, progress));
    currentProgress = p;
    sidebar.style.transform = `translate3d(${(p - 1) * 100}%, 0, 0)`;
    sidebarBackdrop.style.opacity = String(p);
  };

  const clearDragStyles = () => {
    sidebar.classList.remove('is-dragging');
    sidebarBackdrop.classList.remove('is-dragging');
    sidebar.style.transform = '';
    sidebarBackdrop.style.opacity = '';
  };

  document.addEventListener(
    'touchstart',
    (e) => {
      if (desktopMq.matches || e.touches.length !== 1 || isDialogOpen()) return;
      const touch = e.touches[0];
      const isOpen = sidebar.classList.contains('open');

      if (!isOpen) {
        if (touch.clientX > EDGE_ZONE_PX) return;
      } else {
        if (isInteractiveControl(e.target)) return;
      }

      tracking = true;
      dragging = false;
      startOpen = isOpen;
      startX = touch.clientX;
      startY = touch.clientY;
      lastX = touch.clientX;
      lastTime = performance.now();
      velocity = 0;
      drawerWidth = Math.max(1, sidebar.getBoundingClientRect().width);
      currentProgress = isOpen ? 1 : 0;
    },
    { passive: true, capture: true }
  );

  document.addEventListener(
    'touchmove',
    (e) => {
      if (!tracking || e.touches.length !== 1) return;
      const touch = e.touches[0];
      const dx = touch.clientX - startX;
      const dy = touch.clientY - startY;

      if (!dragging) {
        if (Math.abs(dx) < INTENT_LOCK_PX && Math.abs(dy) < INTENT_LOCK_PX) return;
        // Cancel if user intends vertical scrolling or wrong horizontal direction
        if (Math.abs(dy) > Math.abs(dx) || (!startOpen && dx <= 0) || (startOpen && dx >= 0)) {
          tracking = false;
          return;
        }
        dragging = true;
        sidebar.classList.add('is-dragging');
        sidebarBackdrop.classList.add('is-dragging');
      }

      if (e.cancelable) e.preventDefault();

      const now = performance.now();
      const dt = Math.max(1, now - lastTime);
      velocity = (touch.clientX - lastX) / dt;
      lastX = touch.clientX;
      lastTime = now;

      const base = startOpen ? drawerWidth : 0;
      applyDragProgress((base + dx) / drawerWidth);
    },
    { passive: false, capture: true }
  );

  const finishGesture = () => {
    if (!tracking) return;
    const wasDragging = dragging;
    tracking = false;
    dragging = false;
    if (!wasDragging) return;

    clearDragStyles();

    const shouldOpen =
      velocity > VELOCITY_THRESHOLD
        ? true
        : velocity < -VELOCITY_THRESHOLD
          ? false
          : currentProgress >= SNAP_OPEN_RATIO;

    if (shouldOpen) openSidebar();
    else closeSidebar();
  };

  document.addEventListener('touchend', finishGesture, { passive: true, capture: true });
  document.addEventListener('touchcancel', finishGesture, { passive: true, capture: true });
})();

// Sidebar Tabs
document.querySelectorAll<HTMLButtonElement>('.sidebar-tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    const key = tab.dataset.tab;
    document.querySelectorAll('.sidebar-tab').forEach((t) => {
      const active = t === tab;
      t.classList.toggle('active', active);
      t.setAttribute('aria-selected', String(active));
    });
    document.querySelectorAll('.tab-panel').forEach((p) => {
      p.classList.toggle('active', p.id === `panel-${key}`);
    });
  });
});

// View Mode Switcher (2D / MPR / 3D)
function setViewMode(mode: ViewMode): void {
  state.view = mode;
  document.querySelectorAll<HTMLButtonElement>('.mode-btn').forEach((btn) => {
    const active = btn.dataset.view === mode;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  $('pane-2d').classList.toggle('active', mode === '2d');
  $('pane-mpr').classList.toggle('active', mode === 'mpr');
  $('pane-3d').classList.toggle('active', mode === '3d');

  if (mode === '2d') {
    viewer2d.resize();
  } else if (mode === 'mpr') {
    if (!state.activeVolume && state.activeSeriesSlices.length > 0) {
      state.activeVolume = buildVolumeFromSlices(state.activeSeriesSlices);
    }
    if (state.activeVolume) {
      mprViewer.setVolume(state.activeVolume);
      const vs = viewer2d.getState();
      mprViewer.setWindow(vs.windowCenter, vs.windowWidth, vs.lut, vs.invert);
    } else {
      toast('Für MPR wird mindestens eine DICOM-Schicht benötigt.', 'info');
    }
  } else if (mode === '3d') {
    const v3 = ensureViewer3D();
    v3.resize();
    if (state.activeFileId) {
      const activeFile = state.files.find((f) => f.id === state.activeFileId);
      if (activeFile && (activeFile.kind === 'stl' || activeFile.kind === 'obj')) {
        return; // mesh already loaded
      }
    }
    if (!state.activeVolume && state.activeSeriesSlices.length > 0) {
      state.activeVolume = buildVolumeFromSlices(state.activeSeriesSlices);
    }
    if (state.activeVolume) {
      const ok = v3.loadVolume(state.activeVolume);
      if (!ok) {
        toast('Dein Browser unterstützt kein WebGL2-3D-Volumen-Rendering.', 'error');
      }
    }
  }
}

document.querySelectorAll<HTMLButtonElement>('.mode-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const mode = btn.dataset.view as ViewMode;
    setViewMode(mode);
  });
});

// Active Slice & Empty State
function updateEmptyState(): void {
  const hasContent = state.activeSeriesSlices.length > 0 || state.view === '3d';
  $('empty-state').classList.toggle('hidden', hasContent);
}

function setActiveSlice(index: number): void {
  const count = state.activeSeriesSlices.length;
  const scrubber = $('slice-scrubber') as HTMLInputElement;
  if (count === 0) {
    state.activeSliceIndex = 0;
    scrubber.disabled = true;
    scrubber.max = '0';
    scrubber.value = '0';
    $('slice-counter').textContent = '0 / 0';
    viewer2d.setSlice(null);
    updateEmptyState();
    return;
  }

  const clamped = Math.max(0, Math.min(count - 1, index));
  state.activeSliceIndex = clamped;
  const slice = state.activeSeriesSlices[clamped];
  scrubber.disabled = count <= 1;
  scrubber.max = String(count - 1);
  scrubber.value = String(clamped);
  $('slice-counter').textContent = `${clamped + 1} / ${count}`;
  $('cursor-readout').textContent = `${slice.filename} (${slice.metadata.modality})`;

  viewer2d.setSlice(slice, count > 1 && clamped > 0);
  updateEmptyState();
}

function loadSeriesIntoViewer(slices: ParsedSlice[], initialIndex = 0): void {
  const sorted = sortSeriesSlices(slices);
  state.activeSeriesSlices = sorted;
  state.activeVolume = buildVolumeFromSlices(sorted);
  setActiveSlice(initialIndex);

  if (state.view === 'mpr' && state.activeVolume) {
    mprViewer.setVolume(state.activeVolume);
  } else if (state.view === '3d' && state.activeVolume) {
    ensureViewer3D().loadVolume(state.activeVolume);
  }
}

// Vault UI State Update
function updateVaultUi(): void {
  const pill = $('btn-vault-status');
  const label = $('vault-pill-label');
  const badge = $('storage-mode-badge');

  if (state.isCloudUnlocked) {
    pill.classList.add('unlocked');
    label.textContent = state.usernameDisplay || 'Tresor';
    badge.textContent = 'E2EE Cloud';
    $('vault-logged-out').classList.add('hidden');
    $('vault-logged-in').classList.remove('hidden');
    $('vault-user-label').textContent = state.usernameDisplay || 'Angemeldet';
    $('vault-usage-label').textContent = formatBytes(state.totalCloudBytes);
  } else {
    pill.classList.remove('unlocked');
    label.textContent = state.hasCloudSession ? 'Gesperrt' : 'Lokal';
    badge.textContent = 'Lokal';
    $('vault-logged-out').classList.remove('hidden');
    $('vault-logged-in').classList.add('hidden');
  }
}

function lockVault(): void {
  state.isCloudUnlocked = false;
  state.vmk = null;
  state.folders = [];
  state.files = [];
  state.currentFolderId = null;
  state.activeSeriesSlices = [];
  state.activeVolume = null;
  setActiveSlice(0);
  renderFolderTree();
  updateVaultUi();
}

// Decrypt and sync cloud vault tree
async function syncCloudVault(): Promise<void> {
  if (!state.vmk) return;
  const tree = await api.getTree();
  state.totalCloudBytes = tree.totalBytes;

  const decryptedFolders: FolderNode[] = [];
  for (const dto of tree.folders) {
    try {
      const meta = await decryptJson<EncryptedFolderMeta>(dto.encMeta, state.vmk);
      decryptedFolders.push({
        id: dto.id,
        name: meta.name || 'Ordner',
        parentId: dto.parentId,
        sortOrder: dto.sortOrder,
        createdAt: dto.createdAt,
        updatedAt: dto.updatedAt,
      });
    } catch {
      decryptedFolders.push({
        id: dto.id,
        name: 'Verschlüsselter Ordner',
        parentId: dto.parentId,
        sortOrder: dto.sortOrder,
        createdAt: dto.createdAt,
        updatedAt: dto.updatedAt,
      });
    }
  }

  const decryptedFiles: VaultFileItem[] = [];
  for (const dto of tree.files) {
    try {
      const meta = await decryptJson<EncryptedFileMeta>(dto.encMeta, state.vmk);
      decryptedFiles.push({
        id: dto.id,
        folderId: dto.folderId,
        name: meta.name || 'Datei',
        kind: meta.kind || 'dicom',
        sizeBytes: dto.sizeBytes,
        meta,
        isCloud: true,
        createdAt: dto.createdAt,
      });
    } catch {
      decryptedFiles.push({
        id: dto.id,
        folderId: dto.folderId,
        name: 'Verschlüsselte Datei',
        kind: 'dicom',
        sizeBytes: dto.sizeBytes,
        meta: { name: 'Verschlüsselte Datei', kind: 'dicom' },
        isCloud: true,
        createdAt: dto.createdAt,
      });
    }
  }

  state.folders = decryptedFolders;
  state.files = decryptedFiles;
  renderFolderTree();
  updateVaultUi();
}

// Render Folder Breadcrumbs, Subfolders, and Files
function renderFolderTree(): void {
  const bcWrap = $('folder-breadcrumbs');
  bcWrap.replaceChildren();
  const rootBtn = el('button', `crumb-btn ${state.currentFolderId === null ? 'current' : ''}`, 'Stamm');
  rootBtn.type = 'button';
  rootBtn.addEventListener('click', () => {
    state.currentFolderId = null;
    renderFolderTree();
  });
  bcWrap.appendChild(rootBtn);

  const crumbs = getFolderBreadcrumbs(state.folders, state.currentFolderId);
  for (const crumb of crumbs) {
    bcWrap.appendChild(el('span', undefined, '/'));
    const btn = el(
      'button',
      `crumb-btn ${crumb.id === state.currentFolderId ? 'current' : ''}`,
      crumb.name
    );
    btn.type = 'button';
    btn.addEventListener('click', () => {
      state.currentFolderId = crumb.id;
      renderFolderTree();
    });
    bcWrap.appendChild(btn);
  }

  const q = state.searchQuery.trim().toLowerCase();
  const folderList = $('folder-list');
  folderList.replaceChildren();
  const visibleFolders = q
    ? state.folders.filter((f) => f.name.toLowerCase().includes(q))
    : state.folders.filter((f) => f.parentId === state.currentFolderId);

  if (visibleFolders.length === 0) {
    folderList.appendChild(el('li', 'empty-hint', q ? 'Keine passenden Ordner' : 'Keine Unterordner'));
  } else {
    for (const folder of visibleFolders) {
      const li = el('li', 'tree-item');
      const mainBtn = el('button', 'tree-item-main');
      mainBtn.type = 'button';
      mainBtn.appendChild(el('span', undefined, '📁'));
      mainBtn.appendChild(el('span', 'tree-item-name', folder.name));
      mainBtn.addEventListener('click', () => {
        state.currentFolderId = folder.id;
        renderFolderTree();
      });

      const actions = el('div', 'tree-actions');
      const editBtn = el('button', 'tiny-btn', '✎');
      editBtn.type = 'button';
      editBtn.title = 'Umbenennen / Verschieben';
      editBtn.setAttribute('aria-label', `Ordner ${folder.name} bearbeiten`);
      editBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openFolderDialog(folder);
      });

      const delBtn = el('button', 'tiny-btn danger', '🗑');
      delBtn.type = 'button';
      delBtn.title = 'Ordner löschen';
      delBtn.setAttribute('aria-label', `Ordner ${folder.name} löschen`);
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        confirmDeleteFolder(folder);
      });

      actions.appendChild(editBtn);
      actions.appendChild(delBtn);
      li.appendChild(mainBtn);
      li.appendChild(actions);
      folderList.appendChild(li);
    }
  }

  const fileList = $('file-list');
  fileList.replaceChildren();
  const visibleFiles = q
    ? state.files.filter(
        (f) =>
          f.name.toLowerCase().includes(q) ||
          (f.meta.modality || '').toLowerCase().includes(q)
      )
    : state.files.filter((f) => f.folderId === state.currentFolderId);

  $('file-count-label').textContent = String(visibleFiles.length);

  if (visibleFiles.length === 0) {
    fileList.appendChild(el('li', 'empty-hint', 'Keine Dateien in diesem Ordner'));
  } else {
    for (const file of visibleFiles) {
      const li = el('li', `tree-item ${file.id === state.activeFileId ? 'selected' : ''}`);
      const mainBtn = el('button', 'tree-item-main');
      mainBtn.type = 'button';
      const icon =
        file.kind === 'stl' || file.kind === 'obj'
          ? '🧊'
          : file.kind === 'dicomdir'
            ? '📑'
            : file.kind === 'image'
              ? '🖼'
              : '🩻';
      mainBtn.appendChild(el('span', undefined, icon));
      mainBtn.appendChild(el('span', 'tree-item-name', file.name));
      mainBtn.appendChild(el('span', 'tree-item-meta', formatBytes(file.sizeBytes)));
      mainBtn.addEventListener('click', () => {
        void openVaultFile(file);
        if (!desktopMq.matches) closeSidebar();
      });

      const actions = el('div', 'tree-actions');
      const delBtn = el('button', 'tiny-btn danger', '🗑');
      delBtn.type = 'button';
      delBtn.title = 'Datei löschen';
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        confirmDeleteFile(file);
      });
      actions.appendChild(delBtn);

      li.appendChild(mainBtn);
      li.appendChild(actions);
      fileList.appendChild(li);
    }
  }
}

// Create / Edit / Move Folder Dialog
function openFolderDialog(editFolder?: FolderNode): void {
  state.folderEditId = editFolder?.id || null;
  $('folder-dialog-title').textContent = editFolder ? 'Ordner bearbeiten' : 'Neuer Ordner';
  const nameInput = $('folder-name-input') as HTMLInputElement;
  nameInput.value = editFolder?.name || '';
  $('folder-error').textContent = '';

  const select = $('folder-parent-select') as HTMLSelectElement;
  select.replaceChildren();
  const rootOpt = el('option', undefined, 'Stammverzeichnis (/)');
  rootOpt.value = '';
  select.appendChild(rootOpt);

  for (const f of state.folders) {
    if (editFolder && wouldCreateCycle(state.folders, editFolder.id, f.id)) continue;
    const opt = el('option', undefined, getFolderPathLabel(state.folders, f.id));
    opt.value = f.id;
    select.appendChild(opt);
  }
  select.value = editFolder ? editFolder.parentId || '' : state.currentFolderId || '';
  ($('dialog-folder') as HTMLDialogElement).showModal();
}

$('folder-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = ($('folder-name-input') as HTMLInputElement).value.trim();
  const parentVal = ($('folder-parent-select') as HTMLSelectElement).value;
  const parentId = parentVal === '' ? null : parentVal;
  if (!name) {
    $('folder-error').textContent = 'Bitte einen Ordnernamen eingeben.';
    return;
  }

  try {
    if (state.folderEditId) {
      if (wouldCreateCycle(state.folders, state.folderEditId, parentId)) {
        $('folder-error').textContent = 'Ordner kann nicht in einen eigenen Unterordner verschoben werden.';
        return;
      }
      if (state.isCloudUnlocked && state.vmk) {
        const encMeta = await encryptJson({ name } satisfies EncryptedFolderMeta, state.vmk);
        await api.updateFolder(state.folderEditId, { parentId, encMeta });
      }
      const target = state.folders.find((f) => f.id === state.folderEditId);
      if (target) {
        target.name = name;
        target.parentId = parentId;
      }
      toast('Ordner aktualisiert.', 'success');
    } else {
      await ensureCreateFolder(name, parentId);
      toast(`Ordner „${name}“ erstellt.`, 'success');
    }
    ($('dialog-folder') as HTMLDialogElement).close();
    renderFolderTree();
  } catch (err) {
    $('folder-error').textContent = err instanceof Error ? err.message : String(err);
  }
});

async function ensureCreateFolder(name: string, parentId: string | null): Promise<FolderNode> {
  if (state.isCloudUnlocked && state.vmk) {
    const encMeta = await encryptJson({ name } satisfies EncryptedFolderMeta, state.vmk);
    const dto = await api.createFolder({ parentId, encMeta });
    const node: FolderNode = {
      id: dto.id,
      name,
      parentId: dto.parentId,
      sortOrder: dto.sortOrder,
      createdAt: dto.createdAt,
      updatedAt: dto.updatedAt,
    };
    state.folders.push(node);
    return node;
  }
  const now = new Date().toISOString();
  const node: FolderNode = {
    id: crypto.randomUUID(),
    name,
    parentId,
    sortOrder: 0,
    createdAt: now,
    updatedAt: now,
  };
  state.folders.push(node);
  return node;
}

// Confirm Dialog helper
function showConfirm(
  title: string,
  message: string,
  requirePassword: boolean,
  action: (password?: string) => Promise<void>
): void {
  $('confirm-title').textContent = title;
  $('confirm-message').textContent = message;
  $('confirm-extra-wrap').classList.toggle('hidden', !requirePassword);
  ($('confirm-password') as HTMLInputElement).value = '';
  state.confirmAction = action;
  ($('dialog-confirm') as HTMLDialogElement).showModal();
}

$('btn-confirm-ok').addEventListener('click', async () => {
  const action = state.confirmAction;
  if (!action) return;
  const pw = ($('confirm-password') as HTMLInputElement).value;
  try {
    await action(pw);
    ($('dialog-confirm') as HTMLDialogElement).close();
  } catch (err) {
    toast(err instanceof Error ? err.message : String(err), 'error');
  }
});

function confirmDeleteFolder(folder: FolderNode): void {
  const subtree = collectSubtreeIds(state.folders, folder.id);
  const fileCount = state.files.filter((f) => f.folderId && subtree.includes(f.folderId)).length;
  showConfirm(
    'Ordner löschen',
    `„${folder.name}“ inkl. ${subtree.length - 1} Unterordner(n) und ${fileCount} Datei(en) wirklich endgültig löschen?`,
    false,
    async () => {
      if (state.isCloudUnlocked) {
        await api.deleteFolder(folder.id);
      }
      const idSet = new Set(subtree);
      state.folders = state.folders.filter((f) => !idSet.has(f.id));
      state.files = state.files.filter((f) => !f.folderId || !idSet.has(f.folderId));
      if (state.currentFolderId && idSet.has(state.currentFolderId)) {
        state.currentFolderId = folder.parentId;
      }
      renderFolderTree();
      toast('Ordner gelöscht.', 'success');
    }
  );
}

function confirmDeleteFile(file: VaultFileItem): void {
  showConfirm('Datei löschen', `„${file.name}“ wirklich endgültig löschen?`, false, async () => {
    if (state.isCloudUnlocked && file.isCloud) {
      await api.deleteFile(file.id);
    }
    state.files = state.files.filter((f) => f.id !== file.id);
    state.activeSeriesSlices = state.activeSeriesSlices.filter((s) => s.id !== file.id);
    if (state.activeFileId === file.id) {
      state.activeFileId = null;
      setActiveSlice(0);
    }
    renderFolderTree();
    toast('Datei gelöscht.', 'success');
  });
}

// Opening a File (local or cloud encrypted)
async function getDecryptedBuffer(file: VaultFileItem): Promise<ArrayBuffer> {
  if (file.localBuffer) return file.localBuffer;
  if (!state.vmk) throw new Error('Tresor ist gesperrt.');
  const encBuf = await api.downloadEncryptedBlob(file.id);
  const decBuf = await decryptBlob(encBuf, state.vmk);
  file.localBuffer = decBuf; // keep in memory while unlocked for fast scrubbing
  return decBuf;
}

async function openVaultFile(file: VaultFileItem): Promise<void> {
  state.activeFileId = file.id;
  try {
    if (file.kind === 'dicomdir') {
      const dd = file.parsedDicomDir || parseDicomDir(await getDecryptedBuffer(file), file.name);
      file.parsedDicomDir = dd;
      showDicomDirDialog(dd);
      return;
    }

    if (file.kind === 'stl' || file.kind === 'obj') {
      const buf = await getDecryptedBuffer(file);
      setViewMode('3d');
      const stats = ensureViewer3D().loadMeshFromBuffer(buf, file.kind);
      $('mesh-stats-text').textContent = `${stats.triangles.toLocaleString('de-DE')} Dreiecke • ${stats.widthMm} × ${stats.heightMm} × ${stats.depthMm} mm`;
      $('empty-state').classList.add('hidden');
      renderFolderTree();
      return;
    }

    if (file.kind === 'image') {
      const slice =
        file.parsedSlice ||
        (await parseStandardImage(await getDecryptedBuffer(file), file.name, file.meta.mime || 'image/png', file.id));
      file.parsedSlice = slice;
      setViewMode('2d');
      loadSeriesIntoViewer([slice], 0);
      renderFolderTree();
      return;
    }

    // DICOM: load all DICOM files in the same folder as a stackable series
    const siblings = state.files.filter(
      (f) => f.folderId === file.folderId && f.kind === 'dicom'
    );
    const parsedSlices: ParsedSlice[] = [];
    for (const sib of siblings) {
      try {
        if (!sib.parsedSlice) {
          const buf = await getDecryptedBuffer(sib);
          sib.parsedSlice = await parseDicomFile(buf, sib.name, sib.id);
        }
        parsedSlices.push(sib.parsedSlice);
      } catch {
        // skip corrupt slice
      }
    }
    if (parsedSlices.length === 0) {
      throw new Error('Keine darstellbaren DICOM-Pixel gefunden.');
    }
    const sorted = sortSeriesSlices(parsedSlices);
    const idx = Math.max(0, sorted.findIndex((s) => s.id === file.id));
    loadSeriesIntoViewer(sorted, idx);
    if (state.view === '3d') {
      ensureViewer3D().loadVolume(state.activeVolume!);
    }
    renderFolderTree();
  } catch (err) {
    toast(err instanceof Error ? err.message : String(err), 'error');
  }
}

// Bulk Import & Massenupload Pipeline
async function ingestFiles(fileList: File[]): Promise<void> {
  if (fileList.length === 0) return;
  const autoGroup = ($('chk-auto-group') as HTMLInputElement).checked;
  const uploadBar = $('upload-bar');
  const fill = $('upload-bar-fill');
  const sub = $('upload-bar-sub');
  const title = $('upload-bar-title');

  const controller = new AbortController();
  state.uploadAbort = controller;
  uploadBar.classList.add('active');
  title.textContent = state.isCloudUnlocked
    ? 'Verschlüssele & lade in Tresor hoch…'
    : 'Lese & verarbeite Dateien…';
  fill.style.width = '0%';
  sub.textContent = `0 / ${fileList.length}`;

  let doneCount = 0;
  const folderCache = new Map<string, FolderNode>();
  let firstOpened: VaultFileItem | null = null;
  let dicomDirFound: ParsedDicomDir | null = null;

  const getOrCreateSeriesFolder = async (folderName: string): Promise<string | null> => {
    const key = `${state.currentFolderId || 'root'}::${folderName}`;
    if (folderCache.has(key)) return folderCache.get(key)!.id;
    const existing = state.folders.find(
      (f) => f.parentId === state.currentFolderId && f.name === folderName
    );
    if (existing) {
      folderCache.set(key, existing);
      return existing.id;
    }
    const created = await ensureCreateFolder(folderName, state.currentFolderId);
    folderCache.set(key, created);
    return created.id;
  };

  const result = await runConcurrentQueue(
    fileList,
    state.isCloudUnlocked ? 3 : 4,
    async (file) => {
      const buf = await file.arrayBuffer();
      const kind = detectFileKind(buf, file.name);
      if (kind === 'unknown') return;

      let targetFolderId = state.currentFolderId;
      let parsedSlice: ParsedSlice | undefined;
      let parsedDicomDir: ParsedDicomDir | undefined;
      const meta: EncryptedFileMeta = {
        name: file.name,
        kind,
        mime: file.type || undefined,
        origSize: buf.byteLength,
      };

      if (kind === 'dicomdir') {
        parsedDicomDir = parseDicomDir(buf, file.name);
        dicomDirFound = parsedDicomDir;
      } else if (kind === 'dicom') {
        parsedSlice = await parseDicomFile(buf, file.name);
        meta.modality = parsedSlice.metadata.modality;
        meta.seriesDescription = parsedSlice.metadata.seriesDescription;
        meta.seriesInstanceUid = parsedSlice.metadata.seriesInstanceUid;
        meta.instanceNumber = parsedSlice.metadata.instanceNumber;
        meta.rows = parsedSlice.metadata.rows;
        meta.columns = parsedSlice.metadata.columns;
        if (autoGroup && fileList.length > 1) {
          const groupLabel = `${parsedSlice.metadata.modality || 'DICOM'} – ${parsedSlice.metadata.seriesDescription || 'Serie'}`;
          targetFolderId = await getOrCreateSeriesFolder(groupLabel.slice(0, 64));
        }
      } else if (kind === 'image') {
        parsedSlice = await parseStandardImage(buf, file.name, file.type || 'image/png');
        meta.rows = parsedSlice.metadata.rows;
        meta.columns = parsedSlice.metadata.columns;
      }

      let createdItem: VaultFileItem;
      if (state.isCloudUnlocked && state.vmk) {
        const encMeta = await encryptJson(meta, state.vmk);
        const encBlob = await encryptBlob(buf, state.vmk);
        const dto = await api.uploadEncryptedFile(encBlob, encMeta, targetFolderId, controller.signal);
        createdItem = {
          id: dto.id,
          folderId: dto.folderId,
          name: file.name,
          kind: meta.kind,
          sizeBytes: dto.sizeBytes,
          meta,
          isCloud: true,
          localBuffer: buf,
          parsedSlice,
          parsedDicomDir,
          createdAt: dto.createdAt,
        };
        state.totalCloudBytes += dto.sizeBytes;
      } else {
        createdItem = {
          id: parsedSlice?.id || crypto.randomUUID(),
          folderId: targetFolderId,
          name: file.name,
          kind: meta.kind,
          sizeBytes: buf.byteLength,
          meta,
          isCloud: false,
          localBuffer: buf,
          parsedSlice,
          parsedDicomDir,
          createdAt: new Date().toISOString(),
        };
      }

      state.files.push(createdItem);
      if (!firstOpened && createdItem.kind !== 'dicomdir') {
        firstOpened = createdItem;
      }

      doneCount++;
      fill.style.width = `${Math.round((doneCount / fileList.length) * 100)}%`;
      sub.textContent = `${doneCount} / ${fileList.length} • ${file.name}`;
    },
    controller.signal
  );

  state.uploadAbort = null;
  uploadBar.classList.remove('active');
  renderFolderTree();
  updateVaultUi();

  if (result.failed.length > 0) {
    toast(`${result.succeeded} importiert, ${result.failed.length} übersprungen/fehlerhaft.`, 'error');
  } else {
    toast(`${result.succeeded} Datei(en) erfolgreich geladen.`, 'success');
  }

  if (firstOpened) {
    await openVaultFile(firstOpened);
  } else if (dicomDirFound) {
    showDicomDirDialog(dicomDirFound);
  }
}

$('btn-cancel-upload').addEventListener('click', () => {
  state.uploadAbort?.abort();
  $('upload-bar').classList.remove('active');
  toast('Upload abgebrochen.', 'info');
});

// Drag & Drop (supports nested folders via webkitGetAsEntry)
let dragDepth = 0;
async function readAllEntries(entry: FileSystemEntry): Promise<File[]> {
  if (entry.isFile) {
    return new Promise((resolve) => {
      (entry as FileSystemFileEntry).file(
        (f) => resolve([f]),
        () => resolve([])
      );
    });
  }
  if (entry.isDirectory) {
    const reader = (entry as FileSystemDirectoryEntry).createReader();
    const collected: File[] = [];
    const readBatch = (): Promise<void> =>
      new Promise((resolve) => {
        reader.readEntries(async (entries) => {
          if (entries.length === 0) return resolve();
          for (const sub of entries) {
            collected.push(...(await readAllEntries(sub)));
          }
          await readBatch();
          resolve();
        }, () => resolve());
      });
    await readBatch();
    return collected;
  }
  return [];
}

window.addEventListener('dragenter', (e) => {
  e.preventDefault();
  dragDepth++;
  $('drop-overlay').classList.add('active');
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('dragleave', (e) => {
  e.preventDefault();
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) $('drop-overlay').classList.remove('active');
});
window.addEventListener('drop', async (e) => {
  e.preventDefault();
  dragDepth = 0;
  $('drop-overlay').classList.remove('active');
  const items = e.dataTransfer?.items;
  if (items && items.length > 0) {
    const files: File[] = [];
    for (let i = 0; i < items.length; i++) {
      const entry = items[i].webkitGetAsEntry?.();
      if (entry) files.push(...(await readAllEntries(entry)));
      else {
        const f = items[i].getAsFile();
        if (f) files.push(f);
      }
    }
    await ingestFiles(files);
  } else if (e.dataTransfer?.files) {
    await ingestFiles(Array.from(e.dataTransfer.files));
  }
});

// File Pickers
const inputFiles = $('input-files') as HTMLInputElement;
const inputFolder = $('input-folder') as HTMLInputElement;
inputFiles.addEventListener('change', async () => {
  if (inputFiles.files) await ingestFiles(Array.from(inputFiles.files));
  inputFiles.value = '';
});
inputFolder.addEventListener('change', async () => {
  if (inputFolder.files) await ingestFiles(Array.from(inputFolder.files));
  inputFolder.value = '';
});

$('btn-pick-files').addEventListener('click', () => inputFiles.click());
$('btn-quick-upload').addEventListener('click', () => inputFiles.click());
$('btn-empty-open').addEventListener('click', () => inputFiles.click());
$('btn-pick-folder').addEventListener('click', () => inputFolder.click());

// Demo 3D Brain MRI Phantom
function loadPhantom(): void {
  const phantom = generateBrainPhantomSeries(32, 128);
  loadSeriesIntoViewer(phantom, 16);
  toast('3D-MRT Kopf-Phantom geladen (32 Schichten).', 'success');
  if (!desktopMq.matches) closeSidebar();
}
$('btn-load-phantom').addEventListener('click', loadPhantom);
$('btn-empty-phantom').addEventListener('click', loadPhantom);

// Folder Controls
$('btn-new-folder').addEventListener('click', () => openFolderDialog());
($('folder-search') as HTMLInputElement).addEventListener('input', (e) => {
  state.searchQuery = (e.target as HTMLInputElement).value;
  renderFolderTree();
});

// Scrubber Controls
($('slice-scrubber') as HTMLInputElement).addEventListener('input', (e) => {
  setActiveSlice(Number((e.target as HTMLInputElement).value));
});
$('btn-prev-slice').addEventListener('click', () => setActiveSlice(state.activeSliceIndex - 1));
$('btn-next-slice').addEventListener('click', () => setActiveSlice(state.activeSliceIndex + 1));

// 2D Tool Controls
document.querySelectorAll<HTMLButtonElement>('.tool-chip[data-tool]').forEach((chip) => {
  chip.addEventListener('click', () => {
    const tool = chip.dataset.tool as Viewer2DTool;
    viewer2d.setState({ tool });
    document.querySelectorAll('.tool-chip[data-tool]').forEach((c) => c.classList.remove('active'));
    chip.classList.add('active');
    if (state.view !== '2d') setViewMode('2d');
  });
});

$('btn-clear-measures').addEventListener('click', () => viewer2d.clearMeasurements());
$('btn-reset-view').addEventListener('click', () => viewer2d.resetView());

($('range-ww') as HTMLInputElement).addEventListener('input', (e) => {
  viewer2d.setState({ windowWidth: Number((e.target as HTMLInputElement).value) });
});
($('range-wl') as HTMLInputElement).addEventListener('input', (e) => {
  viewer2d.setState({ windowCenter: Number((e.target as HTMLInputElement).value) });
});
($('select-lut') as HTMLSelectElement).addEventListener('change', (e) => {
  viewer2d.setState({ lut: (e.target as HTMLSelectElement).value as LutId });
});
$('btn-invert').addEventListener('click', () => {
  viewer2d.setState({ invert: !viewer2d.getState().invert });
});
$('btn-toggle-hud').addEventListener('click', () => {
  viewer2d.setState({ showHud: !viewer2d.getState().showHud });
});
($('chk-show-pii') as HTMLInputElement).addEventListener('change', (e) => {
  viewer2d.setState({ showPii: (e.target as HTMLInputElement).checked });
});

$('btn-export-png').addEventListener('click', () => {
  const dataUrl = state.view === '3d' && viewer3d ? viewer3d.exportPng() : viewer2d.exportPng();
  const a = document.createElement('a');
  a.href = dataUrl;
  a.download = `medipics-snapshot-${Date.now()}.png`;
  a.click();
});

// 3D Controls
function bind3dSettings(): void {
  const apply = () => {
    const v3 = ensureViewer3D();
    const thr = Number(($('range-3d-thr') as HTMLInputElement).value);
    const opa = Number(($('range-3d-opa') as HTMLInputElement).value);
    const zScale = Number(($('range-3d-zscale') as HTMLInputElement).value);
    $('lbl-3d-thr').textContent = thr.toFixed(2);
    $('lbl-3d-opa').textContent = opa.toFixed(2);
    $('lbl-3d-zscale').textContent = zScale.toFixed(1);
    v3.updateSettings({
      mode: ($('select-3d-mode') as HTMLSelectElement).value as VolumeRenderMode,
      meshShading: ($('select-mesh-shading') as HTMLSelectElement).value as MeshShadingMode,
      threshold: thr,
      opacity: opa,
      zScale,
      clipX: Number(($('range-clip-x') as HTMLInputElement).value),
      clipY: Number(($('range-clip-y') as HTMLInputElement).value),
      clipZ: Number(($('range-clip-z') as HTMLInputElement).value),
    });
  };
  for (const id of [
    'select-3d-mode',
    'select-mesh-shading',
    'range-3d-thr',
    'range-3d-opa',
    'range-3d-zscale',
    'range-clip-x',
    'range-clip-y',
    'range-clip-z',
  ]) {
    $(id).addEventListener('input', apply);
    $(id).addEventListener('change', apply);
  }
  document.querySelectorAll<HTMLButtonElement>('[data-3d-quick]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const m = btn.dataset['3dQuick'] as VolumeRenderMode;
      ($('select-3d-mode') as HTMLSelectElement).value = m;
      document.querySelectorAll('[data-3d-quick]').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      apply();
    });
  });
  $('btn-3d-autorotate').addEventListener('click', () => {
    const v3 = ensureViewer3D();
    v3.updateSettings({ autoRotate: !v3.getSettings().autoRotate });
  });
  $('btn-3d-reset').addEventListener('click', () => ensureViewer3D().resetCamera());
}
bind3dSettings();

// DICOM Tag Inspector
function showTagsDialog(): void {
  const slice = state.activeSeriesSlices[state.activeSliceIndex];
  const tbody = $('tags-tbody');
  tbody.replaceChildren();
  if (!slice || slice.tags.length === 0) {
    const tr = el('tr');
    const td = el('td', undefined, 'Keine DICOM-Tags für die aktuelle Ansicht verfügbar.');
    td.colSpan = 4;
    tr.appendChild(td);
    tbody.appendChild(tr);
  } else {
    for (const tag of slice.tags) {
      const tr = el('tr');
      tr.appendChild(el('td', 'mono', tag.tag));
      tr.appendChild(el('td', undefined, tag.name));
      tr.appendChild(el('td', 'mono', tag.vr));
      tr.appendChild(el('td', 'mono', tag.value));
      tbody.appendChild(tr);
    }
  }
  ($('dialog-tags') as HTMLDialogElement).showModal();
}
$('btn-show-tags').addEventListener('click', showTagsDialog);
$('btn-bottom-tags').addEventListener('click', showTagsDialog);

// DICOMDIR Explorer Dialog
function showDicomDirDialog(dd: ParsedDicomDir): void {
  state.activeDicomDir = dd;
  const body = $('dicomdir-body');
  body.replaceChildren();
  body.appendChild(
    el(
      'p',
      undefined,
      `${dd.filename}: ${dd.studies.length} Studie(n), ${dd.totalSeries} Serie(n), ${dd.totalImages} Bild-Referenz(en)${dd.rawDataCount ? `, ${dd.rawDataCount} Rohdaten` : ''}.`
    )
  );
  body.appendChild(
    el(
      'div',
      'notice-box',
      'Tipp: Lade die dazugehörigen Schichtdateien (z. B. aus dem DICOM-Ordner) per Massenupload oder Drag-and-Drop hoch, um sie direkt in 2D, MPR und 3D zu öffnen.'
    )
  );

  for (const study of dd.studies) {
    const sec = el('div', 'panel-section');
    sec.appendChild(
      el('div', 'section-title', `${study.description} (${study.studyDate || '—'}) • ${study.patientMasked}`)
    );
    const table = el('table', 'data-table');
    const thead = el('thead');
    const hr = el('tr');
    hr.appendChild(el('th', undefined, '#'));
    hr.appendChild(el('th', undefined, 'Modalität'));
    hr.appendChild(el('th', undefined, 'Beschreibung'));
    hr.appendChild(el('th', undefined, 'Bilder'));
    thead.appendChild(hr);
    table.appendChild(thead);
    const tbody = el('tbody');
    for (const s of study.series) {
      const tr = el('tr');
      tr.appendChild(el('td', 'mono', s.seriesNumber));
      tr.appendChild(el('td', 'mono', s.modality));
      tr.appendChild(el('td', undefined, s.description));
      tr.appendChild(el('td', 'mono', String(s.images.length)));
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    sec.appendChild(table);
    body.appendChild(sec);
  }
  ($('dialog-dicomdir') as HTMLDialogElement).showModal();
}

// Legal / Datenschutz / Impressum Dialog
function showLegal(kind: string): void {
  const title = $('legal-title');
  const body = $('legal-body');
  body.replaceChildren();
  if (kind === 'impressum') {
    title.textContent = 'Impressum';
    body.appendChild(el('p', undefined, 'Sebastian Schmidt'));
    body.appendChild(el('p', undefined, 'Telegram: @MrGoldsmitt • GitHub: @mrgoldsmitt'));
  } else if (kind === 'datenschutz') {
    title.textContent = 'Datenschutzerklärung (DSGVO)';
    body.appendChild(
      el(
        'p',
        undefined,
        'MediPics nutzt ein Zero-Knowledge-Verschlüsselungskonzept: Alle hochgeladenen medizinischen Bilder, Dateinamen, Ordnernamen und DICOM-Metadaten werden ausschließlich im Browser mit AES-256-GCM verschlüsselt, bevor sie in Cloudflare R2/D1 gespeichert werden.'
      )
    );
    body.appendChild(
      el(
        'p',
        undefined,
        'Es werden keine externen Schriftarten, keine Tracking-Skripte und keine Drittanbieter-Cookies geladen. Es kommt ausschließlich ein technisch notwendiges __Host-HttpOnly Session-Cookie zum Einsatz.'
      )
    );
    body.appendChild(
      el(
        'p',
        undefined,
        'Recht auf Löschung (Art. 17 DSGVO): Im Reiter „Tresor“ kannst du dein Konto inkl. sämtlicher Datenbankeinträge und verschlüsselter R2-Objekte jederzeit unwiderruflich löschen.'
      )
    );
  } else {
    title.textContent = 'Medizinischer Hinweis';
    body.appendChild(
      el(
        'p',
        undefined,
        'MediPics ist ein privates Visualisierungs- und Archivierungswerkzeug und kein zertifiziertes Medizinprodukt im Sinne der EU-MDR. Es darf nicht für verbindliche medizinische Diagnosen oder Behandlungsentscheidungen verwendet werden.'
      )
    );
  }
  ($('dialog-legal') as HTMLDialogElement).showModal();
}

document.querySelectorAll<HTMLButtonElement>('[data-legal]').forEach((btn) => {
  btn.addEventListener('click', () => showLegal(btn.dataset.legal || 'disclaimer'));
});

// Authentication & E2EE Key Management Dialog
function setAuthMode(mode: AuthMode): void {
  state.authMode = mode;
  document.querySelectorAll<HTMLButtonElement>('.auth-tab').forEach((t) => {
    t.classList.toggle('active', t.dataset.authMode === mode);
  });
  $('auth-form').classList.remove('hidden');
  $('recovery-display').classList.add('hidden');
  $('auth-error').textContent = '';

  const pwConfirmWrap = $('auth-password-confirm-wrap');
  const recWrap = $('auth-recovery-wrap');
  const submitBtn = $('auth-submit-btn');

  if (mode === 'login') {
    pwConfirmWrap.classList.add('hidden');
    recWrap.classList.add('hidden');
    submitBtn.textContent = 'Tresor entsperren';
  } else if (mode === 'register') {
    pwConfirmWrap.classList.remove('hidden');
    recWrap.classList.add('hidden');
    submitBtn.textContent = 'Verschlüsselten Tresor erstellen';
  } else {
    pwConfirmWrap.classList.remove('hidden');
    recWrap.classList.remove('hidden');
    submitBtn.textContent = 'Passwort mit Recovery-Key zurücksetzen';
  }
}

document.querySelectorAll<HTMLButtonElement>('.auth-tab').forEach((tab) => {
  tab.addEventListener('click', () => setAuthMode(tab.dataset.authMode as AuthMode));
});

function openAuthDialog(): void {
  setAuthMode('login');
  ($('dialog-auth') as HTMLDialogElement).showModal();
}

$('btn-open-auth').addEventListener('click', openAuthDialog);
$('btn-empty-login').addEventListener('click', openAuthDialog);
$('btn-vault-status').addEventListener('click', () => {
  if (state.isCloudUnlocked) {
    document.querySelector<HTMLButtonElement>('.sidebar-tab[data-tab="vault"]')?.click();
    if (!desktopMq.matches) openSidebar();
  } else {
    openAuthDialog();
  }
});

$('auth-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = $('auth-error');
  errEl.textContent = '';
  const submitBtn = $('auth-submit-btn') as HTMLButtonElement;
  submitBtn.disabled = true;

  try {
    const username = ($('auth-username') as HTMLInputElement).value.trim();
    const password = ($('auth-password') as HTMLInputElement).value;
    const confirmPw = ($('auth-password-confirm') as HTMLInputElement).value;
    const recoveryKeyInput = ($('auth-recovery-key') as HTMLInputElement).value.trim();

    if (username.length < 3) throw new Error('Benutzername muss mindestens 3 Zeichen haben.');
    const usernameHash = await hashUsername(username);

    if (state.authMode === 'login') {
      const { authSalt, vaultSalt } = await api.challenge(usernameHash);
      const { authKeyHash, kek } = await deriveAuthAndKek(password, authSalt, vaultSalt);
      const session = await api.login(usernameHash, authKeyHash);
      const vmk = await unwrapVaultKey(session.wrappedVaultKey, kek);
      state.vmk = vmk;
      state.isCloudUnlocked = true;
      state.hasCloudSession = true;
      state.usernameDisplay = username;
      await syncCloudVault();
      resetAutoLock();
      ($('dialog-auth') as HTMLDialogElement).close();
      toast('Cloud-Tresor entsperrt.', 'success');
    } else if (state.authMode === 'register') {
      if (password.length < 10) throw new Error('Passwort muss mindestens 10 Zeichen lang sein.');
      if (password !== confirmPw) throw new Error('Die Passwörter stimmen nicht überein.');

      const authSalt = randomSalt(16);
      const vaultSalt = randomSalt(16);
      const { authKeyHash, kek } = await deriveAuthAndKek(password, authSalt, vaultSalt);
      const vmk = await generateVaultMasterKey();
      const wrappedVaultKey = await wrapVaultKey(vmk, kek);

      const recoveryKey = generateRecoveryKey();
      const { recoveryKeyHash, recoveryKek } = await deriveRecoveryCredentials(recoveryKey);
      const wrappedRecoveryKey = await wrapVaultKey(vmk, recoveryKek);
      const encProfile = await encryptJson({ displayName: username }, vmk);

      await api.register({
        usernameHash,
        authSalt,
        vaultSalt,
        authKeyHash,
        wrappedVaultKey,
        wrappedRecoveryKey,
        recoveryKeyHash,
        encProfile,
      });

      state.vmk = vmk;
      state.isCloudUnlocked = true;
      state.hasCloudSession = true;
      state.usernameDisplay = username;
      await syncCloudVault();
      resetAutoLock();

      $('auth-form').classList.add('hidden');
      $('recovery-key-value').textContent = recoveryKey;
      $('recovery-display').classList.remove('hidden');
    } else {
      if (password.length < 10) throw new Error('Neues Passwort muss mindestens 10 Zeichen lang sein.');
      if (password !== confirmPw) throw new Error('Die Passwörter stimmen nicht überein.');
      if (!recoveryKeyInput) throw new Error('Bitte Wiederherstellungsschlüssel eingeben.');

      const { recoveryKeyHash, recoveryKek } = await deriveRecoveryCredentials(recoveryKeyInput);
      const { wrappedRecoveryKey } = await api.recoverFetch(usernameHash, recoveryKeyHash);
      const vmk = await unwrapVaultKey(wrappedRecoveryKey, recoveryKek);

      const newAuthSalt = randomSalt(16);
      const newVaultSalt = randomSalt(16);
      const { authKeyHash: newAuthKeyHash, kek: newKek } = await deriveAuthAndKek(
        password,
        newAuthSalt,
        newVaultSalt
      );
      const newWrappedVaultKey = await wrapVaultKey(vmk, newKek);

      await api.recoverReset({
        usernameHash,
        recoveryKeyHash,
        newAuthSalt,
        newVaultSalt,
        newAuthKeyHash,
        newWrappedVaultKey,
      });

      state.vmk = vmk;
      state.isCloudUnlocked = true;
      state.hasCloudSession = true;
      state.usernameDisplay = username;
      await syncCloudVault();
      resetAutoLock();
      ($('dialog-auth') as HTMLDialogElement).close();
      toast('Passwort zurückgesetzt und Tresor entsperrt.', 'success');
    }
  } catch (err) {
    errEl.textContent = err instanceof Error ? err.message : String(err);
  } finally {
    submitBtn.disabled = false;
  }
});

$('btn-copy-recovery').addEventListener('click', async () => {
  const key = $('recovery-key-value').textContent || '';
  try {
    await navigator.clipboard.writeText(key);
    toast('Wiederherstellungsschlüssel kopiert.', 'success');
  } catch {
    toast('Kopieren fehlgeschlagen — bitte manuell markieren.', 'error');
  }
});

$('btn-recovery-done').addEventListener('click', () => {
  ($('dialog-auth') as HTMLDialogElement).close();
  toast('Tresor ist bereit.', 'success');
});

$('btn-vault-sync').addEventListener('click', async () => {
  try {
    await syncCloudVault();
    toast('Tresor synchronisiert.', 'success');
  } catch (err) {
    toast(err instanceof Error ? err.message : String(err), 'error');
  }
});

$('btn-vault-lock').addEventListener('click', () => {
  lockVault();
  toast('Tresor gesperrt (Schlüssel aus RAM entfernt).', 'info');
});

$('btn-vault-logout').addEventListener('click', async () => {
  try {
    await api.logout();
  } catch {
    // ignore
  }
  state.hasCloudSession = false;
  state.usernameDisplay = '';
  lockVault();
  toast('Erfolgreich abgemeldet.', 'info');
});

$('btn-vault-delete-account').addEventListener('click', () => {
  showConfirm(
    'Konto & alle Daten löschen',
    'Dies löscht dein Konto, alle Ordner und sämtliche verschlüsselten Bilder unwiderruflich aus Cloudflare D1 & R2 (DSGVO Art. 17).',
    true,
    async (password) => {
      if (!password) throw new Error('Bitte Passwort zur Bestätigung eingeben.');
      const usernameHash = await hashUsername(state.usernameDisplay);
      const { authSalt, vaultSalt } = await api.challenge(usernameHash);
      const { authKeyHash } = await deriveAuthAndKek(password, authSalt, vaultSalt);
      await api.deleteAccount(authKeyHash);
      state.hasCloudSession = false;
      state.usernameDisplay = '';
      lockVault();
      toast('Konto und alle gespeicherten Daten vollständig gelöscht.', 'success');
    }
  );
});

// Boot
async function boot(): Promise<void> {
  initStaticUi();
  renderFolderTree();
  updateVaultUi();

  // Check if an active HttpOnly session cookie exists
  try {
    await api.me();
    state.hasCloudSession = true;
    updateVaultUi();
  } catch {
    state.hasCloudSession = false;
  }

  // Register PWA Service Worker
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
}

void boot();
