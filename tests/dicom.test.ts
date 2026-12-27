import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  buildVolumeFromSlices,
  detectFileKind,
  parseDicomDir,
  parseDicomFile,
  sortSeriesSlices,
} from '../src/dicom/dicomEngine';
import { generateBrainPhantomSeries } from '../src/dicom/phantomGenerator';

const SAMPLE_DIR = 'C:/Users/s_sch/.gemini/antigravity/brain/9cfebfca-61ba-4b60-899c-37ee4ebf3229/.user_uploaded';
const SAMPLE_DICOMDIR = `${SAMPLE_DIR}/media_1798372915599_36f3b417`;
const SAMPLE_63 = `${SAMPLE_DIR}/media_1798372945495_0297d0e8`;
const SAMPLE_64 = `${SAMPLE_DIR}/media_1798372945413_95abb07f`;

function readArrayBuffer(p: string): ArrayBuffer {
  const buf = fs.readFileSync(p);
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

describe('DICOM & Volume Engine', () => {
  it('generates procedural 3D Brain MRI phantom and builds volume', () => {
    const slices = generateBrainPhantomSeries(16, 64);
    expect(slices).toHaveLength(16);
    const vol = buildVolumeFromSlices(slices);
    expect(vol).not.toBeNull();
    expect(vol!.width).toBe(64);
    expect(vol!.height).toBe(64);
    expect(vol!.depth).toBe(16);
    expect(vol!.normalized.length).toBe(64 * 64 * 16);
    expect(vol!.maxVal).toBeGreaterThan(vol!.minVal);
  });

  const hasSamples =
    fs.existsSync(SAMPLE_DICOMDIR) && fs.existsSync(SAMPLE_63) && fs.existsSync(SAMPLE_64);

  it.skipIf(!hasSamples)('parses real attached DICOMDIR and extensionless MR slices 63 & 64 (non-PII checks only)', async () => {
    const ddBuf = readArrayBuffer(SAMPLE_DICOMDIR);
    expect(detectFileKind(ddBuf, 'DICOMDIR')).toBe('dicomdir');
    const dd = parseDicomDir(ddBuf, 'DICOMDIR');
    expect(dd.studies.length).toBeGreaterThanOrEqual(1);
    expect(dd.totalSeries).toBe(18);
    expect(dd.totalImages).toBe(155);

    const b63 = readArrayBuffer(SAMPLE_63);
    const b64 = readArrayBuffer(SAMPLE_64);
    expect(detectFileKind(b63, '63')).toBe('dicom');
    expect(detectFileKind(b64, '64')).toBe('dicom');

    const s64 = await parseDicomFile(b64, '64');
    const s63 = await parseDicomFile(b63, '63');

    expect(s63.metadata.modality).toBe('MR');
    expect(s63.metadata.rows).toBe(336);
    expect(s63.metadata.columns).toBe(336);
    expect(s63.scalarData?.length).toBe(336 * 336);
    expect(s63.metadata.pixelSpacing?.[0]).toBeCloseTo(0.744, 2);
    expect(s63.metadata.instanceNumber).toBe(23);
    expect(s64.metadata.instanceNumber).toBe(24);
    expect(s63.maxVal).toBeGreaterThan(0);
    expect(s64.maxVal).toBeGreaterThan(0);

    const sorted = sortSeriesSlices([s64, s63]);
    expect(sorted.map((s) => s.filename)).toEqual(['63', '64']);

    const vol = buildVolumeFromSlices(sorted);
    expect(vol).not.toBeNull();
    expect(vol!.depth).toBe(2);
    expect(vol!.width).toBe(336);
    expect(vol!.height).toBe(336);
  });
});
