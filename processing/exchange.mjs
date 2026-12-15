import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, constants } from 'node:fs';
import { mkdir, lstat, stat, readdir, readFile, writeFile, copyFile, rename, open, unlink, realpath, statfs } from 'node:fs/promises';
import { resolve, join, dirname, relative, isAbsolute, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { RTAB_LIMITS, validateDatabase, runExporter, prepareCloud } from './rtabmap.mjs';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const privateRoot = join(repository, 'exchange-data');
const configFile = join(privateRoot, 'config.json');
const hashPattern = /^[a-f0-9]{64}$/;
const exists = async path => { try { await lstat(path); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; } };
const contained = (parent, child) => { const path = relative(parent, child); return path === '' || (!path.startsWith('..') && !isAbsolute(path)); };
const signature = info => `${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
async function atomicJSON(path, value) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  const handle = await open(temporary, 'wx');
  try { await handle.writeFile(JSON.stringify(value, null, 2)); await handle.sync(); } finally { await handle.close(); }
  await rename(temporary, path);
}
export async function sha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
async function regular(path) {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error('Expected an ordinary file, not a link');
  return info;
}
async function safeDirectory(path) {
  await mkdir(path, { recursive: true });
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Expected an ordinary directory, not a link');
  return await realpath(path);
}
async function immutableCopy(source, destination) {
  if (await exists(destination)) {
    await regular(destination);
    if ((await sha256(source)) !== (await sha256(destination))) throw new Error('Existing output differs; refusing to overwrite');
    return;
  }
  // COPYFILE_EXCL protects even if another writer wins the existence-check race.
  await copyFile(source, destination, constants.COPYFILE_EXCL);
  if ((await sha256(source)) !== (await sha256(destination))) throw new Error('Output copy verification failed');
}
async function boundedCopy(source, destination, maximum) {
  const handle = await open(destination, 'wx');
  let bytes = 0;
  try {
    for await (const chunk of createReadStream(source)) {
      bytes += chunk.length;
      if (bytes > maximum) throw new Error('Source changed or exceeded its size limit while copying');
      await handle.writeFile(chunk);
    }
    await handle.sync();
  } catch (error) {
    await handle.close(); await unlink(destination); throw error;
  }
  await handle.close();
}

export async function createExchange({ inbox, outbox, stateRoot, executable, settleMs = 30_000,
  limits = RTAB_LIMITS, exporter = runExporter, clock = () => Date.now(), minimumFreeBytes = 2 * 1024 ** 3 } = {}) {
  if (![inbox, outbox, stateRoot].every(p => typeof p === 'string' && isAbsolute(p))) throw new Error('Use absolute inbox/outbox/private-state paths');
  const paths = [inbox, outbox, stateRoot].map(p => resolve(p));
  for (let a = 0; a < paths.length; a++) for (let b = a + 1; b < paths.length; b++) {
    if (contained(paths[a], paths[b]) || contained(paths[b], paths[a])) throw new Error('Inbox, outbox and private state must not overlap');
  }
  [inbox, outbox, stateRoot] = await Promise.all(paths.map(safeDirectory));
  for (let a = 0; a < 3; a++) for (let b = a + 1; b < 3; b++) {
    const real = [inbox, outbox, stateRoot];
    if (contained(real[a], real[b]) || contained(real[b], real[a])) throw new Error('Resolved exchange paths overlap');
  }
  const jobsRoot = await safeDirectory(join(stateRoot, 'jobs'));
  const staging = await safeDirectory(join(stateRoot, 'staging'));
  const lockFile = join(stateRoot, 'worker.lock');
  const lock = { pid: process.pid, nonce: randomUUID() };
  try { await writeFile(lockFile, JSON.stringify(lock), { flag: 'wx' }); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('Exchange worker already locked. Stop the previous worker; inspect a stale lock before removing it.');
    throw error;
  }
  const observed = new Map(), jobs = new Map(), controller = new AbortController();
  let closed = false, running = false;
  let ownerId;
  try {
    const ownerFile = join(stateRoot, 'owner-id');
    if (!(await exists(ownerFile))) await writeFile(ownerFile, randomUUID(), { flag: 'wx' });
    await regular(ownerFile); ownerId = (await readFile(ownerFile, 'utf8')).trim();
    if (!/^[a-f0-9-]{36}$/.test(ownerId)) throw new Error('Invalid local worker identity');
    for (const entry of await readdir(jobsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || !hashPattern.test(entry.name)) continue;
      const folder = join(jobsRoot, entry.name);
      // Unknown/corrupt job folders remain reserved. They are never overwritten.
      try {
        await regular(join(folder, 'job.json'));
        const job = JSON.parse(await readFile(join(folder, 'job.json'), 'utf8'));
        if (job.id !== entry.name || !['queued','processing','publishing','done','failed'].includes(job.status)) throw new Error();
        if (!Number.isInteger(job.attempts) || job.attempts < 0 || typeof job.name !== 'string') throw new Error();
        if (job.status === 'processing') job.status = 'queued';
        jobs.set(job.id, job);
      } catch { jobs.set(entry.name, { id: entry.name, status: 'failed', error: 'Retained job needs administrator recovery', orphan: true }); }
    }
  } catch (error) { await unlink(lockFile); throw error; }

  const folder = id => join(jobsRoot, id);
  const persist = job => atomicJSON(join(folder(job.id), 'job.json'), job);
  const publicJob = job => ({ id: job.id, name: job.name ?? '', status: job.status, error: job.error ?? null,
    pointCount: job.result?.pointCount ?? null, previewPointCount: job.result?.previewPointCount ?? null,
    note: 'Local worker status only. Google Drive may still be syncing result files.' });

  async function publish(job) {
    if (!/^attempt-[a-f0-9-]{36}$/.test(job.attempt ?? '')) throw new Error('Invalid retained attempt');
    const attempt = join(folder(job.id), job.attempt), resultFolder = await safeDirectory(join(outbox, job.id));
    const files = [['rtabmap_cloud.ply','cloud.ply'], ['cloud.xyz','cloud.xyz'], ['preview.ply','preview.ply']];
    const manifest = { format: '3117-rtabmap-result', version: 1, id: job.id, sourceName: job.name,
      sourceSha256: job.id, createdAt: job.createdAt, processor: 'RTAB-Map export',
      parameters: { voxelMetres: 0.02, decimation: 2, maxRangeMetres: 5, optimization: 'saved poses; full optimization fallback' },
      ...job.result, files: [], syncNote: 'Verify every file has finished syncing; this marker is not a cloud upload receipt.' };
    for (const [from, to] of files) {
      const source = join(attempt, from);
      await regular(source);
      await immutableCopy(source, join(resultFolder, to));
      manifest.files.push({ name: to, bytes: (await stat(source)).size, sha256: await sha256(source) });
    }
    const marker = join(attempt, 'READY.json');
    if (!(await exists(marker))) await writeFile(marker, JSON.stringify(manifest, null, 2), { flag: 'wx' });
    await immutableCopy(marker, join(resultFolder, 'READY.json'));
    job.status = 'done'; job.error = null; await persist(job);
  }

  async function discover() {
    const events = [], names = new Set();
    const entries = await readdir(inbox, { withFileTypes: true });
    if (entries.length > 100) throw new Error('Inbox contains over 100 entries; use a dedicated scan inbox');
    for (const entry of entries) {
      if (!entry.isFile() || !/\.db$/i.test(entry.name)) continue;
      names.add(entry.name);
      if (closed) break;
      const source = join(inbox, entry.name), info = await regular(source);
      if (info.size < 100 || info.size > limits.inputBytes) { events.push({ name: entry.name, status: 'rejected', error: 'Expected a complete RTAB-Map DB of at most 512 MiB' }); continue; }
      // WAL files indicate a live database: only accept a saved/closed exported DB.
      if (await exists(source + '-wal') || await exists(source + '-journal')) { events.push({ name: entry.name, status: 'waiting', error: 'Database is still open; export a closed DB' }); continue; }
      const key = signature(info), previous = observed.get(entry.name);
      if (!previous || previous.key !== key) { observed.set(entry.name, { key, since: clock() }); continue; }
      if (previous.handled || clock() - previous.since < settleMs) continue;
      if (jobs.size >= limits.jobs) { events.push({ name: entry.name, status: 'waiting', error: 'Retained job capacity reached; nothing deleted' }); continue; }
      const free = await statfs(stateRoot);
      if (free.bavail * free.bsize < minimumFreeBytes + info.size * 2) throw new Error('Insufficient private disk space; nothing deleted');
      const snapshot = join(staging, randomUUID() + '.db');
      await boundedCopy(source, snapshot, info.size);
      if (signature(await regular(source)) !== key) { await unlink(snapshot); events.push({ name: entry.name, status: 'waiting', error: 'Input changed during copy; original untouched' }); observed.delete(entry.name); continue; }
      const id = await sha256(snapshot);
      if (jobs.has(id)) {
        // Only our temporary duplicate copy is removed; source and retained job are untouched.
        await unlink(snapshot); previous.handled = true; events.push({ name: entry.name, id, status: 'duplicate' }); continue;
      }
      const jobFolder = folder(id);
      await mkdir(jobFolder); // exclusive directory reservation
      await rename(snapshot, join(jobFolder, 'source.db'));
      const job = { id, name: entry.name, createdAt: new Date(clock()).toISOString(), bytes: info.size, status: 'queued', attempts: 0 };
      jobs.set(id, job); previous.handled = true;
      try { job.database = validateDatabase(join(jobFolder, 'source.db')); }
      catch { job.status = 'failed'; job.error = 'Not a complete supported RTAB-Map DB. Export a closed database from the iPad and retry with that file.'; }
      await persist(job); events.push(publicJob(job));
    }
    for (const name of observed.keys()) if (!names.has(name)) observed.delete(name);
    return events;
  }

  async function processOne() {
    const job = [...jobs.values()].find(j => ['queued','publishing'].includes(j.status));
    if (!job || closed) return;
    try {
      if (job.status !== 'publishing') {
        if (job.attempts >= 3) throw new Error('Interrupted three times; administrator must inspect before retry');
        const retained = join(folder(job.id), 'source.db');
        await regular(retained);
        if (await sha256(retained) !== job.id) throw new Error('Retained source checksum changed; refusing to process');
        validateDatabase(retained);
        const free = await statfs(stateRoot);
        if (free.bavail * free.bsize < minimumFreeBytes + (await stat(retained)).size) throw new Error('Insufficient disk space for processing; original retained');
        job.attempt = 'attempt-' + randomUUID(); job.attempts++;
        const attempt = await safeDirectory(join(folder(job.id), job.attempt));
        const database = join(attempt, 'work.db');
        await copyFile(retained, database, constants.COPYFILE_EXCL);
        job.status = 'processing'; job.error = null; await persist(job); await report();
        const ply = await exporter({ executable, database, outputDirectory: attempt, signal: controller.signal });
        if (resolve(ply) !== join(attempt, 'rtabmap_cloud.ply')) throw new Error('Unexpected exporter output');
        await regular(ply);
        job.result = await prepareCloud(ply, attempt, limits);
        job.status = 'publishing'; await persist(job);
      }
      await publish(job);
    } catch (error) {
      if (closed) return; // Persisted processing/publishing can resume after restart.
      // Publishing failures can be retried explicitly without recomputing a valid cloud.
      job.resumePublish = job.status === 'publishing';
      job.status = 'failed'; job.error = error.code ? `Local I/O error (${error.code}); original retained` : String(error.message).slice(0, 240); await persist(job);
    }
  }

  async function report() {
    await atomicJSON(join(stateRoot, 'status.json'), { updatedAt: new Date(clock()).toISOString(), jobs: [...jobs.values()].map(publicJob) });
    // Only status, filenames and results go to the configured private sync folder. No keys or native logs.
    const ownerLine = `3117 managed status ${ownerId}`;
    const text = [ownerLine, '3117 LiDAR — สถานะจาก Windows', 'ไฟล์ผลลัพธ์อาจยังซิงก์ Google Drive ไม่ครบ โปรดรอซิงก์ก่อนดาวน์โหลด',
      ...[...jobs.values()].map(job => `${job.name ?? job.id}\n${job.id}\n${job.status}${job.error ? ': ' + job.error : ''}\n`)].join('\n');
    const statusPath = join(outbox, `3117-status-${ownerId}.txt`);
    if (await exists(statusPath)) {
      await regular(statusPath);
      if (!(await readFile(statusPath, 'utf8')).startsWith(ownerLine + '\n')) throw new Error('Status file ownership changed; refusing to overwrite');
    }
    const temporary = join(outbox, `.3117-status-${randomUUID()}.tmp`);
    await writeFile(temporary, text, { flag: 'wx' }); await rename(temporary, statusPath);
  }

  return {
    async tick() {
      if (closed || running) return [];
      running = true;
      try { const events = await discover(); await processOne(); await report(); return events; }
      finally { running = false; }
    },
    async retry(id) {
      if (running || !hashPattern.test(id)) throw new Error('Stop processing before retrying a valid job ID');
      const job = jobs.get(id);
      if (!job || job.status !== 'failed' || job.orphan) throw new Error('No retryable failed job');
      job.status = job.resumePublish ? 'publishing' : 'queued'; job.error = null; job.attempts = 0; await persist(job);
    },
    jobs: () => [...jobs.values()].map(publicJob),
    async close() {
      closed = true; controller.abort();
      while (running) await delay(20);
      try { const current = JSON.parse(await readFile(lockFile, 'utf8')); if (current.nonce === lock.nonce) await unlink(lockFile); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    },
  };
}

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === '--configure' && args.length === 2) {
    const exchangeRoot = resolve(args[1]);
    if (basename(exchangeRoot) !== '3117 LiDAR Exchange' || !(await exists(exchangeRoot))) throw new Error('Choose the existing synced folder named 3117 LiDAR Exchange');
    if (contained(repository, exchangeRoot)) throw new Error('Choose the Google Drive sync folder, not this source repository');
    for (const path of [exchangeRoot, join(exchangeRoot, 'INBOX'), join(exchangeRoot, 'OUTBOX')]) {
      const info = await lstat(path);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Wait for the existing INBOX and OUTBOX folders to sync before configuring');
    }
    await mkdir(privateRoot, { recursive: true });
    if (await exists(configFile)) throw new Error('Configuration already exists; inspect it before changing destinations');
    await writeFile(configFile, JSON.stringify({ version: 1, inbox: join(exchangeRoot, 'INBOX'), outbox: join(exchangeRoot, 'OUTBOX'),
      stateRoot: join(privateRoot, 'state'), executable: join(repository, '.tools', 'rtabmap-0.24.2', 'bin', 'rtabmap-export.exe') }, null, 2), { flag: 'wx' });
    console.log('Saved private folder configuration. This does not sign in to Google or verify cloud sync.'); return;
  }
  if (!(args.length === 0 || (args.length === 1 && ['--once','--check'].includes(args[0])) ||
    (args[0] === '--retry' && hashPattern.test(args[1] ?? '') && (args.length === 2 || (args.length === 3 && args[2] === '--once'))))) {
    throw new Error('Usage: exchange.mjs [--configure "Drive path\\3117 LiDAR Exchange" | --check | --once | --retry SHA256 [--once]]');
  }
  if (!(await exists(configFile))) throw new Error('Connect Google Drive for desktop first, then configure its 3117 LiDAR Exchange folder. No network listener was opened.');
  const config = JSON.parse(await readFile(configFile, 'utf8'));
  if (config.version !== 1) throw new Error('Unsupported exchange configuration');
  await regular(config.executable);
  if (args[0] === '--check') {
    for (const path of [config.inbox, config.outbox]) if (!(await stat(path)).isDirectory()) throw new Error('Missing synced inbox/outbox');
    console.log('Folders and RTAB-Map executable exist. Cloud sign-in/sync and a real iPad scan still require verification.'); return;
  }
  const worker = await createExchange(config);
  let stopping = false;
  const stop = () => { stopping = true; void worker.close(); };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  try {
    if (args[0] === '--retry') await worker.retry(args[1]);
    console.log('3117 exchange running. Only the configured INBOX is read; originals are retained.');
    do {
      for (const event of await worker.tick()) console.log(JSON.stringify(event));
      for (let i = 0; i < 30 && !stopping; i++) await delay(1000);
      if (args.includes('--once')) { if (!stopping) for (const event of await worker.tick()) console.log(JSON.stringify(event)); break; }
    } while (!stopping);
  } finally { await worker.close(); }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
