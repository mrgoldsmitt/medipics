export type LutId = 'grayscale' | 'inverted' | 'hot-iron' | 'pet' | 'bone-gold';

export interface LutOption {
  id: LutId;
  label: string;
}

export interface WindowPreset {
  id: string;
  label: string;
  wc: number | null; // null = use slice default / auto
  ww: number | null;
}

export const LUT_OPTIONS: LutOption[] = [
  { id: 'grayscale', label: 'Graustufen' },
  { id: 'inverted', label: 'Invertiert' },
  { id: 'hot-iron', label: 'Hot-Iron' },
  { id: 'pet', label: 'PET' },
  { id: 'bone-gold', label: 'Bernstein' },
];

export const WINDOW_PRESETS: WindowPreset[] = [
  { id: 'auto', label: 'Auto / DICOM', wc: null, ww: null },
  { id: 'brain', label: 'Gehirn', wc: 40, ww: 80 },
  { id: 'bone', label: 'Knochen', wc: 300, ww: 1500 },
  { id: 'lung', label: 'Lunge', wc: -600, ww: 1500 },
  { id: 'soft', label: 'Weichteil', wc: 50, ww: 350 },
  { id: 'mr', label: 'MRT Standard', wc: 450, ww: 900 },
];

const lutCache = new Map<LutId, Uint8Array>();

function lerpColor(
  stops: Array<[number, number, number, number]>,
  t: number
): [number, number, number] {
  if (t <= stops[0][0]) return [stops[0][1], stops[0][2], stops[0][3]];
  const last = stops[stops.length - 1];
  if (t >= last[0]) return [last[1], last[2], last[3]];
  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i];
    const b = stops[i + 1];
    if (t >= a[0] && t <= b[0]) {
      const f = (t - a[0]) / Math.max(1e-6, b[0] - a[0]);
      return [
        Math.round(a[1] + (b[1] - a[1]) * f),
        Math.round(a[2] + (b[2] - a[2]) * f),
        Math.round(a[3] + (b[3] - a[3]) * f),
      ];
    }
  }
  return [0, 0, 0];
}

export function getLutTable(id: LutId): Uint8Array {
  const existing = lutCache.get(id);
  if (existing) return existing;

  const table = new Uint8Array(256 * 3);
  for (let i = 0; i < 256; i++) {
    const t = i / 255;
    let rgb: [number, number, number];
    switch (id) {
      case 'inverted': {
        const v = 255 - i;
        rgb = [v, v, v];
        break;
      }
      case 'hot-iron':
        rgb = lerpColor(
          [
            [0, 0, 0, 0],
            [0.35, 160, 20, 0],
            [0.65, 211, 84, 0],
            [0.85, 243, 156, 18],
            [1, 255, 255, 235],
          ],
          t
        );
        break;
      case 'pet':
        rgb = lerpColor(
          [
            [0, 0, 0, 0],
            [0.2, 20, 40, 140],
            [0.45, 0, 170, 180],
            [0.7, 243, 156, 18],
            [0.88, 220, 45, 20],
            [1, 255, 255, 255],
          ],
          t
        );
        break;
      case 'bone-gold':
        rgb = lerpColor(
          [
            [0, 0, 0, 0],
            [0.35, 70, 45, 28],
            [0.7, 211, 110, 35],
            [1, 255, 236, 200],
          ],
          t
        );
        break;
      case 'grayscale':
      default:
        rgb = [i, i, i];
        break;
    }
    table[i * 3] = rgb[0];
    table[i * 3 + 1] = rgb[1];
    table[i * 3 + 2] = rgb[2];
  }

  lutCache.set(id, table);
  return table;
}
