/**
 * MediPics Medical Image, DICOM & DICOMDIR Engine
 * Handles extensionless DICOM files (e.g. "63", "64", "DICOMDIR"), Implicit/Explicit VR,
 * uncompressed 8/16-bit, RLE Lossless, JPEG Lossless, JPEG Baseline, RGB, and 3D volume building.
 */

import dicomParser, { type DataSet } from 'dicom-parser';
import * as jpegLossless from 'jpeg-lossless-decoder-js';

export type MedicalFileKind = 'dicom' | 'dicomdir' | 'stl' | 'obj' | 'image' | 'unknown';

export interface DicomTagEntry {
  tag: string;
  name: string;
  vr: string;
  value: string;
  isPrivateOrPii?: boolean;
}

export interface DicomMetadata {
  modality: string;
  manufacturer: string;
  studyDescription: string;
  seriesDescription: string;
  bodyPart: string;
  studyInstanceUid: string;
  seriesInstanceUid: string;
  sopClassUid: string;
  transferSyntaxUid: string;
  instanceNumber: number | null;
  sliceLocation: number | null;
  sliceThickness: number | null;
  spacingBetweenSlices: number | null;
  imagePositionPatient: [number, number, number] | null;
  imageOrientationPatient: [number, number, number, number, number, number] | null;
  pixelSpacing: [number, number] | null; // [rowSpacing, colSpacing] in mm
  rows: number;
  columns: number;
  samplesPerPixel: number;
  photometricInterpretation: string;
  bitsAllocated: number;
  bitsStored: number;
  highBit: number;
  pixelRepresentation: number; // 0 = unsigned, 1 = signed
  windowCenter: number;
  windowWidth: number;
  rescaleSlope: number;
  rescaleIntercept: number;
  numberOfFrames: number;
  studyDate: string;
  patientNameMasked: string;
  patientNameRaw: string;
  patientIdRaw: string;
  isDicom: boolean;
}

export interface ParsedSlice {
  id: string;
  filename: string;
  kind: 'dicom' | 'image';
  metadata: DicomMetadata;
  /** Scalar pixel data (after RescaleSlope/Intercept for DICOM), length = rows * cols */
  scalarData?: Float32Array;
  /** Optional RGB pixel buffer (for JPEG/PNG/RGB DICOM), length = rows * cols * 4 */
  rgbaData?: Uint8ClampedArray;
  minVal: number;
  maxVal: number;
  tags: DicomTagEntry[];
  /** Original raw bytes if needed for upload */
  rawSize: number;
}

export interface DicomDirImageRef {
  refFileId: string;
  instanceNumber: string;
  sopClassUid: string;
}

export interface DicomDirSeries {
  seriesNumber: string;
  modality: string;
  description: string;
  images: DicomDirImageRef[];
}

export interface DicomDirStudy {
  studyDate: string;
  description: string;
  patientMasked: string;
  series: DicomDirSeries[];
}

export interface ParsedDicomDir {
  filename: string;
  studies: DicomDirStudy[];
  totalSeries: number;
  totalImages: number;
  rawDataCount: number;
}

export interface Volume3D {
  width: number; // X = columns
  height: number; // Y = rows
  depth: number; // Z = slices
  spacingX: number; // mm
  spacingY: number; // mm
  spacingZ: number; // mm
  data: Float32Array; // raw scalar values, size = width * height * depth
  normalized: Uint8Array; // 0..255 mapped volume for fast WebGL2 Data3DTexture
  minVal: number;
  maxVal: number;
  windowCenter: number;
  windowWidth: number;
  modality: string;
}

