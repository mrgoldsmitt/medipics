import type { ParsedSlice } from '../dicom/dicomEngine';
import { getLutTable, type LutId } from './lut';

export type Viewer2DTool =
  | 'wl'
  | 'pan'
  | 'zoom'
  | 'measure-line'
  | 'measure-angle'
  | 'measure-roi'
  | 'loupe';

export interface Measurement {
  id: string;
  type: 'line' | 'angle' | 'roi';
  points: Array<{ x: number; y: number }>; // image coordinates
  label: string;
}

export interface Viewer2DState {
  windowCenter: number;
  windowWidth: number;
  lut: LutId;
  invert: boolean;
  zoom: number;
  panX: number;
  panY: number;
  tool: Viewer2DTool;
  showHud: boolean;
  showPii: boolean;
}

export interface CursorReadout {
  x: number;
  y: number;
  value: string;
}

export class Viewer2D {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private offscreen: HTMLCanvasElement;
  private offCtx: CanvasRenderingContext2D;
  private slice: ParsedSlice | null = null;
  private state: Viewer2DState;
  private measurements = new Map<string, Measurement[]>(); // keyed by slice.id
  private draftPoints: Array<{ x: number; y: number }> = [];
  private activePointers = new Map<number, { x: number; y: number }>();
  private lastPinchDist = 0;
  private lastPan = { x: 0, y: 0 };
  private isDragging = false;
  private dragStartWl = { wc: 0, ww: 1 };
  private dragStartPos = { x: 0, y: 0 };
  private loupePos: { x: number; y: number } | null = null;
  private imageRect = { x: 0, y: 0, w: 0, h: 0 };
  private resizeObserver: ResizeObserver;
  private onStateChange?: (state: Viewer2DState) => void;
  private onReadout?: (readout: CursorReadout | null) => void;
  private onWheelSlice?: (delta: number) => void;
  private lastTapTime = 0;

  constructor(
    canvas: HTMLCanvasElement,
    callbacks: {
      onStateChange?: (state: Viewer2DState) => void;
      onReadout?: (readout: CursorReadout | null) => void;
      onWheelSlice?: (delta: number) => void;
    } = {}
  ) {
    this.canvas = canvas;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D Kontext konnte nicht erstellt werden.');
    this.ctx = ctx;

    this.offscreen = document.createElement('canvas');
    const offCtx = this.offscreen.getContext('2d');
    if (!offCtx) throw new Error('Offscreen Canvas Kontext konnte nicht erstellt werden.');
    this.offCtx = offCtx;

    this.state = {
      windowCenter: 128,
      windowWidth: 256,
      lut: 'grayscale',
      invert: false,
      zoom: 1,
      panX: 0,
      panY: 0,
      tool: 'wl',
      showHud: true,
      showPii: false,
    };

    this.onStateChange = callbacks.onStateChange;
    this.onReadout = callbacks.onReadout;
    this.onWheelSlice = callbacks.onWheelSlice;

    this.bindEvents();
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(this.canvas.parentElement || this.canvas);
    this.resize();
  }

  public destroy(): void {
    this.resizeObserver.disconnect();
  }

  public getState(): Viewer2DState {
    return { ...this.state };
  }

  public setState(patch: Partial<Viewer2DState>, emit = true): void {
    const needsBake =
      (patch.windowCenter !== undefined && patch.windowCenter !== this.state.windowCenter) ||
      (patch.windowWidth !== undefined && patch.windowWidth !== this.state.windowWidth) ||
      (patch.lut !== undefined && patch.lut !== this.state.lut) ||
      (patch.invert !== undefined && patch.invert !== this.state.invert);

    this.state = { ...this.state, ...patch };
    if (patch.tool && patch.tool !== this.state.tool) {
      this.draftPoints = [];
      this.loupePos = null;
    }
    if (needsBake) this.bakeOffscreen();
    this.render();
    if (emit) this.onStateChange?.(this.getState());
  }

  public setSlice(slice: ParsedSlice | null, keepWindow = false): void {
    this.slice = slice;
    this.draftPoints = [];
    if (slice && !keepWindow) {
      this.state.windowCenter = slice.metadata.windowCenter;
      this.state.windowWidth = Math.max(1, slice.metadata.windowWidth);
      this.state.invert = slice.metadata.photometricInterpretation === 'MONOCHROME1';
      this.onStateChange?.(this.getState());
    }
    this.bakeOffscreen();
    this.render();
  }

