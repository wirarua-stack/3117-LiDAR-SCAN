import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtemp, mkdir, readFile, writeFile, readdir, rm, copyFile, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { validateDatabase, exportArguments, runExporter, prepareCloud, RTAB_LIMITS } from './rtabmap.mjs';
import { createExchange, sha256 } from './exchange.mjs';
import { parseScan } from '../browser/dist/core.mjs';

async function temporary(t) {
  const directory = await mkdtemp(join(tmpdir(), '3117-exchange-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}
// A schema-only synthetic DB for queue tests, NOT a real RTAB-Map depth recording.
function database(file, version = '0.24.2') {
  const db = new DatabaseSync(file);
  try {
    db.exec('CREATE TABLE Admin(version TEXT); CREATE TABLE Node(id INTEGER PRIMARY KEY); CREATE TABLE Data(id INTEGER PRIMARY KEY); INSERT INTO Node VALUES(1); INSERT INTO Data VALUES(1);');
    db.prepare('INSERT INTO Admin VALUES(?)').run(version);
  } finally { db.close(); }
}
function cloud(count = 4, camera = false) {
  return `ply\nformat ascii 1.0\ncomment synthetic test only\nelement vertex ${count}\nproperty float x\nproperty float y\nproperty float z\nproperty float nx\nproperty uchar red\nproperty uchar green\nproperty uchar blue\n${camera ? 'element camera 1\nproperty float view_px\n' : ''}end_header\n` +
    Array.from({ length: count }, (_, i) => `${i} -2 3 nan 255 128 0`).join('\n') + '\n' + (camera ? '0\n' : '');
}
async function fixture(t, options = {}) {
  const root = await temporary(t);
  const config = { inbox: join(root, 'INBOX'), outbox: join(root, 'OUTBOX'), stateRoot: join(root, 'private'), executable: resolve('trusted-exporter.exe'),
    settleMs: 0, minimumFreeBytes: 0, exporter: async ({ outputDirectory }) => {
      const file = join(outputDirectory, 'rtabmap_cloud.ply'); await writeFile(file, cloud()); return file;
    }, ...options };
  const worker = await createExchange(config);
  t.after(() => worker.close());
  return { root, config, worker };
}
async function scan(worker) { await worker.tick(); await worker.tick(); return worker.jobs()[0]; }

test('RTAB database validation is read-only and rejects unrelated or empty databases', async t => {
  const dir = await temporary(t), file = join(dir, 'source.db'); database(file);
  const before = await sha256(file);
  assert.deepEqual(validateDatabase(file), { version: '0.24.2', nodeCount: 1 });
  assert.equal(await sha256(file), before);
  const empty = join(dir, 'empty.db'); const db = new DatabaseSync(empty); db.close();
  assert.throws(() => validateDatabase(empty), /supported/);
  const zero = new DatabaseSync(file); zero.exec('DELETE FROM Node'); zero.close();
  assert.throws(() => validateDatabase(file), /no captured nodes/);
});

test('export arguments use a work copy, explicit cloud output and no database write-back', () => {
  const args = exportArguments('C:\\scans & data\\work.db', 'C:\\results folder');
  assert.equal(args.at(-1), 'C:\\scans & data\\work.db');
  assert.ok(args.includes('--cloud')); assert.ok(args.includes('--ascii'));
  assert.ok(!args.includes('--save_in_db'));
  assert.equal(args[args.indexOf('--opt') + 1], '2');
});

test('native runner uses argument array without a shell, bounded logs, and checks exit status', async t => {
  const dir = await temporary(t);
  const spawnProcess = (exe, args, options) => {
    assert.equal(options.shell, false); assert.equal(options.windowsHide, true);
    assert.equal(args.at(-1), 'work.db');
    const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => {};
    setImmediate(() => { child.stdout.write(Buffer.alloc(3 * 1024 * 1024, 65)); child.emit('close', 0); });
    return child;
  };
  assert.equal(await runExporter({ executable: resolve('export.exe'), database: 'work.db', outputDirectory: dir, spawnProcess }), join(dir, 'rtabmap_cloud.ply'));
  assert.equal((await readFile(join(dir, 'export.log'))).length, 2 * 1024 * 1024);
  const failDir = join(dir, 'fail'); await mkdir(failDir);
  await assert.rejects(runExporter({ executable: resolve('export.exe'), database: 'work.db', outputDirectory: failDir,
    spawnProcess: () => { const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => {}; setImmediate(() => child.emit('close', 2)); return child; } }), /exit 2/);
});

test('native runner terminates a timed-out process', async t => {
  const dir = await temporary(t); let killed = false;
  await assert.rejects(runExporter({ executable: resolve('export.exe'), database: 'work.db', outputDirectory: dir, timeoutMs: 10,
    spawnProcess: () => { const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => { killed = true; setImmediate(() => child.emit('close', null)); }; return child; } }), /exceeded/);
  assert.equal(killed, true);
});

test('full cloud is retained; XYZ is complete and web preview is separately bounded', async t => {
  const dir = await temporary(t), file = join(dir, 'rtabmap_cloud.ply'); await writeFile(file, cloud(10, true));
  const before = await sha256(file);
  const result = await prepareCloud(file, dir, { ...RTAB_LIMITS, previewPoints: 3 });
  assert.equal(result.pointCount, 10); assert.equal(result.previewPointCount, 3); assert.equal(result.previewStride, 4);
  assert.equal((await readFile(join(dir, 'cloud.xyz'), 'utf8')).trim().split('\n').length, 10);
  const parsed = parseScan(await readFile(join(dir, 'preview.ply'), 'utf8'), 'preview.ply');
  assert.deepEqual(parsed.positions, [0,-2,3, 4,-2,3, 8,-2,3]);
  assert.equal(await sha256(file), before);
});

test('malformed, binary, nonfinite, oversized and truncated clouds are rejected', async t => {
  const root = await temporary(t);
  const cases = [cloud().replace('format ascii', 'format binary_little_endian'), cloud().replace('0 -2 3', 'NaN -2 3'),
    cloud().replace('element vertex 4', 'element vertex 5'), cloud().replace('property float x', 'property list uchar float x'),
    cloud().replace('element vertex 4', 'element vertex 3000000'), cloud() + '0 0 0\n', cloud().replace('end_header', 'x'.repeat(9000))];
  for (let i = 0; i < cases.length; i++) {
    const dir = join(root, String(i)); await mkdir(dir); const file = join(dir, 'bad.ply'); await writeFile(file, cases[i]);
    await assert.rejects(prepareCloud(file, dir));
  }
});

test('inbox -> copy -> exporter -> immutable outputs and manifest, without modifying original', async t => {
  const { config, worker } = await fixture(t);
  const input = join(config.inbox, 'ห้องทดสอบ.db'); database(input); const original = await sha256(input);
  const job = await scan(worker); assert.equal(job.status, 'done'); assert.equal(job.id, original);
  assert.equal(await sha256(input), original);
  assert.equal(await sha256(join(config.stateRoot, 'jobs', original, 'source.db')), original);
  const out = join(config.outbox, original), manifest = JSON.parse(await readFile(join(out, 'READY.json'), 'utf8'));
  assert.equal(manifest.sourceSha256, original); assert.equal(manifest.surveyValidated, false);
  for (const file of manifest.files) assert.equal(await sha256(join(out, file.name)), file.sha256);
  const parsed = parseScan(await readFile(join(out, 'preview.ply'), 'utf8'), 'preview.ply'); assert.equal(parsed.positions.length, 12);
});

test('requires two stable observations and waits again when the inbox file changes', async t => {
  let now = 0; const { config, worker } = await fixture(t, { settleMs: 100, clock: () => now });
  const input = join(config.inbox, 'area.db'); database(input); await worker.tick();
  now = 99; await worker.tick(); assert.equal(worker.jobs().length, 0);
  const db = new DatabaseSync(input); db.exec("UPDATE Admin SET version='0.24.1'"); db.close();
  now = 100; await worker.tick(); assert.equal(worker.jobs().length, 0);
  now = 201; await worker.tick(); assert.equal(worker.jobs()[0].status, 'done');
});

test('duplicate content is not processed twice; a changed same-name file becomes a separate retained job', async t => {
  const { config, worker } = await fixture(t); const input = join(config.inbox, 'room.db'); database(input);
  const first = await scan(worker); await copyFile(input, join(config.inbox, 'renamed.db'));
  await scan(worker); assert.equal(worker.jobs().length, 1);
  const db = new DatabaseSync(input); db.exec("UPDATE Admin SET version='0.24.1'"); db.close();
  await scan(worker); assert.equal(worker.jobs().length, 2);
  assert.equal(await sha256(join(config.stateRoot, 'jobs', first.id, 'source.db')), first.id);
});

test('corrupt database reports failure and retains input; no success marker is published', async t => {
  const { config, worker } = await fixture(t); const input = join(config.inbox, 'bad.db'); await writeFile(input, Buffer.alloc(512, 65));
  const job = await scan(worker); assert.equal(job.status, 'failed');
  assert.equal(await sha256(input), job.id);
  await assert.rejects(readFile(join(config.outbox, job.id, 'READY.json')), { code: 'ENOENT' });
});

test('live WAL databases are left alone', async t => {
  const { config, worker } = await fixture(t); const input = join(config.inbox, 'open.db'); database(input);
  await writeFile(input + '-wal', 'still syncing'); await scan(worker); assert.equal(worker.jobs().length, 0);
  assert.ok((await readFile(input)).length > 0);
});

test('conflicting results are not overwritten and publishing can resume after owner resolves conflict', async t => {
  const { config, worker } = await fixture(t); const input = join(config.inbox, 'room.db'); database(input); const id = await sha256(input);
  const output = join(config.outbox, id); await mkdir(output); await writeFile(join(output, 'cloud.ply'), 'OWNER FILE');
  const job = await scan(worker); assert.equal(job.status, 'failed'); assert.match(job.error, /refusing to overwrite/);
  assert.equal(await readFile(join(output, 'cloud.ply'), 'utf8'), 'OWNER FILE');
  await rename(join(output, 'cloud.ply'), join(output, 'owner-backup.ply'));
  await worker.retry(id); await worker.tick(); assert.equal(worker.jobs()[0].status, 'done');
  assert.equal(await readFile(join(output, 'owner-backup.ply'), 'utf8'), 'OWNER FILE');
});

test('lock prevents concurrent workers; retained processing jobs recover after restart', async t => {
  const { config, worker } = await fixture(t); const input = join(config.inbox, 'room.db'); database(input);
  await assert.rejects(createExchange(config), /locked/);
  const job = await scan(worker); await worker.close();
  const state = join(config.stateRoot, 'jobs', job.id, 'job.json'); const record = JSON.parse(await readFile(state)); record.status = 'processing';
  await writeFile(state, JSON.stringify(record));
  const resumed = await createExchange(config); t.after(() => resumed.close()); await resumed.tick();
  assert.equal(resumed.jobs()[0].status, 'done'); assert.equal(await sha256(input), job.id);
});

test('capacity and size limits preserve previous data', async t => {
  const { config, worker } = await fixture(t, { limits: { ...RTAB_LIMITS, jobs: 1 } });
  database(join(config.inbox, 'first.db')); const first = await scan(worker);
  database(join(config.inbox, 'second.db'), '0.24.1'); await scan(worker);
  assert.equal(worker.jobs().length, 1); assert.equal(await sha256(join(config.inbox, 'first.db')), first.id);
  assert.ok((await readFile(join(config.inbox, 'second.db'))).length > 0);
  const small = await fixture(t, { limits: { ...RTAB_LIMITS, inputBytes: 100 } });
  database(join(small.config.inbox, 'large.db')); await scan(small.worker); assert.equal(small.worker.jobs().length, 0);
});

test('overlapping paths are rejected', async t => {
  const root = await temporary(t);
  await assert.rejects(createExchange({ inbox: root, outbox: join(root, 'out'), stateRoot: join(root, 'state') }), /overlap/);
});

test('tampered retained source is refused on restart', async t => {
  const { config, worker } = await fixture(t); database(join(config.inbox, 'room.db')); const job = await scan(worker); await worker.close();
  const folder = join(config.stateRoot, 'jobs', job.id), state = join(folder, 'job.json');
  const record = JSON.parse(await readFile(state)); record.status = 'queued'; await writeFile(state, JSON.stringify(record));
  await writeFile(join(folder, 'source.db'), 'tampered');
  const resumed = await createExchange(config); t.after(() => resumed.close()); await resumed.tick();
  assert.equal(resumed.jobs()[0].status, 'failed'); assert.match(resumed.jobs()[0].error, /checksum/);
});

test('status file replaced by an unrelated file is not overwritten', async t => {
  const { config, worker } = await fixture(t); await worker.tick();
  const status = (await readdir(config.outbox)).find(name => name.startsWith('3117-status-'));
  await writeFile(join(config.outbox, status), 'OWNER CONTENT');
  await assert.rejects(worker.tick(), /ownership/); assert.equal(await readFile(join(config.outbox, status), 'utf8'), 'OWNER CONTENT');
});
