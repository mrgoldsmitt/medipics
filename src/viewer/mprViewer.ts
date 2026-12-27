import type { Volume3D } from '../dicom/dicomEngine';
import { getLutTable, type LutId } from './lut';

type PlaneKey = 'axial' | 'coronal' | 'sagittal';

/**
 * Synchronized 3-Plane MPR (Multi-Planar Reconstruction) Viewer
 * Axial (XY), Coronal (XZ), Sagittal (YZ) with interactive orange crosshairs.
 */
export class MprViewer {
  private canvases: Record<PlaneKey, HTMLCanvasElement>;
  private volume: Volume3D | null = null;
  private cursor = { x: 0, y: 0, z: 0 };
  private windowCenter = 400;
  private windowWidth = 800;
  private lut: LutId = 'grayscale';
  private invert = false;
  private activePlane: PlaneKey | 'all' = 'all';

  constructor(canvases: Record<PlaneKey, HTMLCanvasElement>) {
    this.canvases = canvases;
    for (const plane of ['axial', 'coronal', 'sagittal'] as PlaneKey[]) {
      this.bindPlane(plane, canvases[plane]);
    }
  }

  public setVolume(volume: Volume3D | null): void {
    this.volume = volume;
    if (volume) {
      this.cursor = {
        x: Math.floor(volume.width / 2),
        y: Math.floor(volume.height / 2),
        z: Math.floor(volume.depth / 2),
      };
      this.windowCenter = volume.windowCenter;
      this.windowWidth = Math.max(1, volume.windowWidth);
    }
    this.renderAll();
  }

  public setWindow(wc: number, ww: number, lut: LutId, invert: boolean): void {
    this.windowCenter = wc;
    this.windowWidth = Math.max(1, ww);
    this.lut = lut;
    this.invert = invert;
    this.renderAll();
  }

  public setActivePlane(plane: PlaneKey | 'all'): void {
    this.activePlane = plane;
    this.renderAll();
  }

  public renderAll(): void {
    if (!this.volume) return;
    if (this.activePlane === 'all' || this.activePlane === 'axial') this.renderPlane('axial');
    if (this.activePlane === 'all' || this.activePlane === 'coronal') this.renderPlane('coronal');
    if (this.activePlane === 'all' || this.activePlane === 'sagittal') this.renderPlane('sagittal');
  }

  private renderPlane(plane: PlaneKey): void {
    const vol = this.volume;
    if (!vol) return;
    const canvas = this.canvases[plane];
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const { width: W, height: H, depth: D, data, spacingX, spacingY, spacingZ } = vol;
    let imgW = W;
    let imgH = H;
    let aspX = spacingX;
    let aspY = spacingY;

    if (plane === 'coronal') {
      imgW = W;
      imgH = D;
      aspX = spacingX;
      aspY = spacingZ;
    } else if (plane === 'sagittal') {
      imgW = H;
      imgH = D;
      aspX = spacingY;
      aspY = spacingZ;
    }

    const imgData = ctx.createImageData(imgW, imgH);
    const dst = imgData.data;
    const lut = getLutTable(this.lut);
    const min = this.windowCenter - this.windowWidth / 2;
    const invW = 255 / Math.max(1e-5, this.windowWidth);

    const sliceSize = W * H;
    for (let py = 0; py < imgH; py++) {
      for (let px = 0; px < imgW; px++) {
        let val = 0;
        if (plane === 'axial') {
          val = data[this.cursor.z * sliceSize + py * W + px];
        } else if (plane === 'coronal') {
          const z = D - 1 - py;
          val = data[z * sliceSize + this.cursor.y * W + px];
        } else {
          const z = D - 1 - py;
          val = data[z * sliceSize + px * W + this.cursor.x];
        }

        let idx = Math.round((val - min) * invW);
        if (idx < 0) idx = 0;
        else if (idx > 255) idx = 255;
        if (this.invert) idx = 255 - idx;
        const p = (py * imgW + px) * 4;
        dst[p] = lut[idx * 3];
        dst[p + 1] = lut[idx * 3 + 1];
        dst[p + 2] = lut[idx * 3 + 2];
        dst[p + 3] = 255;
      }
    }

    const parent = canvas.parentElement;
    const cw = Math.max(120, parent?.clientWidth || 300);
    const ch = Math.max(120, parent?.clientHeight || 300);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.floor(cw * dpr);
    canvas.height = Math.floor(ch * dpr);
    canvas.style.width = `${cw}px`;
    canvas.style.height = `${ch}px`;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, cw, ch);