const KNOWN_TAG_NAMES: Record<string, string> = {
  x00020002: 'MediaStorageSOPClassUID',
  x00020010: 'TransferSyntaxUID',
  x00080008: 'ImageType',
  x00080016: 'SOPClassUID',
  x00080020: 'StudyDate',
  x00080060: 'Modality',
  x00080070: 'Manufacturer',
  x00081030: 'StudyDescription',
  x0008103e: 'SeriesDescription',
  x00100010: 'PatientName',
  x00100020: 'PatientID',
  x00100030: 'PatientBirthDate',
  x00100040: 'PatientSex',
  x00180015: 'BodyPartExamined',
  x00180050: 'SliceThickness',
  x00180088: 'SpacingBetweenSlices',
  x0020000d: 'StudyInstanceUID',
  x0020000e: 'SeriesInstanceUID',
  x00200011: 'SeriesNumber',
  x00200013: 'InstanceNumber',
  x00200032: 'ImagePositionPatient',
  x00200037: 'ImageOrientationPatient',
  x00201041: 'SliceLocation',
  x00280002: 'SamplesPerPixel',
  x00280004: 'PhotometricInterpretation',
  x00280008: 'NumberOfFrames',
  x00280010: 'Rows',
  x00280011: 'Columns',
  x00280030: 'PixelSpacing',
  x00280100: 'BitsAllocated',
  x00280101: 'BitsStored',
  x00280102: 'HighBit',
  x00280103: 'PixelRepresentation',
  x00281050: 'WindowCenter',
  x00281051: 'WindowWidth',
  x00281052: 'RescaleIntercept',
  x00281053: 'RescaleSlope',
};

const PII_TAGS = new Set(['x00100010', 'x00100020', 'x00100030']);

function parseNumberList(str: string | undefined): number[] {
  if (!str) return [];
  return str
    .split('\\')
    .map((s) => Number.parseFloat(s.trim()))
    .filter((n) => Number.isFinite(n));
}

function getSafeString(ds: DataSet, tag: string): string {
  try {
    return (ds.string(tag) || '').replace(/\0/g, '').trim();
  } catch {
    return '';
  }
}

function getSafeUint16(ds: DataSet, tag: string, fallback = 0): number {
  try {
    const val = ds.uint16(tag);
    return typeof val === 'number' && Number.isFinite(val) ? val : fallback;
  } catch {
    return fallback;
  }
}

function isAsciiStl(bytes: Uint8Array): boolean {
  if (bytes.length < 16) return false;
  const head = new TextDecoder().decode(bytes.subarray(0, Math.min(256, bytes.length)));
  if (!head.trimStart().toLowerCase().startsWith('solid ')) return false;
  // Binary STL files can accidentally start with "solid " too; verify triangle count size
  if (bytes.length >= 84) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const triCount = view.getUint32(80, true);
    if (84 + triCount * 50 === bytes.byteLength) return false;
  }
  return head.includes('facet') || head.includes('vertex') || head.includes('\n');
}

export function detectFileKind(buffer: ArrayBuffer, filename: string): MedicalFileKind {
  const bytes = new Uint8Array(buffer);
  const lower = filename.toLowerCase();

  // Check DICOM magic bytes ("DICM" at offset 128) — catches extensionless "63", "64", "DICOMDIR"
  if (
    bytes.length > 132 &&
    bytes[128] === 0x44 &&
    bytes[129] === 0x49 &&
    bytes[130] === 0x43 &&
    bytes[131] === 0x4d
  ) {
    if (lower === 'dicomdir' || lower.endsWith('/dicomdir') || lower.endsWith('\\dicomdir')) {
      return 'dicomdir';
    }
    try {
      const ds = dicomParser.parseDicom(bytes, { untilTag: 'x00020010' });
      const mediaSop = getSafeString(ds, 'x00020002');
      if (mediaSop === '1.2.840.10008.1.3.10') return 'dicomdir';
    } catch {
      // fall through as regular dicom
    }
    return 'dicom';
  }

  // Standard image magic bytes
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image'; // PNG
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image'; // JPEG
  }
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[8] === 0x57 && bytes[9] === 0x45) {
    return 'image'; // WebP
  }
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return 'image'; // BMP
  }
  if (bytes.length >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    return 'image'; // GIF
  }

  if (lower.endsWith('.stl')) return 'stl';
  if (lower.endsWith('.obj')) return 'obj';
  if (lower.endsWith('.dcm') || lower.endsWith('.dicom')) return 'dicom';
  if (/\.(png|jpe?g|webp|bmp|gif)$/i.test(lower)) return 'image';

  // Heuristic for binary STL without extension
  if (bytes.length >= 84) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const triCount = view.getUint32(80, true);
    if (triCount > 0 && 84 + triCount * 50 === bytes.byteLength) return 'stl';
  }
  if (isAsciiStl(bytes)) return 'stl';

  // Some legacy DICOM files lack the 128-byte preamble
  if (bytes.length > 64) {
    try {
      const ds = dicomParser.parseDicom(bytes, { untilTag: 'x00280011' });
      if (getSafeUint16(ds, 'x00280010') > 0 && getSafeUint16(ds, 'x00280011') > 0) {
        return 'dicom';
      }
    } catch {
      // not DICOM
    }
  }

  return 'unknown';
}

