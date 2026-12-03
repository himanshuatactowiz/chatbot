/**
 * Period tokens the model may put in the form. The model never does date arithmetic: code turns the token into an
 * exact UTC range [start, end).
 *   today | yesterday | tomorrow | this_week | last_week | next_week | this_month | last_month | next_month
 *   this_year | last_year | last_N_days | last_N_weeks | last_N_months | next_N_days | YYYY | YYYY-MM | YYYY-MM-DD
 */
export interface Period { start: Date; end: Date }

const utc = (y: number, m: number, d: number): Date => new Date(Date.UTC(y, m, d));

export const PERIOD_HELP = 'today, yesterday, this_week, last_week, this_month, last_month, this_year, last_year, last_N_days, next_N_days, YYYY, YYYY-MM, YYYY-MM-DD';

export function resolvePeriod(token: string, now = new Date()): Period | undefined {
  const t = token.trim().toLowerCase().replace(/[\s-]+(?=[a-z])/g, '_');
  const Y = now.getUTCFullYear(); const M = now.getUTCMonth(); const D = now.getUTCDate();
  const today = utc(Y, M, D);
  const day = (n: number): Date => utc(Y, M, D + n);
  switch (t) {
    case 'today': return { start: today, end: day(1) };
    case 'yesterday': return { start: day(-1), end: today };
    case 'tomorrow': return { start: day(1), end: day(2) };
    case 'this_month': return { start: utc(Y, M, 1), end: utc(Y, M + 1, 1) };
    case 'last_month': return { start: utc(Y, M - 1, 1), end: utc(Y, M, 1) };
    case 'next_month': return { start: utc(Y, M + 1, 1), end: utc(Y, M + 2, 1) };
    case 'this_year': return { start: utc(Y, 0, 1), end: utc(Y + 1, 0, 1) };
    case 'last_year': return { start: utc(Y - 1, 0, 1), end: utc(Y, 0, 1) };
    default: break;
  }
  const dow = (now.getUTCDay() + 6) % 7; // Monday = 0
  if (t === 'this_week') return { start: day(-dow), end: day(7 - dow) };
  if (t === 'last_week') return { start: day(-dow - 7), end: day(-dow) };
  if (t === 'next_week') return { start: day(7 - dow), end: day(14 - dow) };
  let m = /^(last|past|next)_(\d{1,3})_(days?|weeks?|months?)$/.exec(t);
  if (m) {
    const n = Number(m[2]); const unit = m[3] as string; const back = m[1] !== 'next';
    if (unit.startsWith('day')) return back ? { start: day(-n), end: day(1) } : { start: today, end: day(n + 1) };
    if (unit.startsWith('week')) return back ? { start: day(-7 * n), end: day(1) } : { start: today, end: day(7 * n + 1) };
    return back ? { start: utc(Y, M - n, D), end: day(1) } : { start: today, end: utc(Y, M + n, D + 1) };
  }
  if ((m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t))) { const s = utc(Number(m[1]), Number(m[2]) - 1, Number(m[3])); return { start: s, end: utc(s.getUTCFullYear(), s.getUTCMonth(), s.getUTCDate() + 1) }; }
  if ((m = /^(\d{4})-(\d{2})$/.exec(t))) return { start: utc(Number(m[1]), Number(m[2]) - 1, 1), end: utc(Number(m[1]), Number(m[2]), 1) };
  if ((m = /^(\d{4})$/.exec(t))) return { start: utc(Number(m[1]), 0, 1), end: utc(Number(m[1]) + 1, 0, 1) };
  return undefined;
}

/** An inclusive day range "from".."to" (YYYY-MM-DD; either may be empty) as [start, end). */
export function rangePeriod(from: string, to: string): Period | undefined {
  const day = (s: string): Date | undefined => (/^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(`${s}T00:00:00Z`) : undefined);
  const start = from ? day(from) : new Date(0);
  const last = to ? day(to) : new Date(Date.UTC(9999, 0, 1));
  if (!start || !last || Number.isNaN(start.getTime()) || Number.isNaN(last.getTime())) return undefined;
  return { start, end: to ? new Date(last.getTime() + 86_400_000) : last };
}

export const ymd = (d: Date): string => d.toISOString().slice(0, 10);

export function describePeriod(p: Period): string {
  if (p.start.getTime() === 0) return `up to ${ymd(new Date(p.end.getTime() - 86_400_000))}`;
  if (p.end.getUTCFullYear() >= 9999) return `from ${ymd(p.start)}`;
  const last = new Date(p.end.getTime() - 86_400_000);
  return ymd(p.start) === ymd(last) ? ymd(p.start) : `${ymd(p.start)} to ${ymd(last)}`;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const pad = (n: number): string => String(n).padStart(2, '0');

/**
 * Dates written in the question ("29 nov 2026", "Nov 29, 2026", "2026-11-29", "October 2026") as YYYY-MM-DD or
 * YYYY-MM, given to the model as hints so it only has to copy them into the form.
 */
export function datesIn(text: string): string[] {
  const out: string[] = [];
  const t = text.toLowerCase();
  const mon = '(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?';
  for (const m of t.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)) out.push(`${m[1]}-${m[2]}-${m[3]}`);
  for (const m of t.matchAll(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+${mon},?\\s+(\\d{4})\\b`, 'g'))) out.push(`${m[3]}-${pad(MONTHS.indexOf((m[2] as string).slice(0, 3)) + 1)}-${pad(Number(m[1]))}`);
  for (const m of t.matchAll(new RegExp(`\\b${mon}\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})\\b`, 'g'))) out.push(`${m[3]}-${pad(MONTHS.indexOf((m[1] as string).slice(0, 3)) + 1)}-${pad(Number(m[2]))}`);
  if (!out.length) for (const m of t.matchAll(new RegExp(`\\b${mon}\\s+(\\d{4})\\b`, 'g'))) out.push(`${m[2]}-${pad(MONTHS.indexOf((m[1] as string).slice(0, 3)) + 1)}`);
  return [...new Set(out)];
}