    const physW = imgW * aspX;
    const physH = imgH * aspY;
    const scale = Math.min(cw / physW, ch / physH) * 0.94;
    const drawW = physW * scale;
    const drawH = physH * scale;
    const drawX = (cw - drawW) / 2;
    const drawY = (ch - drawH) / 2;

    const off = document.createElement('canvas');
    off.width = imgW;
    off.height = imgH;
    off.getContext('2d')?.putImageData(imgData, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(off, drawX, drawY, drawW, drawH);

    // Draw interactive orange crosshair
    let chX = 0.5;
    let chY = 0.5;
    if (plane === 'axial') {
      chX = (this.cursor.x + 0.5) / W;
      chY = (this.cursor.y + 0.5) / H;
    } else if (plane === 'coronal') {
      chX = (this.cursor.x + 0.5) / W;
      chY = (D - 1 - this.cursor.z + 0.5) / D;
    } else {
      chX = (this.cursor.y + 0.5) / H;
      chY = (D - 1 - this.cursor.z + 0.5) / D;
    }

    const xPx = drawX + chX * drawW;
    const yPx = drawY + chY * drawH;
    ctx.save();
    ctx.strokeStyle = 'rgba(243, 156, 18, 0.72)';
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(drawX, yPx);
    ctx.lineTo(drawX + drawW, yPx);
    ctx.moveTo(xPx, drawY);
    ctx.lineTo(xPx, drawY + drawH);
    ctx.stroke();
    ctx.restore();

    // Label
    ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillStyle = '#F08030';
    const title =
      plane === 'axial'
        ? `AXIAL ${this.cursor.z + 1}/${D}`
        : plane === 'coronal'
          ? `KORONAL ${this.cursor.y + 1}/${H}`
          : `SAGITTAL ${this.cursor.x + 1}/${W}`;
    ctx.fillText(title, 10, 18);

    // Store mapping for pointer interaction
    canvas.dataset.dx = String(drawX);
    canvas.dataset.dy = String(drawY);
    canvas.dataset.dw = String(drawW);
    canvas.dataset.dh = String(drawH);
  }

  private bindPlane(plane: PlaneKey, canvas: HTMLCanvasElement): void {
    let dragging = false;
    const updateFromEvent = (e: PointerEvent) => {
      const vol = this.volume;
      if (!vol) return;
      const rect = canvas.getBoundingClientRect();
      const dx = Number(canvas.dataset.dx || 0);
      const dy = Number(canvas.dataset.dy || 0);
      const dw = Number(canvas.dataset.dw || 1);
      const dh = Number(canvas.dataset.dh || 1);
      const u = Math.max(0, Math.min(1, (e.clientX - rect.left - dx) / dw));
      const v = Math.max(0, Math.min(1, (e.clientY - rect.top - dy) / dh));

      if (plane === 'axial') {
        this.cursor.x = Math.min(vol.width - 1, Math.floor(u * vol.width));
        this.cursor.y = Math.min(vol.height - 1, Math.floor(v * vol.height));
      } else if (plane === 'coronal') {
        this.cursor.x = Math.min(vol.width - 1, Math.floor(u * vol.width));
        this.cursor.z = Math.min(vol.depth - 1, Math.max(0, vol.depth - 1 - Math.floor(v * vol.depth)));
      } else {
        this.cursor.y = Math.min(vol.height - 1, Math.floor(u * vol.height));
        this.cursor.z = Math.min(vol.depth - 1, Math.max(0, vol.depth - 1 - Math.floor(v * vol.depth)));
      }
      this.renderAll();
    };

    canvas.addEventListener('pointerdown', (e) => {
      dragging = true;
      canvas.setPointerCapture(e.pointerId);
      updateFromEvent(e);
    });
    canvas.addEventListener('pointermove', (e) => {
      if (dragging) updateFromEvent(e);
    });
    canvas.addEventListener('pointerup', () => {
      dragging = false;
    });
    canvas.addEventListener('pointercancel', () => {
      dragging = false;
    });
    canvas.addEventListener(
      'wheel',
      (e) => {
        if (!this.volume) return;
        e.preventDefault();
        const delta = e.deltaY > 0 ? 1 : -1;
        if (plane === 'axial') {
          this.cursor.z = Math.max(0, Math.min(this.volume.depth - 1, this.cursor.z + delta));
        } else if (plane === 'coronal') {
          this.cursor.y = Math.max(0, Math.min(this.volume.height - 1, this.cursor.y + delta));
        } else {
          this.cursor.x = Math.max(0, Math.min(this.volume.width - 1, this.cursor.x + delta));
        }
        this.renderAll();
      },
      { passive: false }
    );
  }
}