function decodeRleLossless(fragment: Uint8Array, rows: number, cols: number, samplesPerPixel: number): Uint8Array {
  const view = new DataView(fragment.buffer, fragment.byteOffset, fragment.byteLength);
  const numSegments = view.getUint32(0, true);
  const pixelCount = rows * cols;
  const out = new Uint8Array(pixelCount * numSegments);

  for (let s = 0; s < numSegments; s++) {
    const start = view.getUint32(4 + s * 4, true);
    const end = s + 1 < numSegments ? view.getUint32(4 + (s + 1) * 4, true) : fragment.byteLength;
    let src = start;
    let dst = 0;
    const plane = new Uint8Array(pixelCount);

    while (src < end && dst < pixelCount) {
      const n = (fragment[src++] << 24) >> 24; // signed int8
      if (n >= 0 && n <= 127) {
        const count = n + 1;
        for (let i = 0; i < count && src < end && dst < pixelCount; i++) {
          plane[dst++] = fragment[src++];
        }
      } else if (n >= -127 && n <= -1) {
        const count = 1 - n;
        const val = fragment[src++];
        for (let i = 0; i < count && dst < pixelCount; i++) {
          plane[dst++] = val;
        }
      }
    }

    // Store plane interleaved by segment (little-endian for 16-bit mono)
    for (let i = 0; i < pixelCount; i++) {
      if (numSegments === 2 && samplesPerPixel === 1) {
        // High byte is segment 0, low byte is segment 1 in DICOM RLE
        out[i * 2 + (1 - s)] = plane[i];
      } else {
        out[i * numSegments + s] = plane[i];
      }
    }
  }
  return out;
}

function getEncapsulatedPixelBytes(ds: DataSet, pixelEl: dicomParser.Element): Uint8Array {
  if (!pixelEl.encapsulatedPixelData) {
    return ds.byteArray.subarray(pixelEl.dataOffset, pixelEl.dataOffset + pixelEl.length);
  }
  const basicOffsetTable = dicomParser.readEncapsulatedPixelDataFromFragments(
    ds,
    pixelEl,
    0,
    pixelEl.fragments?.length || 1
  );
  return basicOffsetTable;
}

