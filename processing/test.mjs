import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, mkdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { reconstruct, project, LIMITS } from './reconstruct.mjs';
import { createProcessingServer } from './server.mjs';

const token = 'synthetic-test-key-not-for-real-deployment';
const header = { version: 1, kind: '3117-depth-frames', units: 'metres', coordinates: 'ARKit-Y-up' };
const identity = [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1];
const pixel = (x = 0, color = {r:255,g:0,b:0}) => ({ x, y:0, depth:1, confidence:2, color });
const frame = (pixels = [pixel()]) => ({ fx:1000, fy:1000, cx:0, cy:0, cameraToWorld:{values:[...identity]}, pixels });
const body = (...frames) => [header, ...frames].map(v => JSON.stringify(v)).join('\n') + '\n';
async function temporary(t) {
  const folder = await mkdtemp(join(tmpdir(), '3117-processing-test-'));
  t.after(() => rm(folder, {recursive:true,force:true}));
  return folder;
}
async function fixture(t, content) {
  const folder = await temporary(t), input = join(folder, 'capture.ndjson');
  await writeFile(input, content);
  return {folder,input};
}
async function start(t, options = {}) {
  const directory = await temporary(t);
  const service = await createProcessingServer({directory,token,...options});
  await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve));
  t.after(() => service.close());
  const base = `http://127.0.0.1:${service.server.address().port}`;
  const get = (path, key = token) => fetch(base + path, {headers:{Authorization:`Bearer ${key}`}});
  const put = (id, data, type = 'application/x-ndjson') => fetch(`${base}/v1/jobs/${id}`, {method:'PUT',headers:{Authorization:`Bearer ${token}`,'Content-Type':type},body:data});
  return {service,directory,base,get,put};
}
async function completed(get, id) {
  for (let i = 0; i < 100; i++) {
    const response = await get(`/v1/jobs/${id}`), job = await response.json();
    if (['done','failed'].includes(job.status)) return job;
    await delay(20);
  }
  throw new Error('Worker did not complete in test deadline');
}

test('projection uses intrinsics, ARKit Y-up/-Z and column-major world pose', () => {
  const f = frame(); f.fx = 100; f.fy = 200; f.cx = 10; f.cy = 20;
  assert.deepEqual(project(f, {...pixel(60), y:120, depth:2}), [1,-1,-2]);
  f.cameraToWorld.values[12] = 10;
  assert.deepEqual(project(f, {...pixel(60), y:120, depth:2}), [11,-1,-2]);
  assert.equal(project(f, {...pixel(), confidence:1}), null);
  assert.equal(project(f, {...pixel(), depth:5.1}), null);
  assert.throws(() => project({...f,fx:0},pixel()), /calibration/);
  assert.throws(() => project(f,{...pixel(),color:{r:256,g:0,b:0}}), /sample/);
});

test('server reconstructs RGB voxels and exports matching PLY/XYZ counts', async t => {
  const f = await fixture(t, body(frame([pixel(1),pixel(-1)]),frame([pixel(1,{r:0,g:0,b:255})])));
  const result = await reconstruct(f.input,f.folder);
  assert.equal(result.pointCount,2); assert.equal(result.frames,2); assert.equal(result.acceptedSamples,3);
  const ply = await readFile(join(f.folder,'result.ply'),'utf8');
  assert.match(ply,/element vertex 2\n/); assert.match(ply,/property uchar red/);
  const rows = ply.split('end_header\n')[1].trim().split('\n');
  assert.ok(rows.includes('0.001000 0.000000 -1.000000 128 0 128'));
  assert.ok(rows.includes('-0.001000 0.000000 -1.000000 255 0 0'));
  const xyz = (await readFile(join(f.folder,'result.xyz'),'utf8')).trim().split('\n');
  assert.equal(xyz.length,2); assert.ok(xyz.every(line => line.split(' ').length === 3));
});

test('rejects unsupported, corrupt, empty and oversized captures without final results', async t => {
  for (const content of ['{}\n', body(), body(frame([{...pixel(),confidence:0}])), body(frame()).slice(0,-5), body({...frame(),cameraToWorld:{values:[]}})]) {
    const f = await fixture(t, content);
    await assert.rejects(reconstruct(f.input,f.folder));
    await assert.rejects(stat(join(f.folder,'result.ply')));
  }
  const f = await fixture(t, body(frame([pixel(-1),pixel(1)])));
  await assert.rejects(reconstruct(f.input,f.folder,{...LIMITS,points:1}),/Point limit/);
  await assert.rejects(reconstruct(f.input,f.folder,{...LIMITS,bytes:20}),/byte limit/);
});