  public resetView(): void {
    this.state.zoom = 1;
    this.state.panX = 0;
    this.state.panY = 0;
    if (this.slice) {
      this.state.windowCenter = this.slice.metadata.windowCenter;
      this.state.windowWidth = Math.max(1, this.slice.metadata.windowWidth);
      this.state.invert = this.slice.metadata.photometricInterpretation === 'MONOCHROME1';
    }
    this.bakeOffscreen();
    this.render();
    this.onStateChange?.(this.getState());
  }

  public clearMeasurements(): void {
    if (this.slice) {
      this.measurements.delete(this.slice.id);
    }
    this.draftPoints = [];
    this.render();
  }

  public exportPng(): string {
    return this.canvas.toDataURL('image/png');
  }

  public resize(): void {
    const parent = this.canvas.parentElement;
    if (!parent) return;
    const rect = parent.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.floor(rect.width));
    const h = Math.max(1, Math.floor(rect.height));
    if (this.canvas.width !== Math.floor(w * dpr) || this.canvas.height !== Math.floor(h * dpr)) {
      this.canvas.width = Math.floor(w * dpr);
      this.canvas.height = Math.floor(h * dpr);
      this.canvas.style.width = `${w}px`;
      this.canvas.style.height = `${h}px`;
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    this.render();
  }

  private bakeOffscreen(): void {
    if (!this.slice) return;
    const { columns, rows } = this.slice.metadata;
    this.offscreen.width = columns;
    this.offscreen.height = rows;

    const imgData = this.offCtx.createImageData(columns, rows);
    const dst = imgData.data;

    if (this.slice.rgbaData) {
      const src = this.slice.rgbaData;
      const lut = getLutTable(this.state.lut);
      const isMonoLut = this.state.lut !== 'grayscale' || this.state.invert;
      if (!isMonoLut && Math.abs(this.state.windowWidth - 256) < 0.5 && Math.abs(this.state.windowCenter - 128) < 0.5) {
        dst.set(src);
      } else {
        const min = this.state.windowCenter - this.state.windowWidth / 2;
        const invW = 255 / Math.max(1, this.state.windowWidth);
        for (let i = 0; i < columns * rows; i++) {
          const p = i * 4;
          const r = Math.max(0, Math.min(255, Math.round((src[p] - min) * invW)));
          const g = Math.max(0, Math.min(255, Math.round((src[p + 1] - min) * invW)));
          const b = Math.max(0, Math.min(255, Math.round((src[p + 2] - min) * invW)));
          if (this.state.invert) {
            dst[p] = 255 - r;
            dst[p + 1] = 255 - g;
            dst[p + 2] = 255 - b;
          } else if (this.state.lut !== 'grayscale') {
            const lum = Math.round(r * 0.299 + g * 0.587 + b * 0.114);
            dst[p] = lut[lum * 3];
            dst[p + 1] = lut[lum * 3 + 1];
            dst[p + 2] = lut[lum * 3 + 2];
          } else {
            dst[p] = r;
            dst[p + 1] = g;
            dst[p + 2] = b;
          }
          dst[p + 3] = 255;
        }
      }
    } else if (this.slice.scalarData) {
      const src = this.slice.scalarData;
      const lut = getLutTable(this.state.lut);
      const min = this.state.windowCenter - this.state.windowWidth / 2;
      const invW = 255 / Math.max(1e-5, this.state.windowWidth);
      const invert = this.state.invert;

      for (let i = 0; i < src.length; i++) {
        let idx = Math.round((src[i] - min) * invW);
        if (idx < 0) idx = 0;
        else if (idx > 255) idx = 255;
        if (invert) idx = 255 - idx;
        const p = i * 4;
        dst[p] = lut[idx * 3];
        dst[p + 1] = lut[idx * 3 + 1];
        dst[p + 2] = lut[idx * 3 + 2];
        dst[p + 3] = 255;
      }
    }

    this.offCtx.putImageData(imgData, 0, 0);
  }

  private render(): void {
    const parent = this.canvas.parentElement;
    if (!parent) return;
    const width = parent.clientWidth || 1;
    const height = parent.clientHeight || 1;
    const ctx = this.ctx;

    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, width, height);

