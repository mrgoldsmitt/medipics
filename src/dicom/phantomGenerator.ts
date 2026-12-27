import type { ParsedSlice, DicomMetadata } from './dicomEngine';

/**
 * Generates an anonymized, procedural 3D Brain/Head MRI phantom series in memory
 * so users can immediately explore 2D Window/Level, Measurements, 3-Plane MPR,
 * and WebGL2 3D Volume Raymarching (MIP / AIP / Isosurface) without uploading real files.
 */
export function generateBrainPhantomSeries(sliceCount = 32, size = 128): ParsedSlice[] {
  const slices: ParsedSlice[] = [];
  const halfZ = (sliceCount - 1) / 2;

  for (let z = 0; z < sliceCount; z++) {
    const zn = (z - halfZ) / halfZ; // -1..1
    const data = new Float32Array(size * size);
    let minVal = Infinity;
    let maxVal = -Infinity;

    for (let y = 0; y < size; y++) {
      const yn = (y / (size - 1)) * 2 - 1;
      for (let x = 0; x < size; x++) {
        const xn = (x / (size - 1)) * 2 - 1;

        // Outer skull / scalp ellipsoid
        const rHead = (xn * xn) / 0.56 + (yn * yn) / 0.72 + (zn * zn) / 0.85;
        // Inner cranial cavity (CSF gap)
        const rBrain = (xn * xn) / 0.44 + (yn * yn) / 0.58 + (zn * zn) / 0.68;
        // Deep white matter core
        const rWhite = (xn * xn) / 0.25 + (yn * yn) / 0.34 + (zn * zn) / 0.42;
        // Lateral ventricles (bilateral dark butterflies)
        const vx = Math.abs(xn) - 0.14;
        const rVentricle = (vx * vx) / 0.012 + ((yn + 0.04) * (yn + 0.04)) / 0.045 + ((zn - 0.05) * (zn - 0.05)) / 0.08;
        // Focal hyperintense structure for visual landmarking in MIP/3D
        const rMarker = (xn - 0.22) ** 2 / 0.008 + (yn - 0.18) ** 2 / 0.008 + (zn - 0.12) ** 2 / 0.012;

        // Subtle cortical gyri ripple
        const ripple =
          Math.sin(xn * 18 + zn * 4) * Math.cos(yn * 18 - zn * 3) * 28 +
          Math.sin((xn + yn) * 14) * 16;

        let val = 8; // air background noise floor
        if (rHead < 1.0 && rHead > 0.82) {
          val = 680; // scalp / skin
        } else if (rHead <= 0.82 && rBrain >= 1.0) {
          val = 120; // skull bone
        } else if (rBrain < 1.0) {
          val = 390 + ripple; // gray matter cortex
          if (rWhite < 1.0) {
            val = 640 + ripple * 0.45; // white matter
          }
          if (rVentricle < 1.0) {
            val = 95; // CSF ventricle
          }
          if (rMarker < 1.0) {
            val = 980; // bright vessel / landmark
          }
        }

        // Gentle deterministic micro-texture
        val += ((Math.sin(x * 12.9898 + y * 78.233 + z * 37.719) * 43758.5453) % 1) * 10;
        const clamped = Math.max(0, Math.round(val));
        data[y * size + x] = clamped;
        if (clamped < minVal) minVal = clamped;
        if (clamped > maxVal) maxVal = clamped;
      }
    }

    const metadata: DicomMetadata = {
      modality: 'MR',
      manufacturer: 'MediPics Phantom',
      studyDescription: 'Demo 3D-MRT Kopf-Phantom',
      seriesDescription: 'T1w Axial 3D-Demo',
      bodyPart: 'HEAD',
      studyInstanceUid: '1.2.826.0.1.3680043.10.9999.1',
      seriesInstanceUid: '1.2.826.0.1.3680043.10.9999.1.1',
      sopClassUid: '1.2.840.10008.5.1.4.1.1.4',
      transferSyntaxUid: '1.2.840.10008.1.2.1',
      instanceNumber: z + 1,
      sliceLocation: z * 2.5 - 40,
      sliceThickness: 2.5,
      spacingBetweenSlices: 2.5,
      imagePositionPatient: [-110, -110, z * 2.5 - 40],
      imageOrientationPatient: [1, 0, 0, 0, 1, 0],
      pixelSpacing: [1.72, 1.72],
      rows: size,
      columns: size,
      samplesPerPixel: 1,
      photometricInterpretation: 'MONOCHROME2',
      bitsAllocated: 16,
      bitsStored: 12,
      highBit: 11,
      pixelRepresentation: 0,
      windowCenter: 420,
      windowWidth: 760,
      rescaleSlope: 1,
      rescaleIntercept: 0,
      numberOfFrames: 1,
      studyDate: '20261227',
      patientNameMasked: 'DEMO-PHANTOM',
      patientNameRaw: 'DEMO-PHANTOM',
      patientIdRaw: 'PHANTOM-001',
      isDicom: true,
    };

    slices.push({
      id: `phantom-${z + 1}`,
      filename: `PHANTOM_${String(z + 1).padStart(2, '0')}.dcm`,
      kind: 'dicom',
      metadata,
      scalarData: data,
      minVal,
      maxVal,
      tags: [
        { tag: '(0008,0060)', name: 'Modality', vr: 'CS', value: 'MR' },
        { tag: '(0008,1030)', name: 'StudyDescription', vr: 'LO', value: 'Demo 3D-MRT Kopf-Phantom' },
        { tag: '(0020,0013)', name: 'InstanceNumber', vr: 'IS', value: String(z + 1) },
        { tag: '(0028,0010)', name: 'Rows', vr: 'US', value: String(size) },
        { tag: '(0028,0011)', name: 'Columns', vr: 'US', value: String(size) },
        { tag: '(0028,0030)', name: 'PixelSpacing', vr: 'DS', value: '1.72\\1.72' },
        { tag: '(0018,0050)', name: 'SliceThickness', vr: 'DS', value: '2.5' },
      ],
      rawSize: data.byteLength,
    });
  }

  return slices;
}
