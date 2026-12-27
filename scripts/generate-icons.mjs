import fs from 'node:fs';
import path from 'node:path';
import { Resvg } from '@resvg/resvg-js';

const ROOT = path.resolve(import.meta.dirname, '..');
const ASSETS_DIR = path.join(ROOT, 'public', 'assets');
const SVG_PATH = path.join(ASSETS_DIR, 'logo.svg');

const svgContent = fs.readFileSync(SVG_PATH, 'utf8');

function renderPng(size) {
  const resvg = new Resvg(svgContent, {
    fitTo: { mode: 'width', value: size },
    background: '#000000',
  });
  return resvg.render().asPng();
}

function buildIcoFromPng(pngBuf, size) {
  // Single-entry ICO header containing embedded PNG (supported by all modern browsers & Windows)
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type = icon
  header.writeUInt16LE(1, 4); // count = 1

  const entry = Buffer.alloc(16);
  entry.writeUInt8(size >= 256 ? 0 : size, 0); // width
  entry.writeUInt8(size >= 256 ? 0 : size, 1); // height
  entry.writeUInt8(0, 2); // color palette
  entry.writeUInt8(0, 3); // reserved
  entry.writeUInt16LE(1, 4); // color planes
  entry.writeUInt16LE(32, 6); // bits per pixel
  entry.writeUInt32LE(pngBuf.length, 8); // image size
  entry.writeUInt32LE(22, 12); // offset = 6 + 16

  return Buffer.concat([header, entry, pngBuf]);
}

// Maskable variant uses full square background with no rounded corner transparency
const maskableSvg = svgContent.replace('rx="96"', 'rx="0"');
function renderMaskablePng(size) {
  const resvg = new Resvg(maskableSvg, {
    fitTo: { mode: 'width', value: size },
    background: '#000000',
  });
  return resvg.render().asPng();
}

const outputs = [
  ['favicon-dark-32.png', renderPng(32)],
  ['favicon-dark-64.png', renderPng(64)],
  ['apple-touch-icon-dark.png', renderMaskablePng(180)],
  ['icon-dark-192.png', renderMaskablePng(192)],
  ['icon-dark-512.png', renderMaskablePng(512)],
];

for (const [name, buf] of outputs) {
  const outPath = path.join(ASSETS_DIR, name);
  fs.writeFileSync(outPath, buf);
  console.log(`Generated ${name} (${buf.length} bytes)`);
}

const icoBuf = buildIcoFromPng(outputs[0][1], 32);
fs.writeFileSync(path.join(ASSETS_DIR, 'favicon-dark.ico'), icoBuf);
console.log(`Generated favicon-dark.ico (${icoBuf.length} bytes)`);