    if (!this.slice) return;

    const imgW = this.slice.metadata.columns;
    const imgH = this.slice.metadata.rows;
    const fitScale = Math.min(width / imgW, height / imgH) * 0.94;
    const drawW = imgW * fitScale * this.state.zoom;
    const drawH = imgH * fitScale * this.state.zoom;
    const drawX = (width - drawW) / 2 + this.state.panX;
    const drawY = (height - drawH) / 2 + this.state.panY;

    this.imageRect = { x: drawX, y: drawY, w: drawW, h: drawH };

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(this.offscreen, drawX, drawY, drawW, drawH);

    this.renderMeasurements(ctx);
    if (this.state.tool === 'loupe' && this.loupePos) {
      this.renderLoupe(ctx, this.loupePos.x, this.loupePos.y);
    }
    if (this.state.showHud) {
      this.renderHud(ctx, width, height);
    }
  }

  private imgToCanvas(pt: { x: number; y: number }): { x: number; y: number } {
    if (!this.slice) return { x: 0, y: 0 };
    return {
      x: this.imageRect.x + (pt.x / this.slice.metadata.columns) * this.imageRect.w,
      y: this.imageRect.y + (pt.y / this.slice.metadata.rows) * this.imageRect.h,
    };
  }

  private canvasToImg(cx: number, cy: number): { x: number; y: number } {
    if (!this.slice || this.imageRect.w === 0 || this.imageRect.h === 0) return { x: 0, y: 0 };
    return {
      x: ((cx - this.imageRect.x) / this.imageRect.w) * this.slice.metadata.columns,
      y: ((cy - this.imageRect.y) / this.imageRect.h) * this.slice.metadata.rows,
    };
  }

  private formatDistance(p1: { x: number; y: number }, p2: { x: number; y: number }): string {
    const ps = this.slice?.metadata.pixelSpacing;
    if (ps) {
      const dx = (p2.x - p1.x) * ps[1];
      const dy = (p2.y - p1.y) * ps[0];
      return `${Math.hypot(dx, dy).toFixed(1)} mm`;
    }
    return `${Math.hypot(p2.x - p1.x, p2.y - p1.y).toFixed(1)} px`;
  }

  private formatAngle(a: { x: number; y: number }, b: { x: number; y: number }, c: { x: number; y: number }): string {
    const v1x = a.x - b.x;
    const v1y = a.y - b.y;
    const v2x = c.x - b.x;
    const v2y = c.y - b.y;
    const dot = v1x * v2x + v1y * v2y;
    const mag = Math.hypot(v1x, v1y) * Math.hypot(v2x, v2y);
    if (mag < 1e-6) return '0.0°';
    const deg = (Math.acos(Math.max(-1, Math.min(1, dot / mag))) * 180) / Math.PI;
    return `${deg.toFixed(1)}°`;
  }

  private formatRoi(p1: { x: number; y: number }, p2: { x: number; y: number }): string {
    if (!this.slice) return '';
    const x0 = Math.max(0, Math.floor(Math.min(p1.x, p2.x)));
    const x1 = Math.min(this.slice.metadata.columns - 1, Math.ceil(Math.max(p1.x, p2.x)));
    const y0 = Math.max(0, Math.floor(Math.min(p1.y, p2.y)));
    const y1 = Math.min(this.slice.metadata.rows - 1, Math.ceil(Math.max(p1.y, p2.y)));
    const ps = this.slice.metadata.pixelSpacing;
    const areaText = ps
      ? `${((x1 - x0) * ps[1] * (y1 - y0) * ps[0]).toFixed(1)} mm²`
      : `${(x1 - x0) * (y1 - y0)} px²`;

    if (this.slice.scalarData) {
      let sum = 0;
      let count = 0;
      let min = Infinity;
      let max = -Infinity;
      const w = this.slice.metadata.columns;
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          const v = this.slice.scalarData[y * w + x];
          sum += v;
          if (v < min) min = v;
          if (v > max) max = v;
          count++;
        }
      }
      if (count > 0) {
        const mean = sum / count;
        return `Ø ${mean.toFixed(0)} [${min.toFixed(0)}..${max.toFixed(0)}] • ${areaText}`;
      }
    }
    return `ROI ${areaText}`;
  }

  private renderMeasurements(ctx: CanvasRenderingContext2D): void {
    if (!this.slice) return;
    const list = this.measurements.get(this.slice.id) || [];
    const active: Measurement[] = [...list];

    if (this.draftPoints.length >= 2) {
      if (this.state.tool === 'measure-line') {
        active.push({
          id: 'draft',
          type: 'line',
          points: this.draftPoints.slice(0, 2),
          label: this.formatDistance(this.draftPoints[0], this.draftPoints[1]),
        });
      } else if (this.state.tool === 'measure-roi') {
        active.push({
          id: 'draft',
          type: 'roi',
          points: this.draftPoints.slice(0, 2),
          label: this.formatRoi(this.draftPoints[0], this.draftPoints[1]),
        });
      } else if (this.state.tool === 'measure-angle') {
        const label =
          this.draftPoints.length === 3
            ? this.formatAngle(this.draftPoints[0], this.draftPoints[1], this.draftPoints[2])
            : '3. Punkt wählen';
        active.push({ id: 'draft', type: 'angle', points: this.draftPoints, label });
      }
    }

    ctx.save();
    ctx.font = '600 12px ui-monospace, SFMono-Regular, Menlo, monospace';
    for (const m of active) {
      ctx.strokeStyle = '#F39C12';
      ctx.fillStyle = '#F39C12';
      ctx.lineWidth = 2;
      if (m.type === 'line' && m.points.length >= 2) {
        const a = this.imgToCanvas(m.points[0]);
        const b = this.imgToCanvas(m.points[1]);
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
        for (const p of [a, b]) {
          ctx.beginPath();
          ctx.arc(p.x, p.y, 4, 0, Math.PI * 2);
          ctx.fill();
        }
        this.drawLabelPill(ctx, m.label, (a.x + b.x) / 2, (a.y + b.y) / 2 - 12);
      } else if (m.type === 'roi' && m.points.length >= 2) {
        const a = this.imgToCanvas(m.points[0]);
        const b = this.imgToCanvas(m.points[1]);
        const rx = Math.min(a.x, b.x);
        const ry = Math.min(a.y, b.y);
        const rw = Math.abs(b.x - a.x);
        const rh = Math.abs(b.y - a.y);
        ctx.fillStyle = 'rgba(211, 84, 0, 0.14)';
        ctx.fillRect(rx, ry, rw, rh);
        ctx.strokeRect(rx, ry, rw, rh);
        this.drawLabelPill(ctx, m.label, rx + rw / 2, ry - 10);
      } else if (m.type === 'angle' && m.points.length >= 2) {
        const pts = m.points.map((p) => this.imgToCanvas(p));
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
        ctx.stroke();
        for (const p of pts) {
          ctx.beginPath();
          ctx.arc(p.x, p.y, 4, 0, Math.PI * 2);
          ctx.fill();
        }
        this.drawLabelPill(ctx, m.label, pts[1].x, pts[1].y - 16);
      }
    }
    ctx.restore();
  }

  private drawLabelPill(ctx: CanvasRenderingContext2D, text: string, cx: number, cy: number): void {
    const metrics = ctx.measureText(text);
    const padX = 6;
    const w = metrics.width + padX * 2;
    const h = 20;
    ctx.fillStyle = 'rgba(0, 0, 0, 0.82)';
    ctx.strokeStyle = 'rgba(243, 156, 18, 0.8)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(cx - w / 2, cy - h / 2, w, h, 5);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#F5F5F5';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, cx, cy);
  }

  private renderLoupe(ctx: CanvasRenderingContext2D, cx: number, cy: number): void {
    const radius = 64;
    const zoomFactor = 3;
    const imgPt = this.canvasToImg(cx, cy);
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.clip();
    ctx.fillStyle = '#000000';
    ctx.fillRect(cx - radius, cy - radius, radius * 2, radius * 2);
    const srcSize = (radius * 2) / (zoomFactor * (this.imageRect.w / (this.slice?.metadata.columns || 1)));
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(
      this.offscreen,
      imgPt.x - srcSize / 2,
      imgPt.y - srcSize / 2,
      srcSize,
      srcSize,
      cx - radius,
      cy - radius,
      radius * 2,
      radius * 2
    );
    ctx.restore();
    ctx.strokeStyle = '#F39C12';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.stroke();
  }

  private renderHud(ctx: CanvasRenderingContext2D, width: number, height: number): void {
    if (!this.slice) return;
    const m = this.slice.metadata;
    ctx.save();
    ctx.font = '500 11px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillStyle = 'rgba(245, 245, 245, 0.85)';
    ctx.shadowColor = 'rgba(0, 0, 0, 0.9)';
    ctx.shadowBlur = 4;

    // Top-left: Study/Patient (masked by default)
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    const patientLine = this.state.showPii && m.patientNameRaw ? m.patientNameRaw : m.patientNameMasked;
    ctx.fillText(`${m.modality} • ${patientLine}`, 12, 12);
    ctx.fillStyle = 'rgba(163, 163, 163, 0.9)';
    ctx.fillText(m.seriesDescription || this.slice.filename, 12, 28);

    // Top-right: Dimensions / Instance
    ctx.textAlign = 'right';
    ctx.fillStyle = 'rgba(245, 245, 245, 0.85)';
    ctx.fillText(`${m.columns}×${m.rows} • ${m.bitsStored}bit`, width - 12, 12);
    ctx.fillStyle = 'rgba(163, 163, 163, 0.9)';
    const instLabel = m.instanceNumber !== null ? `Inst. #${m.instanceNumber}` : this.slice.filename;
    ctx.fillText(instLabel, width - 12, 28);

    // Bottom-left: WW/WL & Zoom
    ctx.textAlign = 'left';
    ctx.textBaseline = 'bottom';
    ctx.fillStyle = '#F08030';
    ctx.fillText(
      `WW ${Math.round(this.state.windowWidth)}  WL ${Math.round(this.state.windowCenter)}`,
      12,
      height - 12
    );

    // Bottom-right: Spacing & Zoom
    ctx.textAlign = 'right';
    ctx.fillStyle = 'rgba(163, 163, 163, 0.9)';
    const spacingStr = m.pixelSpacing ? `${m.pixelSpacing[1].toFixed(2)}mm/px • ` : '';
    ctx.fillText(`${spacingStr}${Math.round(this.state.zoom * 100)}%`, width - 12, height - 12);
    ctx.restore();
  }

  private bindEvents(): void {
    this.canvas.addEventListener('pointerdown', (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;

      // Double-tap reset
      const now = Date.now();
      if (this.activePointers.size === 0 && now - this.lastTapTime < 280 && !this.state.tool.startsWith('measure')) {
        this.resetView();
        this.lastTapTime = 0;
        return;
      }
      this.lastTapTime = now;

      this.canvas.setPointerCapture(e.pointerId);
      this.activePointers.set(e.pointerId, { x, y });

      if (this.activePointers.size === 2) {
        const pts = Array.from(this.activePointers.values());
        this.lastPinchDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        this.lastPan = { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 };
        return;
      }

      this.isDragging = true;
      this.dragStartPos = { x, y };
      this.dragStartWl = { wc: this.state.windowCenter, ww: this.state.windowWidth };

      if (this.state.tool === 'loupe') {
        this.loupePos = { x, y };
        this.render();
      } else if (this.state.tool.startsWith('measure-') && this.slice) {
        const imgPt = this.canvasToImg(x, y);
        if (this.state.tool === 'measure-line' || this.state.tool === 'measure-roi') {
          this.draftPoints = [imgPt, imgPt];
          this.render();
        } else if (this.state.tool === 'measure-angle') {
          this.draftPoints.push(imgPt);
          if (this.draftPoints.length === 3) {
            const list = this.measurements.get(this.slice.id) || [];
            list.push({
              id: crypto.randomUUID(),
              type: 'angle',
              points: [...this.draftPoints],
              label: this.formatAngle(this.draftPoints[0], this.draftPoints[1], this.draftPoints[2]),
            });
            this.measurements.set(this.slice.id, list);
            this.draftPoints = [];
          }
          this.render();
        }
      }
    });

    this.canvas.addEventListener('pointermove', (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;

      // Update live cursor readout
      if (this.slice) {
        const imgPt = this.canvasToImg(x, y);
        const ix = Math.floor(imgPt.x);
        const iy = Math.floor(imgPt.y);
        if (ix >= 0 && iy >= 0 && ix < this.slice.metadata.columns && iy < this.slice.metadata.rows) {
          let valStr = '—';
          if (this.slice.scalarData) {
            const v = this.slice.scalarData[iy * this.slice.metadata.columns + ix];
            valStr = `${v.toFixed(0)}${this.slice.metadata.modality === 'CT' ? ' HU' : ''}`;
          } else if (this.slice.rgbaData) {
            const p = (iy * this.slice.metadata.columns + ix) * 4;
            valStr = `RGB ${this.slice.rgbaData[p]},${this.slice.rgbaData[p + 1]},${this.slice.rgbaData[p + 2]}`;
          }
          this.onReadout?.({ x: ix, y: iy, value: valStr });
        } else {
          this.onReadout?.(null);
        }
      }

      if (this.activePointers.has(e.pointerId)) {
        this.activePointers.set(e.pointerId, { x, y });
      }

      // Two-finger pinch zoom & pan
      if (this.activePointers.size === 2) {
        const pts = Array.from(this.activePointers.values());
        const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        const mid = { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 };
        if (this.lastPinchDist > 0) {
          this.state.zoom = Math.max(0.25, Math.min(12, this.state.zoom * (dist / this.lastPinchDist)));
        }
        this.state.panX += mid.x - this.lastPan.x;
        this.state.panY += mid.y - this.lastPan.y;
        this.lastPinchDist = dist;
        this.lastPan = mid;
        this.render();
        return;
      }

      if (!this.isDragging) return;
      const dx = x - this.dragStartPos.x;
      const dy = y - this.dragStartPos.y;

      if (this.state.tool === 'wl') {
        const sensitivity = Math.max(0.5, (this.slice ? this.slice.maxVal - this.slice.minVal : 400) / 360);
        this.state.windowWidth = Math.max(1, this.dragStartWl.ww + dx * sensitivity * 1.5);
        this.state.windowCenter = this.dragStartWl.wc - dy * sensitivity;
        this.bakeOffscreen();
        this.render();
        this.onStateChange?.(this.getState());
      } else if (this.state.tool === 'pan') {
        this.state.panX += dx;
        this.state.panY += dy;
        this.dragStartPos = { x, y };
        this.render();
      } else if (this.state.tool === 'zoom') {
        const factor = 1 - dy * 0.008;
        this.state.zoom = Math.max(0.25, Math.min(12, this.state.zoom * factor));
        this.dragStartPos = { x, y };
        this.render();
      } else if (this.state.tool === 'loupe') {
        this.loupePos = { x, y };
        this.render();
      } else if (this.state.tool === 'measure-line' || this.state.tool === 'measure-roi') {
        this.draftPoints[1] = this.canvasToImg(x, y);
        this.render();
      }
    });

    const endPointer = (e: PointerEvent) => {
      if (this.activePointers.has(e.pointerId)) {
        this.activePointers.delete(e.pointerId);
      }
      if (this.isDragging && this.slice && this.draftPoints.length === 2) {
        const list = this.measurements.get(this.slice.id) || [];
        if (this.state.tool === 'measure-line') {
          list.push({
            id: crypto.randomUUID(),
            type: 'line',
            points: [...this.draftPoints],
            label: this.formatDistance(this.draftPoints[0], this.draftPoints[1]),
          });
          this.measurements.set(this.slice.id, list);
          this.draftPoints = [];
        } else if (this.state.tool === 'measure-roi') {
          list.push({
            id: crypto.randomUUID(),
            type: 'roi',
            points: [...this.draftPoints],
            label: this.formatRoi(this.draftPoints[0], this.draftPoints[1]),
          });
          this.measurements.set(this.slice.id, list);
          this.draftPoints = [];
        }
      }
      if (this.activePointers.size === 0) {
        this.isDragging = false;
        if (this.state.tool === 'loupe') {
          this.loupePos = null;
        }
        this.render();
      }
    };

    this.canvas.addEventListener('pointerup', endPointer);
    this.canvas.addEventListener('pointercancel', endPointer);
    this.canvas.addEventListener('pointerleave', () => this.onReadout?.(null));

    this.canvas.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        if (e.ctrlKey || e.metaKey) {
          const factor = e.deltaY < 0 ? 1.12 : 0.89;
          this.state.zoom = Math.max(0.25, Math.min(12, this.state.zoom * factor));
          this.render();
        } else {
          this.onWheelSlice?.(e.deltaY > 0 ? 1 : -1);
        }
      },
      { passive: false }
    );
  }
}
