import { createReadStream } from 'node:fs';
import { open, rename } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { join } from 'node:path';

export const LIMITS = Object.freeze({ bytes: 64 * 1024 * 1024, frames: 300, pixelsPerFrame: 4096, samples: 600000, points: 200000 });
const fail = message => { throw new Error(message); };
const finite = value => typeof value === 'number' && Number.isFinite(value);
const byte = value => Number.isInteger(value) && value >= 0 && value <= 255;

export function project(frame, pixel) {
  const { fx, fy, cx, cy, cameraToWorld } = frame;
  const m = cameraToWorld?.values;
  if (![fx, fy, cx, cy].every(finite) || fx <= 0 || fy <= 0 || !Array.isArray(m) || m.length !== 16 || !m.every(finite)) fail('Invalid camera calibration');
  if (![pixel?.x, pixel?.y, pixel?.depth].every(finite) || !byte(pixel?.confidence) || ![pixel?.color?.r, pixel?.color?.g, pixel?.color?.b].every(byte)) fail('Invalid depth sample');
  if (pixel.confidence !== 2 || pixel.depth < 0.2 || pixel.depth > 5) return null;
  if (Math.abs(m[3]) > 0.0001 || Math.abs(m[7]) > 0.0001 || Math.abs(m[11]) > 0.0001 || Math.abs(m[15] - 1) > 0.0001) fail('Non-affine camera pose');
  const x = (pixel.x - cx) * pixel.depth / fx;
  const y = -(pixel.y - cy) * pixel.depth / fy;
  const z = -pixel.depth;
  const p = [m[0]*x + m[4]*y + m[8]*z + m[12], m[1]*x + m[5]*y + m[9]*z + m[13], m[2]*x + m[6]*y + m[10]*z + m[14]];
  if (!p.every(n => finite(n) && Math.abs(n) < 10000)) fail('Invalid world coordinate');
  return p;
}

export async function reconstruct(input, folder, limits = LIMITS) {
  const voxels = new Map();
  let lineNumber = 0, frames = 0, samples = 0, accepted = 0, bytes = 0;
  const stream = createReadStream(input);
  // NDJSON keeps frame parsing bounded; total bytes are bounded at upload and again here.
  stream.on('data', chunk => { bytes += chunk.length; if (bytes > limits.bytes) stream.destroy(new Error('Capture exceeds byte limit')); });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  const streamError = error => lines.close();
  stream.on('error', streamError);
  try {
    for await (const line of lines) {
      if (line.length > 2 * 1024 * 1024) fail('Frame exceeds line limit');
      let value;
      try { value = JSON.parse(line); } catch { fail('Invalid capture JSON'); }
      if (lineNumber++ === 0) {
        if (value.version !== 1 || value.kind !== '3117-depth-frames' || value.units !== 'metres' || value.coordinates !== 'ARKit-Y-up') fail('Unsupported capture format');
        continue;
      }
      if (++frames > limits.frames || !Array.isArray(value.pixels) || !value.pixels.length || value.pixels.length > limits.pixelsPerFrame) fail('Invalid frame or frame limit exceeded');
      samples += value.pixels.length;
      if (samples > limits.samples) fail('Capture exceeds sample limit');
      for (const pixel of value.pixels) {
        const p = project(value, pixel);
        if (!p) continue;
        accepted++;
        const key = p.map(n => Math.floor(n / 0.02)).join(',');
        const rgb = [pixel.color.r, pixel.color.g, pixel.color.b];
        const cell = voxels.get(key);
        if (cell) {
          const weight = Math.min(cell.n, 255);
          cell.p = cell.p.map((n, i) => (n * weight + p[i]) / (weight + 1));
          cell.rgb = cell.rgb.map((n, i) => (n * weight + rgb[i]) / (weight + 1));
          cell.n = Math.min(cell.n + 1, 256);
        } else {
          if (voxels.size >= limits.points) fail('Point limit exceeded; scan a smaller area');
          voxels.set(key, { p, rgb, n: 1 });
        }
      }
    }
    if (stream.errored) throw stream.errored;
  } finally { lines.close(); stream.destroy(); }
  if (!frames || !voxels.size) fail('No usable high-confidence depth');
  const ply = await open(join(folder, 'result.ply.partial'), 'w');
  const xyz = await open(join(folder, 'result.xyz.partial'), 'w');
  try {
    await ply.writeFile(`ply\nformat ascii 1.0\ncomment 3117 server depth reconstruction; 0.02 m voxel averaging; no drift correction\ncomment units metres; local ARKit Y-up; RGB approximation\nelement vertex ${voxels.size}\nproperty float x\nproperty float y\nproperty float z\nproperty uchar red\nproperty uchar green\nproperty uchar blue\nend_header\n`);
    let pBuffer = '', xBuffer = '';
    for (const cell of voxels.values()) {
      const coordinates = cell.p.map(n => n.toFixed(6)).join(' ');
      pBuffer += `${coordinates} ${cell.rgb.map(n => Math.max(0, Math.min(255, Math.round(n)))).join(' ')}\n`;
      xBuffer += `${coordinates}\n`;
      if (pBuffer.length > 65536) { await ply.writeFile(pBuffer); await xyz.writeFile(xBuffer); pBuffer = ''; xBuffer = ''; }
    }
    await ply.writeFile(pBuffer); await xyz.writeFile(xBuffer);
    await ply.sync(); await xyz.sync();
  } finally { await ply.close(); await xyz.close(); }
  await rename(join(folder, 'result.ply.partial'), join(folder, 'result.ply'));
  await rename(join(folder, 'result.xyz.partial'), join(folder, 'result.xyz'));
  return { frames, samples, acceptedSamples: accepted, pointCount: voxels.size, voxelMetres: 0.02, units: 'metres', coordinates: 'ARKit-Y-up' };
}
