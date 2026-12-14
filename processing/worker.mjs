import { parentPort, workerData } from 'node:worker_threads';
import { reconstruct } from './reconstruct.mjs';
try {
  const result = await reconstruct(workerData.input, workerData.folder);
  parentPort.postMessage({ result });
} catch (error) {
  // Only format/limit messages, never file paths or stack traces, are returned to clients.
  parentPort.postMessage({ error: error.code ? 'Processing storage error' : String(error.message).slice(0, 160) });
}
