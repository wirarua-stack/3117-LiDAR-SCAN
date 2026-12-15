import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const RTAB_LIMITS = Object.freeze({ inputBytes: 512 * 1024 * 1024, cloudBytes: 256 * 1024 * 1024,
  points: 2_000_000, previewPoints: 100_000, timeoutMs: 20 * 60_000, jobs: 10 });

// Inspect the retained COPY read-only. No SQL or executable arguments come from a scan.
export function validateDatabase(file) {
  const database = new DatabaseSync(file, { readOnly: true, allowExtension: false });
  try {
    database.exec('PRAGMA trusted_schema=OFF');
    const check = database.prepare('PRAGMA quick_check(1)').get();
    if (Object.values(check)[0] !== 'ok') throw new Error('Incomplete or corrupt SQLite database');
    const tables = database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('Admin','Node','Data')").all();
    if (tables.length !== 3) throw new Error('Not a supported RTAB-Map database');
    const version = database.prepare('SELECT version FROM Admin LIMIT 1').get()?.version;
    const nodeCount = database.prepare('SELECT COUNT(*) AS count FROM Node').get().count;
    if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version) || nodeCount < 1) throw new Error('RTAB-Map database has no captured nodes or valid version');
    return { version, nodeCount };
  } finally { database.close(); }
}

export function exportArguments(database, outputDirectory) {
  return ['--cloud', '--ascii', '--output', 'rtabmap', '--output_dir', outputDirectory,
    '--opt', '2', '--voxel', '0.02', '--decimation', '2', '--max_range', '5', '--threads', '2', database];
}

export async function runExporter({ executable, database, outputDirectory, signal, timeoutMs = RTAB_LIMITS.timeoutMs, spawnProcess = spawn }) {
  if (!isAbsolute(executable)) throw new Error('Set an absolute path to the trusted rtabmap-export executable');
  const log = await open(join(outputDirectory, 'export.log'), 'wx');
  let logged = 0;
  try {
    await new Promise((resolve, reject) => {
      const child = spawnProcess(executable, exportArguments(database, outputDirectory), {
        shell: false, windowsHide: true, cwd: outputDirectory, stdio: ['ignore', 'pipe', 'pipe'],
      });
      let reason;
      const stop = () => { reason = new Error('Processing stopped; original retained'); child.kill(); };
      const timeout = setTimeout(() => { reason = new Error('RTAB-Map processing exceeded 20 minutes; original retained'); child.kill(); }, timeoutMs);
      signal?.addEventListener('abort', stop, { once: true });
      if (signal?.aborted) stop();
      // Bound logs on disk. Consume all native output to avoid blocking the child.
      const chunks = [];
      const record = chunk => {
        const data = chunk.subarray(0, Math.max(0, 2 * 1024 * 1024 - logged));
        logged += data.length;
        if (data.length) chunks.push(Buffer.from(data));
      };
      child.stdout.on('data', record); child.stderr.on('data', record);
      child.once('error', error => { reason = new Error(`Cannot start RTAB-Map (${error.code ?? 'launch error'})`); });
      child.once('close', async code => {
        clearTimeout(timeout); signal?.removeEventListener('abort', stop);
        try {
          await log.writeFile(Buffer.concat(chunks));
          if (reason) throw reason;
          if (code !== 0) throw new Error(`RTAB-Map failed (exit ${code}); inspect the local export log`);
          resolve();
        } catch (error) { reject(error); }
      });
    });
  } finally { await log.close(); }
  return join(outputDirectory, 'rtabmap_cloud.ply');
}

// Bounded ASCII lines: readline alone can accumulate an unbounded malformed line.
async function* lines(file) {
  let pending = '';
  for await (const chunk of createReadStream(file, { encoding: 'utf8', highWaterMark: 64 * 1024 })) {
    pending += chunk;
    let end;
    while ((end = pending.indexOf('\n')) >= 0) {
      if (end > 8192) throw new Error('PLY line too long');
      yield pending.slice(0, end).replace(/\r$/, ''); pending = pending.slice(end + 1);
    }
    if (pending.length > 8192) throw new Error('PLY line too long');
  }
  if (pending) yield pending.replace(/\r$/, '');
}

