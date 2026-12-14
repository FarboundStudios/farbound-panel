/** Expressions cron à 5 champs (minute heure jour-du-mois mois jour-de-semaine) + @hourly, @daily… Heure locale du serveur. */
export interface CronSpec {
  minute: Set<number>; hour: Set<number>; dom: Set<number>; month: Set<number>; dow: Set<number>;
  domStar: boolean; dowStar: boolean;
}

const ALIASES: Record<string, string> = {
  '@yearly': '0 0 1 1 *', '@annually': '0 0 1 1 *', '@monthly': '0 0 1 * *', '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *', '@midnight': '0 0 * * *', '@hourly': '0 * * * *',
};
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

function field(src: string, min: number, max: number, names?: string[]): { set: Set<number>; star: boolean } {
  const set = new Set<number>();
  const num = (t: string): number => {
    const n = names?.indexOf(t.toLowerCase()) ?? -1;
    const v = n >= 0 ? n + (min === 1 ? 1 : 0) : /^\d+$/.test(t) ? Number(t) : NaN;
    if (!Number.isInteger(v)) throw new Error(`valeur « ${t} » invalide`);
    return v;
  };
  for (const part of src.split(',')) {
    const [range, stepS] = part.split('/');
    const step = stepS === undefined ? 1 : Number(stepS);
    if (!Number.isInteger(step) || step < 1) throw new Error(`pas « ${stepS} » invalide`);
    let lo = min, hi = max;
    if (range !== '*') {
      const [a, b] = range!.split('-');
      lo = num(a!);
      hi = b === undefined ? (stepS === undefined ? lo : max) : num(b);
    }
    if (max === 7 && hi === 7) hi = 7;
    if (lo < min || hi > max || lo > hi) throw new Error(`« ${part} » hors limites (${min}-${max})`);
    for (let v = lo; v <= hi; v += step) set.add(max === 7 && v === 7 ? 0 : v);
  }
  return { set, star: src === '*' || src.startsWith('*/') };
}

export function parseCron(expr: string): CronSpec {
  const e = ALIASES[expr.trim().toLowerCase()] ?? expr.trim();
  const p = e.split(/\s+/);
  if (p.length !== 5) throw new Error('5 champs attendus : minute heure jour mois jour-semaine (ex. */5 * * * *)');
  try {
    const minute = field(p[0]!, 0, 59), hour = field(p[1]!, 0, 23), dom = field(p[2]!, 1, 31);
    const month = field(p[3]!, 1, 12, MONTHS), dow = field(p[4]!, 0, 7, DAYS);
    return { minute: minute.set, hour: hour.set, dom: dom.set, month: month.set, dow: dow.set, domStar: dom.star, dowStar: dow.star };
  } catch (err) {
    throw new Error(`Expression cron invalide : ${(err as Error).message}`);
  }
}

const dayMatches = (s: CronSpec, d: Date) => {
  if (!s.month.has(d.getMonth() + 1)) return false;
  const a = s.dom.has(d.getDate()), b = s.dow.has(d.getDay());
  // Règle cron classique : si les deux champs sont restreints, l'un OU l'autre suffit.
  if (!s.domStar && !s.dowStar) return a || b;
  return a && b;
};

/** Prochaine exécution strictement après `from` (ms), ou null si aucune dans les 5 ans. */
export function nextRun(spec: CronSpec, from: number): number | null {
  const start = new Date(from);
  start.setSeconds(0, 0);
  start.setMinutes(start.getMinutes() + 1);
  const day = new Date(start);
  for (let i = 0; i < 366 * 5; i++) {
    if (dayMatches(spec, day)) {
      for (const h of [...spec.hour].sort((a, b) => a - b)) {
        for (const m of [...spec.minute].sort((a, b) => a - b)) {
          const t = new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m, 0, 0);
          if (t.getTime() >= start.getTime()) return t.getTime();
        }
      }
    }
    day.setDate(day.getDate() + 1);
    day.setHours(0, 0, 0, 0);
  }
  return null;
}