function extractTags(ds: DataSet): DicomTagEntry[] {
  const entries: DicomTagEntry[] = [];
  for (const tag of Object.keys(ds.elements)) {
    if (tag === 'x7fe00010' || tag === 'x00041220') continue;
    const el = ds.elements[tag];
    if (!el || el.length > 512) continue;
    const group = tag.slice(1, 5).toUpperCase();
    const elem = tag.slice(5, 9).toUpperCase();
    const name = KNOWN_TAG_NAMES[tag] || `Tag (${group},${elem})`;
    const isPii = PII_TAGS.has(tag);
    let value = '';
    if (el.vr === 'US' || el.vr === 'SS') {
      value = String(el.vr === 'US' ? ds.uint16(tag) ?? '' : ds.int16(tag) ?? '');
    } else if (el.vr === 'UL' || el.vr === 'SL') {
      value = String(el.vr === 'UL' ? ds.uint32(tag) ?? '' : ds.int32(tag) ?? '');
    } else if (el.vr === 'OB' || el.vr === 'OW' || el.vr === 'OF') {
      value = `<${el.length} Bytes>`;
    } else {
      value = getSafeString(ds, tag);
    }
    if (!value && !el.vr) continue;
    entries.push({
      tag: `(${group},${elem})`,
      name,
      vr: el.vr || 'UN',
      value: isPii ? (value ? '•••••• (verborgen)' : '—') : value || '—',
      isPrivateOrPii: isPii,
    });
  }
  return entries.sort((a, b) => a.tag.localeCompare(b.tag));
}

function computeScalarStats(data: Float32Array): { minVal: number; maxVal: number; p02: number; p98: number } {
  let minVal = Infinity;
  let maxVal = -Infinity;
  const step = Math.max(1, Math.floor(data.length / 8000));
  const sample: number[] = [];
  for (let i = 0; i < data.length; i++) {
    const v = data[i];
    if (v < minVal) minVal = v;
    if (v > maxVal) maxVal = v;
    if (i % step === 0) sample.push(v);
  }
  if (!Number.isFinite(minVal)) {
    return { minVal: 0, maxVal: 255, p02: 0, p98: 255 };
  }
  sample.sort((a, b) => a - b);
  const p02 = sample[Math.floor(sample.length * 0.02)] ?? minVal;
  const p98 = sample[Math.floor(sample.length * 0.98)] ?? maxVal;
  return { minVal, maxVal, p02, p98 };
}

