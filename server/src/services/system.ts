import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR } from '../config.js';

let prev = os.cpus();
let cpuPercent = 0;
const sum = (t: os.CpuInfo['times']) => t.user + t.nice + t.sys + t.idle + t.irq;

setInterval(() => {
  const cur = os.cpus();
  let idle = 0;
  let total = 0;
  cur.forEach((c, i) => {
    const p = prev[i];
    if (!p) return;
    total += sum(c.times) - sum(p.times);
    idle += c.times.idle - p.times.idle;
  });
  prev = cur;
  cpuPercent = total > 0 ? Math.round((1 - idle / total) * 1000) / 10 : 0;
}, 5000).unref();

export async function systemInfo() {
  const st = await fs.statfs(DATA_DIR);
  return {
    hostname: os.hostname(),
    platform: `${os.type()} ${os.release()}`,
    uptime: os.uptime(),
    cpuCount: os.cpus().length,
    cpuPercent,
    load: os.loadavg(),
    ram: { total: os.totalmem(), free: os.freemem() },
    disk: { total: st.blocks * st.bsize, free: st.bavail * st.bsize },
  };
}

/** Espace libre / total du disque qui contient `dir` (le dossier est créé s'il manque). */
export async function diskFree(dir: string): Promise<{ total: number; free: number }> {
  await fs.mkdir(dir, { recursive: true });
  const st = await fs.statfs(dir);
  return { total: st.blocks * st.bsize, free: st.bavail * st.bsize };
}

const sizeCache = new Map<string, { at: number; size: number }>();

/** Taille d'un dossier (mise en cache 30 s pour ne pas parcourir le disque à chaque requête). */
export async function dirSize(dir: string): Promise<number> {
  const cached = sizeCache.get(dir);
  if (cached && Date.now() - cached.at < 30_000) return cached.size;
  async function walk(d: string): Promise<number> {
    let total = 0;
    const entries = await fs.readdir(d, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) total += await walk(p);
      else if (e.isFile()) total += (await fs.stat(p).catch(() => null))?.size ?? 0;
    }
    return total;
  }
  const size = await walk(dir);
  sizeCache.set(dir, { at: Date.now(), size });
  return size;
}
