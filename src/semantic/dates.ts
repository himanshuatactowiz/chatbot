/**
 * Date tokens the model may use in a query spec. The model never does date arithmetic: it writes a token and the
 * code turns it into an exact UTC range [start, end).
 *
 *   today | yesterday | tomorrow | now
 *   this_week | last_week | next_week | this_month | last_month | next_month | this_year | last_year
 *   last_7_days | last_30_days | last_N_days | last_N_weeks | last_N_months | next_N_days
 *   2026 | 2026-05 | 2026-05-14
 */
export interface Period { start: Date; end: Date }

const utc = (y: number, m: number, d: number): Date => new Date(Date.UTC(y, m, d));

export const DATE_TOKENS_HELP =
  'today, yesterday, tomorrow, now, this_week, last_week, next_week, this_month, last_month, next_month, this_year, last_year, last_N_days, last_N_weeks, last_N_months, next_N_days, YYYY, YYYY-MM, YYYY-MM-DD';

/** Resolves a token to a range, or undefined if it is not a date token. */
export function resolvePeriod(token: string, now = new Date()): Period | undefined {
  const t = token.trim().toLowerCase().replace(/[\s-]+(?=[a-z])/g, '_');
  const Y = now.getUTCFullYear(); const M = now.getUTCMonth(); const D = now.getUTCDate();
  const today = utc(Y, M, D);
  const day = (n: number): Date => utc(Y, M, D + n);
  switch (t) {
    case 'now': return { start: now, end: now };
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

export const ymd = (d: Date): string => d.toISOString().slice(0, 10);

/** "2026-11-01 … 2026-11-30" for messages. */
export function describePeriod(p: Period): string {
  if (p.start.getTime() === p.end.getTime()) return `now (${ymd(p.start)})`;
  const last = new Date(p.end.getTime() - 86_400_000);
  return ymd(p.start) === ymd(last) ? ymd(p.start) : `${ymd(p.start)} … ${ymd(last)}`;
}