export async function parseDicomFile(buffer: ArrayBuffer, filename: string, id: string = crypto.randomUUID()): Promise<ParsedSlice> {
  const bytes = new Uint8Array(buffer);
  const ds = dicomParser.parseDicom(bytes);

  const transferSyntaxUid = getSafeString(ds, 'x00020010') || '1.2.840.10008.1.2';
  const rows = getSafeUint16(ds, 'x00280010', 0);
  const columns = getSafeUint16(ds, 'x00280011', 0);
  const samplesPerPixel = getSafeUint16(ds, 'x00280002', 1);
  const bitsAllocated = getSafeUint16(ds, 'x00280100', 16);
  const bitsStored = getSafeUint16(ds, 'x00280101', bitsAllocated);
  const highBit = getSafeUint16(ds, 'x00280102', bitsStored - 1);
  const pixelRepresentation = getSafeUint16(ds, 'x00280103', 0);
  const photometric = getSafeString(ds, 'x00280004') || 'MONOCHROME2';
  const rescaleSlope = parseNumberList(getSafeString(ds, 'x00281053'))[0] ?? 1;
  const rescaleIntercept = parseNumberList(getSafeString(ds, 'x00281052'))[0] ?? 0;
  const wcList = parseNumberList(getSafeString(ds, 'x00281050'));
  const wwList = parseNumberList(getSafeString(ds, 'x00281051'));
  const psList = parseNumberList(getSafeString(ds, 'x00280030'));
  const ippList = parseNumberList(getSafeString(ds, 'x00200032'));
  const iopList = parseNumberList(getSafeString(ds, 'x00200037'));
  const instList = parseNumberList(getSafeString(ds, 'x00200013'));
  const slList = parseNumberList(getSafeString(ds, 'x00201041'));
  const stList = parseNumberList(getSafeString(ds, 'x00180050'));
  const sbsList = parseNumberList(getSafeString(ds, 'x00180088'));
  const numFrames = parseNumberList(getSafeString(ds, 'x00280008'))[0] ?? 1;
  const patientNameRaw = getSafeString(ds, 'x00100010');
  const patientIdRaw = getSafeString(ds, 'x00100020');

  if (!rows || !columns) {
    throw new Error('DICOM enthält keine gültigen Bilddimensionen (Rows/Columns).');
  }

  const pixelEl = ds.elements.x7fe00010;
  if (!pixelEl) {
    throw new Error('DICOM enthält keine Pixeldaten (7FE0,0010).');
  }

  const pixelCount = rows * columns;
  let scalarData: Float32Array | undefined;
  let rgbaData: Uint8ClampedArray | undefined;

  const isBigEndian = transferSyntaxUid === '1.2.840.10008.1.2.2';
  const isRle = transferSyntaxUid === '1.2.840.10008.1.2.5';
  const isJpegLossless =
    transferSyntaxUid === '1.2.840.10008.1.2.4.57' ||
    transferSyntaxUid === '1.2.840.10008.1.2.4.70';
  const isJpegBaseline =
    transferSyntaxUid === '1.2.840.10008.1.2.4.50' ||
    transferSyntaxUid === '1.2.840.10008.1.2.4.51';

  let rawPixels: Uint8Array | null = null;

  if (isJpegBaseline && typeof createImageBitmap === 'function') {
    const encoded = getEncapsulatedPixelBytes(ds, pixelEl);
    const jpegBlob = new Blob([encoded.slice()], { type: 'image/jpeg' });
    const bmp = await createImageBitmap(jpegBlob);
    const canvas = document.createElement('canvas');
    canvas.width = columns;
    canvas.height = rows;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D Kontext nicht verfügbar.');
    ctx.drawImage(bmp, 0, 0, columns, rows);
    const imgData = ctx.getImageData(0, 0, columns, rows);
    bmp.close();
    if (samplesPerPixel >= 3 || photometric === 'RGB' || photometric.startsWith('YBR')) {
      rgbaData = imgData.data;
    } else {
      scalarData = new Float32Array(pixelCount);
      for (let i = 0; i < pixelCount; i++) {
        scalarData[i] = imgData.data[i * 4] * rescaleSlope + rescaleIntercept;
      }
    }
  } else if (isJpegLossless) {
    const encoded = getEncapsulatedPixelBytes(ds, pixelEl);
    const decoder = new (jpegLossless as unknown as { Decoder: new () => { decode: (buf: ArrayBuffer, off: number, len: number, bytesPerEl?: number) => ArrayBuffer } }).Decoder();
    const decodedBuf = decoder.decode(
      encoded.buffer as ArrayBuffer,
      encoded.byteOffset,
      encoded.byteLength,
      bitsAllocated > 8 ? 2 : 1
    );
    rawPixels = new Uint8Array(decodedBuf);
  } else if (isRle) {
    const encoded = getEncapsulatedPixelBytes(ds, pixelEl);
    rawPixels = decodeRleLossless(encoded, rows, columns, samplesPerPixel);
  } else {
    rawPixels = getEncapsulatedPixelBytes(ds, pixelEl);
  }

  if (rawPixels) {
    if (samplesPerPixel >= 3 && photometric === 'RGB') {
      rgbaData = new Uint8ClampedArray(pixelCount * 4);
      for (let i = 0; i < pixelCount; i++) {
        rgbaData[i * 4] = rawPixels[i * 3];
        rgbaData[i * 4 + 1] = rawPixels[i * 3 + 1];
        rgbaData[i * 4 + 2] = rawPixels[i * 3 + 2];
        rgbaData[i * 4 + 3] = 255;
      }
    } else {
      scalarData = new Float32Array(pixelCount);
      const view = new DataView(rawPixels.buffer, rawPixels.byteOffset, rawPixels.byteLength);
      const mask = bitsStored < 16 ? (1 << bitsStored) - 1 : 0xffff;
      if (bitsAllocated === 8) {
        for (let i = 0; i < pixelCount && i < rawPixels.byteLength; i++) {
          const val = pixelRepresentation === 1 ? view.getInt8(i) : view.getUint8(i);
          scalarData[i] = val * rescaleSlope + rescaleIntercept;
        }
      } else {
        for (let i = 0; i < pixelCount && i * 2 + 1 < rawPixels.byteLength; i++) {
          let val: number;
          if (pixelRepresentation === 1) {
            val = view.getInt16(i * 2, !isBigEndian);
          } else {
            val = view.getUint16(i * 2, !isBigEndian);
            if (bitsStored < 16) {
              val = val & mask;
            }
          }
          scalarData[i] = val * rescaleSlope + rescaleIntercept;
        }
      }
    }
  }

  let minVal = 0;
  let maxVal = 255;
  let defaultWc = 128;
  let defaultWw = 256;

  if (scalarData) {
    const stats = computeScalarStats(scalarData);
    minVal = stats.minVal;
    maxVal = stats.maxVal;
    const autoWw = Math.max(1, stats.p98 - stats.p02);
    const autoWc = stats.p02 + autoWw / 2;
    defaultWc = wcList.length > 0 ? wcList[0] : autoWc;
    defaultWw = wwList.length > 0 ? Math.max(1, wwList[0]) : autoWw;
  }

  const metadata: DicomMetadata = {
    modality: getSafeString(ds, 'x00080060') || 'OT',
    manufacturer: getSafeString(ds, 'x00080070') || '—',
    studyDescription: getSafeString(ds, 'x00081030') || 'Unbenannte Studie',
    seriesDescription: getSafeString(ds, 'x0008103e') || 'Standard-Serie',
    bodyPart: getSafeString(ds, 'x00180015') || '',
    studyInstanceUid: getSafeString(ds, 'x0020000d') || '',
    seriesInstanceUid: getSafeString(ds, 'x0020000e') || '',
    sopClassUid: getSafeString(ds, 'x00080016') || getSafeString(ds, 'x00020002') || '',
    transferSyntaxUid,
    instanceNumber: instList.length > 0 ? instList[0] : null,
    sliceLocation: slList.length > 0 ? slList[0] : null,
    sliceThickness: stList.length > 0 ? stList[0] : null,
    spacingBetweenSlices: sbsList.length > 0 ? sbsList[0] : null,
    imagePositionPatient:
      ippList.length >= 3 ? [ippList[0], ippList[1], ippList[2]] : null,
    imageOrientationPatient:
      iopList.length >= 6
        ? [iopList[0], iopList[1], iopList[2], iopList[3], iopList[4], iopList[5]]
        : null,
    pixelSpacing: psList.length >= 2 ? [psList[0], psList[1]] : null,
    rows,
    columns,
    samplesPerPixel,
    photometricInterpretation: photometric,
    bitsAllocated,
    bitsStored,
    highBit,
    pixelRepresentation,
    windowCenter: defaultWc,
    windowWidth: defaultWw,
    rescaleSlope,
    rescaleIntercept,
    numberOfFrames: numFrames,
    studyDate: getSafeString(ds, 'x00080020') || '',
    patientNameMasked: patientNameRaw ? 'Anonymisiert' : '—',
    patientNameRaw,
    patientIdRaw,
    isDicom: true,
  };

  return {
    id,
    filename,
    kind: 'dicom',
    metadata,
    scalarData,
    rgbaData,
    minVal,
    maxVal,
    tags: extractTags(ds),
    rawSize: buffer.byteLength,
  };
}

