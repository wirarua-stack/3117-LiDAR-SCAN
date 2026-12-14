import { createServer } from 'node:http';
import { timingSafeEqual, createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile, rename, open, stat, unlink } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { LIMITS } from './reconstruct.mjs';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const httpError = (status, message) => Object.assign(new Error(message), { status });
const digest = value => createHash('sha256').update(value).digest();
async function atomicJSON(path, value) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(value));
  await rename(temporary, path);
}

// Single-owner service. Put TLS/authenticated reverse proxy in front; never expose the HTTP port publicly.
export async function createProcessingServer({ directory, token, maxJobs = 20, maxBytes = LIMITS.bytes } = {}) {
  if (typeof token !== 'string' || token.length < 32) throw new Error('PROCESSING_TOKEN must contain at least 32 characters');
  if (!directory) throw new Error('A private data directory is required');
  const root = resolve(directory), jobs = new Map(), uploading = new Set(), occupied = new Set();
  let worker = null, stopped = false;
  const secretHash = digest(token);
  await mkdir(root, { recursive: true });
  const folder = id => join(root, id);
  const persist = job => atomicJSON(join(folder(job.id), 'job.json'), job);
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !uuid.test(entry.name)) continue;
    occupied.add(entry.name);
    try {
      const job = JSON.parse(await readFile(join(root, entry.name, 'job.json'), 'utf8'));
      if (job.id !== entry.name || !['queued', 'processing', 'done', 'failed'].includes(job.status)) continue;
      if (job.status === 'processing') { job.status = 'queued'; await persist(job); }
      jobs.set(job.id, job);
    } catch { /* Incomplete uploads stay on disk; never silently delete user input. */ }
  }
  const publicJob = job => ({ id: job.id, status: job.status, pointCount: job.result?.pointCount ?? null, error: job.error ?? null });
  const send = (res, status, value) => { res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); res.end(JSON.stringify(value)); };
  async function runNext() {
    if (worker || stopped) return;
    const job = [...jobs.values()].find(j => j.status === 'queued');
    if (!job) return;
    job.status = 'processing';
    // Reserve the worker slot before the first await.
    worker = { terminate: async () => {} };
    try { await persist(job); }
    catch { worker = null; job.status = 'failed'; job.error = 'Processing storage error'; return; }
    if (stopped) { worker = null; return; }
    let finished = false;
    const active = new Worker(new URL('./worker.mjs', import.meta.url), { workerData: { input: join(folder(job.id), 'capture.ndjson'), folder: folder(job.id) }, resourceLimits: { maxOldGenerationSizeMb: 256 } });
    worker = active;
    const timeout = setTimeout(() => { void active.terminate(); void finish({ error: 'Processing timeout; scan a smaller area' }); }, 120000);
    async function finish(message) {
      if (finished) return;
      finished = true; clearTimeout(timeout);
      if (stopped) return; // Persisted 'processing' is replayed at the next start.
      job.status = message.result ? 'done' : 'failed';
      if (message.result) job.result = message.result;
      else job.error = message.error ?? 'Processing failed';
      try { await persist(job); }
      catch { job.status = 'failed'; job.error = 'Cannot save processing status'; }
      await active.terminate();
      worker = null; void runNext();
    }
    active.once('message', message => void finish(message));
    active.once('error', () => void finish({ error: 'Processing worker failed' }));
    active.once('exit', () => { if (!finished) void finish({ error: 'Processing worker stopped' }); });
  }

  async function upload(req, res, id) {
    if (uploading.has(id) || uploading.size >= 2) throw httpError(409, 'Upload already in progress; retry');
    if (req.headers['content-type']?.split(';')[0] !== 'application/x-ndjson' || req.headers['content-encoding']) throw httpError(415, 'Expected uncompressed application/x-ndjson');
    const length = Number(req.headers['content-length']);
    if (!Number.isSafeInteger(length) || length <= 0 || length > maxBytes) throw httpError(413, 'Missing size or capture too large');
    uploading.add(id);
    let temporary, handle;
    try {
      const known = jobs.get(id);
      if (!known) {
        if ((!occupied.has(id) && occupied.size >= maxJobs) || [...jobs.values()].filter(j => ['queued', 'processing'].includes(j.status)).length + uploading.size > 4) throw httpError(503, 'Processing storage/queue full; administrator action required');
        // Reserve synchronously, before disk awaits, so simultaneous uploads cannot exceed the cap.
        occupied.add(id);
        try {
          await stat(join(folder(id), 'capture.ndjson'));
          throw httpError(409, 'Retained capture has no job index; administrator recovery required');
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      await mkdir(folder(id), { recursive: true });
      temporary = join(folder(id), `upload-${randomUUID()}.partial`);
      handle = await open(temporary, 'wx');
      let bytes = 0;
      const hash = createHash('sha256');
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > maxBytes || bytes > length) throw httpError(413, 'Capture too large');
        hash.update(chunk); await handle.writeFile(chunk);
      }
      if (bytes !== length) throw httpError(400, 'Incomplete upload');
      await handle.sync(); await handle.close(); handle = null;
      const sha256 = hash.digest('hex');
      if (known) {
        if (known.sha256 !== sha256) throw httpError(409, 'This scan ID already contains different data');
        return send(res, 200, publicJob(known));
      }
      await rename(temporary, join(folder(id), 'capture.ndjson')); temporary = null;
      const job = { id, status: 'queued', sha256, bytes, createdAt: new Date().toISOString() };
      await persist(job); jobs.set(id, job);
      send(res, 202, publicJob(job)); void runNext();
    } finally {
      if (handle) await handle.close().catch(() => {});
      // Only incomplete/duplicate scratch upload bytes are removed; accepted source and results are retained.
      if (temporary) await unlink(temporary).catch(() => {});
      uploading.delete(id);
    }
  }

  const server = createServer({ maxHeaderSize: 8192, requestTimeout: 180000, headersTimeout: 15000 }, (req, res) => {
    void (async () => {
      const authorization = req.headers.authorization ?? '';
      if (!authorization.startsWith('Bearer ') || !timingSafeEqual(digest(authorization.slice(7)), secretHash)) throw httpError(401, 'Unauthorized');
      if (req.url === '/health' && req.method === 'GET') return send(res, 200, { ok: true, version: 1 });
      const match = /^\/v1\/jobs\/([0-9a-f-]+)(?:\/(result\.(?:ply|xyz)))?$/.exec(req.url ?? '');
      if (!match || !uuid.test(match[1])) throw httpError(404, 'Not found');
      const [, id, output] = match;
      if (req.method === 'PUT' && !output) return await upload(req, res, id);
      const job = jobs.get(id);
      if (!job || req.method !== 'GET') throw httpError(404, 'Not found');
      if (!output) return send(res, 200, publicJob(job));
      if (job.status !== 'done') throw httpError(409, 'Result not ready');
      const file = join(folder(id), output), size = (await stat(file)).size;
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': size, 'Content-Disposition': `attachment; filename="${id}.${output.split('.')[1]}"`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      await pipeline(createReadStream(file), res);
    })().catch(error => {
      if (!res.headersSent && !res.destroyed) send(res, error.status ?? 500, { error: error.status ? error.message : 'Processing service error' });
      else res.destroy();
      req.resume();
    });
  });
  server.maxConnections = 16;
  server.maxHeadersCount = 32;
  void runNext();
  return { server, close: async () => { stopped = true; await worker?.terminate(); server.closeAllConnections(); if (server.listening) await new Promise(resolve => server.close(resolve)); } };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const service = await createProcessingServer({ directory: process.env.PROCESSING_DATA ?? resolve('processing-data'), token: process.env.PROCESSING_TOKEN });
  service.server.listen(Number(process.env.PORT ?? 8787), '127.0.0.1', () => console.log('3117 processing ready on loopback. Configure HTTPS before iPad access.'));
  for (const event of ['SIGINT', 'SIGTERM']) process.once(event, () => { void service.close(); });
}
