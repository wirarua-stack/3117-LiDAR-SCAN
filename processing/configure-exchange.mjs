import { createInterface } from 'node:readline/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const prompt = createInterface({ input: process.stdin, output: process.stdout });
try {
  console.log('เลือกโฟลเดอร์ 3117 LiDAR Exchange ที่ซิงก์มาจาก Google Drive บน Windows');
  console.log('เปิดโฟลเดอร์ใน File Explorer แล้วคัดลอกที่อยู่เต็มจากแถบด้านบนมาวางที่นี่');
  let path = (await prompt.question('ที่อยู่โฟลเดอร์: ')).trim();
  if (path.startsWith('"') && path.endsWith('"')) path = path.slice(1, -1);
  if (!path) throw new Error('ยังไม่ได้เลือกโฟลเดอร์ — ไม่มีการเปลี่ยนการตั้งค่า');
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('./exchange.mjs', import.meta.url)), '--configure', path], { shell: false, windowsHide: true, stdio: 'inherit' });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} catch (error) { console.error(error.message); process.exitCode = 1; }
finally { prompt.close(); }