export async function parseStandardImage(
  buffer: ArrayBuffer,
  filename: string,
  mimeType = 'image/png',
  id: string = crypto.randomUUID()
): Promise<ParsedSlice> {
  const blob = new Blob([buffer], { type: mimeType });
  const bmp = await createImageBitmap(blob);
  const canvas = document.createElement('canvas');
  canvas.width = bmp.width;
  canvas.height = bmp.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D Kontext nicht verfügbar.');
  ctx.drawImage(bmp, 0, 0);
  const imgData = ctx.getImageData(0, 0, bmp.width, bmp.height);
  bmp.close();

  const metadata: DicomMetadata = {
    modality: 'IMG',
    manufacturer: '—',
    studyDescription: 'Bildimport',
    seriesDescription: filename,
    bodyPart: '',
    studyInstanceUid: '',
    seriesInstanceUid: '',
    sopClassUid: '',
    transferSyntaxUid: 'Standard-Bild',
    instanceNumber: 1,
    sliceLocation: null,
    sliceThickness: null,
    spacingBetweenSlices: null,
    imagePositionPatient: null,
    imageOrientationPatient: null,
    pixelSpacing: null,
    rows: imgData.height,
    columns: imgData.width,
    samplesPerPixel: 4,
    photometricInterpretation: 'RGBA',
    bitsAllocated: 8,
    bitsStored: 8,
    highBit: 7,
    pixelRepresentation: 0,
    windowCenter: 128,
    windowWidth: 256,
    rescaleSlope: 1,
    rescaleIntercept: 0,
    numberOfFrames: 1,
    studyDate: '',
    patientNameMasked: '—',
    patientNameRaw: '',
    patientIdRaw: '',
    isDicom: false,
  };

  return {
    id,
    filename,
    kind: 'image',
    metadata,
    rgbaData: imgData.data,
    minVal: 0,
    maxVal: 255,
    tags: [
      { tag: '(IMG)', name: 'Dateiname', vr: 'ST', value: filename },
      { tag: '(IMG)', name: 'Auflösung', vr: 'IS', value: `${imgData.width} × ${imgData.height} px` },
      { tag: '(IMG)', name: 'Dateigröße', vr: 'IS', value: `${(buffer.byteLength / 1024).toFixed(1)} KB` },
    ],
    rawSize: buffer.byteLength,
  };
}