// Keep the full exported PLY unchanged. Produce full XYZ plus a separate bounded web preview.
export async function prepareCloud(file, outputDirectory, limits = RTAB_LIMITS) {
  if ((await stat(file)).size > limits.cloudBytes) throw new Error('Exported PLY exceeds the 256 MiB limit');
  let header = true, headerLines = 0, ascii = false, vertex = false, seenVertex = false;
  let count = 0, read = 0, tailRows = 0, tailRead = 0, properties = [], columns, rgb, stride, previewCount = 0;
  let xyz, preview, xyzBuffer = '', previewBuffer = '';
  const minimum = [Infinity, Infinity, Infinity], maximum = [-Infinity, -Infinity, -Infinity];
  try {
    for await (const line of lines(file)) {
      const tokens = line.trim().split(/\s+/);
      if (header) {
        if (++headerLines > 128) throw new Error('PLY header too long');
        if (headerLines === 1) { if (line !== 'ply') throw new Error('Expected PLY'); continue; }
        if (tokens[0] === 'format') { if (line !== 'format ascii 1.0') throw new Error('Expected ASCII PLY'); ascii = true; }
        if (tokens[0] === 'element') {
          if (!seenVertex && tokens[1] !== 'vertex') throw new Error('PLY must start with vertices');
          vertex = tokens[1] === 'vertex';
          if (vertex) {
            if (seenVertex) throw new Error('Duplicate PLY vertex element');
            seenVertex = true; count = Number(tokens[2]);
            if (!Number.isInteger(count) || count < 1 || count > limits.points) throw new Error('Empty cloud or point limit exceeded');
          } else {
            const rows = Number(tokens[2]);
            // PCL's ASCII writer may append one camera record to an otherwise pure point cloud.
            if (tokens[1] === 'camera' && rows === 1 && tailRows === 0) tailRows = 1;
            else if (rows !== 0) throw new Error('Expected a point cloud, not a mesh');
          }
        }
        if (tokens[0] === 'property' && vertex) {
          if (tokens.length !== 3 || tokens[1] === 'list' || properties.includes(tokens[2])) throw new Error('Unsupported PLY property');
          properties.push(tokens[2]);
        }
        if (line === 'end_header') {
          if (!ascii || !seenVertex) throw new Error('Incomplete PLY header');
          columns = ['x','y','z'].map(name => properties.indexOf(name));
          if (columns.some(index => index < 0)) throw new Error('PLY has no XYZ coordinates');
          rgb = ['red','green','blue'].map(name => properties.indexOf(name));
          if (rgb.some(index => index < 0)) rgb = null;
          stride = Math.ceil(count / limits.previewPoints);
          previewCount = Math.ceil(count / stride);
          xyz = await open(join(outputDirectory, 'cloud.xyz'), 'wx');
          preview = await open(join(outputDirectory, 'preview.ply'), 'wx');
          await preview.writeFile(`ply\nformat ascii 1.0\ncomment 3117 preview only; every ${stride}th exported point\ncomment units metres; coordinates preserved from RTAB-Map; not survey validated\nelement vertex ${previewCount}\nproperty float x\nproperty float y\nproperty float z\n${rgb ? 'property uchar red\nproperty uchar green\nproperty uchar blue\n' : ''}end_header\n`);
          header = false;
        }
        continue;
      }
      if (!line.trim()) continue;
      if (read === count && tailRead < tailRows) { tailRead++; continue; }
      if (read >= count || tokens.length !== properties.length) throw new Error('PLY vertex count/properties mismatch');
      const coordinates = columns.map(index => Number(tokens[index]));
      if (!coordinates.every(n => Number.isFinite(n) && Math.abs(n) <= 1e6)) throw new Error('Invalid PLY coordinate');
      const color = rgb?.map(index => Number(tokens[index]));
      if (color && !color.every(n => Number.isInteger(n) && n >= 0 && n <= 255)) throw new Error('Invalid PLY color');
      coordinates.forEach((n, i) => { minimum[i] = Math.min(minimum[i], n); maximum[i] = Math.max(maximum[i], n); });
      const row = coordinates.map(n => n.toFixed(6)).join(' ');
      xyzBuffer += row + '\n';
      if (read % stride === 0) previewBuffer += row + (color ? ' ' + color.join(' ') : '') + '\n';
      read++;
      if (xyzBuffer.length > 65536) { await xyz.writeFile(xyzBuffer); xyzBuffer = ''; }
      if (previewBuffer.length > 65536) { await preview.writeFile(previewBuffer); previewBuffer = ''; }
    }
    if (header || read !== count || tailRead !== tailRows) throw new Error('Truncated PLY');
    await xyz.writeFile(xyzBuffer); await preview.writeFile(previewBuffer);
    await xyz.sync(); await preview.sync();
  } finally { await xyz?.close(); await preview?.close(); }
  return { pointCount: count, previewPointCount: previewCount, previewStride: stride, units: 'metres',
    coordinates: 'RTAB-Map export frame (unchanged)', bounds: { minimum, maximum }, surveyValidated: false };
}