test('API requires a strong key and authenticates uploads, status and results', async t => {
  await assert.rejects(createProcessingServer({directory:'unused',token:'weak'}), /32/);
  const s = await start(t), id = randomUUID();
  assert.equal((await s.get('/health','wrong')).status,401);
  assert.equal((await s.get('/health')).status,200);
  assert.equal((await s.get(`/v1/jobs/${id}/result.ply`,'wrong')).status,401);
  assert.equal((await s.get('/v1/jobs/..%2Fsecret/result.ply')).status,404);
  assert.equal((await s.put(id,body(frame()),'text/plain')).status,415);
});

test('end-to-end upload -> worker -> PLY/XYZ, idempotent retry and conflict protection', async t => {
  const s = await start(t), id = randomUUID(), data = body(frame());
  assert.equal((await s.put(id,data)).status,202);
  const job = await completed(s.get,id);
  assert.equal(job.status,'done'); assert.equal(job.pointCount,1);
  const ply = await s.get(`/v1/jobs/${id}/result.ply`);
  assert.equal(ply.status,200); assert.match(await ply.text(),/255 0 0/);
  const xyz = await s.get(`/v1/jobs/${id}/result.xyz`);
  assert.equal((await xyz.text()).trim(),'0.000000 0.000000 -1.000000');
  assert.equal((await s.put(id,data)).status,200);
  assert.equal((await s.put(id,body(frame([pixel(10)])))).status,409);
  assert.equal(await readFile(join(s.directory,id,'capture.ndjson'),'utf8'),data);
});

test('failed input reports failure and retains the original upload', async t => {
  const s = await start(t), id = randomUUID(), invalid = '{"invalid":true}\n';
  assert.equal((await s.put(id,invalid)).status,202);
  assert.equal((await completed(s.get,id)).status,'failed');
  assert.equal((await s.get(`/v1/jobs/${id}/result.ply`)).status,409);
  assert.equal(await readFile(join(s.directory,id,'capture.ndjson'),'utf8'),invalid);
});

test('upload size and storage limits reject additional work without deleting earlier scans', async t => {
  const s = await start(t,{maxJobs:1,maxBytes:1024}), first = randomUUID();
  assert.equal((await s.put(randomUUID(),'x'.repeat(1025))).status,413);
  assert.equal((await s.put(first,body(frame()))).status,202);
  await completed(s.get,first);
  assert.equal((await s.put(randomUUID(),body(frame()))).status,503);
  assert.equal((await s.get(`/v1/jobs/${first}/result.ply`)).status,200);
});

test('restart recovers an interrupted processing job', async t => {
  const directory = await temporary(t), id = randomUUID(), folder = join(directory,id);
  await mkdir(folder);
  await writeFile(join(folder,'capture.ndjson'),body(frame()));
  await writeFile(join(folder,'job.json'),JSON.stringify({id,status:'processing',sha256:'synthetic-recovery',bytes:0}));
  const service = await createProcessingServer({directory,token});
  await new Promise(resolve => service.server.listen(0,'127.0.0.1',resolve));
  t.after(() => service.close());
  const get = path => fetch(`http://127.0.0.1:${service.server.address().port}${path}`,{headers:{Authorization:`Bearer ${token}`}});
  assert.equal((await completed(get,id)).status,'done');
});

test('accepted source without a job index is retained and cannot be overwritten', async t => {
  const directory = await temporary(t), id = randomUUID(), folder = join(directory,id);
  await mkdir(folder);
  const original = body(frame([pixel(10)]));
  await writeFile(join(folder,'capture.ndjson'),original);
  const service = await createProcessingServer({directory,token});
  await new Promise(resolve => service.server.listen(0,'127.0.0.1',resolve));
  t.after(() => service.close());
  const response = await fetch(`http://127.0.0.1:${service.server.address().port}/v1/jobs/${id}`, {
    method:'PUT', headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/x-ndjson'}, body:body(frame())
  });
  assert.equal(response.status,409);
  assert.equal(await readFile(join(folder,'capture.ndjson'),'utf8'),original);
});