export function parseDicomDir(buffer: ArrayBuffer, filename = 'DICOMDIR'): ParsedDicomDir {
  const bytes = new Uint8Array(buffer);
  const ds = dicomParser.parseDicom(bytes);
  const seq = ds.elements.x00041220;
  const studies: DicomDirStudy[] = [];
  let currentStudy: DicomDirStudy | null = null;
  let currentSeries: DicomDirSeries | null = null;
  let currentPatientMasked = 'Anonymisiert';
  let totalSeries = 0;
  let totalImages = 0;
  let rawDataCount = 0;

  if (seq && Array.isArray(seq.items)) {
    for (const item of seq.items) {
      const ids = item.dataSet;
      if (!ids) continue;
      const recType = getSafeString(ids, 'x00041430').toUpperCase();
      if (recType === 'PATIENT') {
        const pn = getSafeString(ids, 'x00100010');
        currentPatientMasked = pn ? 'Anonymisiert' : '—';
      } else if (recType === 'STUDY') {
        currentStudy = {
          studyDate: getSafeString(ids, 'x00080020'),
          description: getSafeString(ids, 'x00081030') || 'DICOM-Studie',
          patientMasked: currentPatientMasked,
          series: [],
        };
        studies.push(currentStudy);
        currentSeries = null;
      } else if (recType === 'SERIES') {
        if (!currentStudy) {
          currentStudy = {
            studyDate: '',
            description: 'DICOM-Studie',
            patientMasked: currentPatientMasked,
            series: [],
          };
          studies.push(currentStudy);
        }
        currentSeries = {
          seriesNumber: getSafeString(ids, 'x00200011') || String(currentStudy.series.length + 1),
          modality: getSafeString(ids, 'x00080060') || 'OT',
          description: getSafeString(ids, 'x0008103e') || 'Serie',
          images: [],
        };
        currentStudy.series.push(currentSeries);
        totalSeries++;
      } else if (recType === 'IMAGE') {
        if (!currentSeries) {
          if (!currentStudy) {
            currentStudy = { studyDate: '', description: 'DICOM-Studie', patientMasked: '—', series: [] };
            studies.push(currentStudy);
          }
          currentSeries = { seriesNumber: '1', modality: 'OT', description: 'Bilder', images: [] };
          currentStudy.series.push(currentSeries);
          totalSeries++;
        }
        currentSeries.images.push({
          refFileId: getSafeString(ids, 'x00041500'),
          instanceNumber: getSafeString(ids, 'x00200013'),
          sopClassUid: getSafeString(ids, 'x00041510'),
        });
        totalImages++;
      } else if (recType === 'RAW DATA') {
        rawDataCount++;
      }
    }
  }

  return { filename, studies, totalSeries, totalImages, rawDataCount };
}

