// Owner-only local bootstrap. Creates a persistent key once; never prints or replaces it.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { createProcessingServer } from './server.mjs';

const directory = fileURLToPath(new URL('../processing-data/', import.meta.url));
await mkdir(directory, { recursive: true });
const keyFile = join(directory, 'owner-key.txt');
let token;
try { token = (await readFile(keyFile, 'utf8')).trim(); }
catch (error) {
  if (error.code !== 'ENOENT') throw error;
  token = randomBytes(32).toString('hex');
  await writeFile(keyFile, token + '\n', { flag: 'wx', mode: 0o600 });
}
if (process.argv.includes('--check')) {
  const response = await fetch('http://127.0.0.1:8787/health', { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`Health check failed: HTTP ${response.status}`);
  const health = await response.json();
  console.log(JSON.stringify({ ok: health.ok, version: health.version, scope: 'loopback-only', port: 8787 }));
} else {
  const service = await createProcessingServer({ directory, token });
  service.server.once('error', error => { console.error(`Cannot listen: ${error.code ?? 'server error'}`); process.exitCode = 1; void service.close(); });
  service.server.listen(8787, '127.0.0.1', () => console.log('3117 Processing running on 127.0.0.1:8787. iPad HTTPS access is not configured.'));
  for (const event of ['SIGINT', 'SIGTERM']) process.once(event, () => { void service.close(); });
}