function getSliceSortPosition(slice: ParsedSlice): number | null {
  const ipp = slice.metadata.imagePositionPatient;
  const iop = slice.metadata.imageOrientationPatient;
  if (ipp && iop) {
    // Normal vector = rowDir x colDir
    const nx = iop[1] * iop[5] - iop[2] * iop[4];
    const ny = iop[2] * iop[3] - iop[0] * iop[5];
    const nz = iop[0] * iop[4] - iop[1] * iop[3];
    return ipp[0] * nx + ipp[1] * ny + ipp[2] * nz;
  }
  if (slice.metadata.sliceLocation !== null) return slice.metadata.sliceLocation;
  return null;
}

export function sortSeriesSlices(slices: ParsedSlice[]): ParsedSlice[] {
  return [...slices].sort((a, b) => {
    const posA = getSliceSortPosition(a);
    const posB = getSliceSortPosition(b);
    if (posA !== null && posB !== null && Math.abs(posA - posB) > 1e-4) {
      return posA - posB;
    }
    const instA = a.metadata.instanceNumber;
    const instB = b.metadata.instanceNumber;
    if (instA !== null && instB !== null && instA !== instB) {
      return instA - instB;
    }
    return a.filename.localeCompare(b.filename, undefined, { numeric: true });
  });
}

export function buildVolumeFromSlices(slices: ParsedSlice[]): Volume3D | null {
  const scalarSlices = sortSeriesSlices(slices).filter((s) => s.scalarData && s.scalarData.length > 0);
  if (scalarSlices.length === 0) return null;

  const first = scalarSlices[0];
  const width = first.metadata.columns;
  const height = first.metadata.rows;
  const compatible = scalarSlices.filter(
    (s) => s.metadata.columns === width && s.metadata.rows === height && s.scalarData
  );
  if (compatible.length === 0) return null;

  const depth = compatible.length;
  const sliceSize = width * height;
  const data = new Float32Array(sliceSize * depth);
  let minVal = Infinity;
  let maxVal = -Infinity;

  for (let z = 0; z < depth; z++) {
    const src = compatible[z].scalarData!;
    data.set(src, z * sliceSize);
    for (let i = 0; i < src.length; i++) {
      if (src[i] < minVal) minVal = src[i];
      if (src[i] > maxVal) maxVal = src[i];
    }
  }

  const spacingY = first.metadata.pixelSpacing?.[0] || 1;
  const spacingX = first.metadata.pixelSpacing?.[1] || 1;
  let spacingZ = first.metadata.spacingBetweenSlices || first.metadata.sliceThickness || 1.5;

  if (compatible.length >= 2) {
    const p0 = getSliceSortPosition(compatible[0]);
    const p1 = getSliceSortPosition(compatible[1]);
    if (p0 !== null && p1 !== null && Math.abs(p1 - p0) > 0.05) {
      spacingZ = Math.abs(p1 - p0);
    }
  }

  const range = Math.max(1e-5, maxVal - minVal);
  const normalized = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i++) {
    normalized[i] = Math.max(0, Math.min(255, Math.round(((data[i] - minVal) / range) * 255)));
  }

  return {
    width,
    height,
    depth,
    spacingX,
    spacingY,
    spacingZ,
    data,
    normalized,
    minVal,
    maxVal,
    windowCenter: first.metadata.windowCenter,
    windowWidth: first.metadata.windowWidth,
    modality: first.metadata.modality,
  };
}
