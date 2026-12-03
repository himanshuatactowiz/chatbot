interface ChatEvents {
  status: { text: string };
  token: { text: string };
  sources: {
    route: string;
    rewritten?: string;
    tools: { tool: string; args: unknown; output?: unknown; error?: string }[];
    records: { type: string; title: string; score: number }[];
  };
  done: { seconds: number; model?: string; temperature?: number; aborted: boolean; perf?: string };
  envelope: Envelope;
  error: { message: string };
}

type Scalar = string | number | boolean | null;
type Block =
  | { type: 'metric'; label: string; value: Scalar; title?: string }
  | { type: 'table'; title?: string; columns: string[]; rows: Scalar[][]; total: number; truncated: boolean }
  | { type: 'chart'; title?: string; kind: 'bar' | 'line'; labels: string[]; series: { name: string; values: (number | null)[] }[] }
  | { type: 'text'; text: string };
interface Envelope { blocks: Block[]; interpretation: string[]; notes: string[]; queries: { purpose: string; collection: string; pipeline: unknown[] }[] }

type Config = Record<string, string | number | boolean | undefined>;

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
};

const messagesEl = $<HTMLElement>('messages');
const emptyEl = $<HTMLElement>('empty');
const form = $<HTMLFormElement>('composer');
const input = $<HTMLTextAreaElement>('input');
const sendBtn = $<HTMLButtonElement>('send');
const stopBtn = $<HTMLButtonElement>('stop');

/** crypto.randomUUID() only exists on HTTPS/localhost; getRandomValues works over plain http://<ip>. */
function newId(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

/** Per page load: reloading the page or pressing "New chat" starts a fresh conversation. */
let sessionId = newId();
let controller: AbortController | undefined;
let busy = false;

const SUGGESTIONS: { label: string; query: string }[] = [
  { label: 'Open work', query: 'How many tasks are yet due?' },
  { label: 'Terminated domains', query: 'How many domains are Terminated?' },
  { label: 'Team structure', query: 'Who reports to Krushil Gajjar?' },
  { label: 'QA performance', query: 'Show QA pass rate per QA person' },
  { label: 'Developer workload', query: 'Which developers have the most domains?' },
  { label: 'Overdue domains', query: 'Which domains are overdue?' },
];

const AVATAR_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.9 4.6L18.5 9l-4.6 1.9L12 15.5l-1.9-4.6L5.5 9l4.6-1.4L12 3z"/></svg>';

// ---------- markdown (escape first, then a small safe subset) ----------
const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function inline(s: string): string {
  return esc(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/(^|\s)_([^_\n]+)_(?=\s|[.,;:!?]|$)/g, '$1<em>$2</em>');
}

function renderMarkdown(src: string): string {
  const lines = src.replace(/\r/g, '').split('\n');
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    if (/^#{1,4}\s+/.test(line)) {
      out.push(`<h4>${inline(line.replace(/^#{1,4}\s+/, ''))}</h4>`);
      i++;
    } else if (/^-{3,}\s*$/.test(line)) {
      out.push('<hr>');
      i++;
    } else if (line.startsWith('```')) {
      const code: string[] = [];
      i++;
      while (i < lines.length && !(lines[i] ?? '').startsWith('```')) code.push(lines[i++] ?? '');
      i++;
      out.push(`<pre><code>${esc(code.join('\n'))}</code></pre>`);
    } else if (/^\s*\|.*\|\s*$/.test(line) && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1] ?? '')) {
      const cells = (l: string): string[] => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      const head = cells(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i] ?? '')) rows.push(cells(lines[i++] ?? ''));
      out.push(`<table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`);
    } else if (/^\s*([-*•]|\d+[.)])\s+/.test(line)) {
      const ordered = /^\s*\d+[.)]/.test(line);
      const items: string[] = [];
      while (i < lines.length && /^\s*([-*•]|\d+[.)])\s+/.test(lines[i] ?? '')) items.push((lines[i++] ?? '').replace(/^\s*([-*•]|\d+[.)])\s+/, ''));
      const tag = ordered ? 'ol' : 'ul';
      out.push(`<${tag}>${items.map((t) => `<li>${inline(t)}</li>`).join('')}</${tag}>`);
    } else if (line.trim() === '') {
      i++;
    } else {
      const para: string[] = [];
      while (i < lines.length && (lines[i] ?? '').trim() !== '' && !(lines[i] ?? '').startsWith('```') && !/^#{1,4}\s+/.test(lines[i] ?? '') && !/^-{3,}\s*$/.test(lines[i] ?? '') && !/^\s*([-*•]|\d+[.)])\s+/.test(lines[i] ?? '') && !/^\s*\|.*\|\s*$/.test(lines[i] ?? '')) para.push(lines[i++] ?? '');
      out.push(`<p>${para.map(inline).join('<br>')}</p>`);
    }
  }
  return out.join('');
}

// ---------- chat ----------
function scrollDown(): void {
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

function addUser(text: string): void {
  emptyEl.hidden = true;
  const row = document.createElement('div');
  row.className = 'msg user';
  const b = document.createElement('div');
  b.className = 'bubble';
  b.textContent = text;
  row.append(b);
  messagesEl.append(row);
  scrollDown();
}

function addBot(): { bubble: HTMLElement; body: HTMLElement; status: HTMLElement } {
  const row = document.createElement('div');
  row.className = 'msg bot';
  const avatar = document.createElement('div');
  avatar.className = 'avatar';
  avatar.innerHTML = AVATAR_SVG;
  const bubble = document.createElement('div');
  bubble.className = 'content';
  const status = document.createElement('div');
  status.className = 'thinking';
  status.innerHTML = '<span class="dots"><i></i><i></i><i></i></span><span class="label">Thinking…</span>';
  const body = document.createElement('div');
  body.className = 'body';
  bubble.append(status, body);
  row.append(avatar, bubble);
  messagesEl.append(row);
  scrollDown();
  return { bubble, body, status };
}

async function* sse(res: Response): AsyncGenerator<{ event: string; data: unknown }> {
  if (!res.body) throw new Error('No response stream');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const chunk = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      let event = 'message';
      let data = '';
      for (const l of chunk.split('\n')) {
        if (l.startsWith('event: ')) event = l.slice(7);
        else if (l.startsWith('data: ')) data += l.slice(6);
      }
      if (data) yield { event, data: JSON.parse(data) as unknown };
    }
  }
}

function updateSend(): void {
  sendBtn.disabled = busy || input.value.trim() === '';
}

function setBusy(on: boolean): void {
  busy = on;
  sendBtn.hidden = on;
  stopBtn.hidden = !on;
  input.disabled = on;
  updateSend();
  if (!on) input.focus();
}

/** An error the server reported (already in its chat log). */
class ServerError extends Error {}

function reportClientError(question: string, e: unknown): void {
  const err = e instanceof Error ? e : new Error(String(e));
  void fetch('/api/client-error', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId, question: question.slice(0, 1500), message: err.message.slice(0, 1000), ...(err.stack ? { stack: err.stack.slice(0, 4000) } : {}) }),
  }).catch(() => undefined);
}

async function send(text: string): Promise<void> {
  if (busy || !text.trim()) return;
  addUser(text);
  input.value = '';
  autosize();
  const { bubble, body, status } = addBot();
  const label = status.querySelector('.label') as HTMLElement;
  let answer = '';
  let gotToken = false;
  let gotData = false;
  setBusy(true);
  controller = new AbortController();

  try {
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, message: text }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(err.error ?? `HTTP ${res.status}`);
    }
    for await (const ev of sse(res)) {
      const d = ev.data as ChatEvents[keyof ChatEvents];
      if (ev.event === 'status') {
        label.textContent = (d as ChatEvents['status']).text;
      } else if (ev.event === 'envelope') {
        status.remove();
        body.before(renderEnvelope(d as ChatEvents['envelope']));
        gotData = true;
        scrollDown();
      } else if (ev.event === 'token') {
        if (!gotToken) { gotToken = true; status.remove(); body.classList.add('caret'); }
        answer += (d as ChatEvents['token']).text;
        body.innerHTML = renderMarkdown(answer);
        scrollDown();
      } else if (ev.event === 'sources') {
        status.remove();
        body.classList.remove('caret');
        appendSources(bubble, d as ChatEvents['sources']);
      } else if (ev.event === 'done') {
        const m = d as ChatEvents['done'];
        const meta = document.createElement('div');
        meta.className = 'meta';
        // Model / temperature / per-step timings arrive only with SHOW_DEBUG=true.
        meta.textContent = `${m.aborted ? 'stopped · ' : ''}${m.seconds}s${m.model ? ` · ${m.model} · temp ${m.temperature ?? ''}` : ''}`;
        if (m.perf) meta.title = m.perf; // hover the timing line for the per-step breakdown
        bubble.append(meta);
      } else if (ev.event === 'error') {
        throw new ServerError((d as ChatEvents['error']).message);
      }
    }
  } catch (e) {
    status.remove();
    if (e instanceof DOMException && e.name === 'AbortError') {
      if (!answer && !gotData) body.innerHTML = '<p><em>Stopped.</em></p>';
    } else {
      bubble.classList.add('error');
      body.textContent = `Something went wrong: ${e instanceof Error ? e.message : String(e)}`;
      // The server logs its own failures; anything else broke here in the browser, so send it to the chat log.
      if (!(e instanceof ServerError)) reportClientError(text, e);
    }
  } finally {
    body.classList.remove('caret');
    controller = undefined;
    setBusy(false);
    scrollDown();
  }
}

// ---------- answer envelope (data blocks, rendered before the summary) ----------
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};
const fmt = (v: Scalar): string => (v === null ? '—' : typeof v === 'number' ? v.toLocaleString() : String(v));

function renderEnvelope(env: Envelope): HTMLElement {
  const root = el('div', 'body env');
  let metrics: HTMLElement | undefined;
  for (const b of env.blocks) {
    if (b.type !== 'metric') metrics = undefined;
    if (b.type === 'metric') {
      if (!metrics) { if (b.title) root.append(el('div', 'block-title', b.title)); metrics = el('div', 'metrics'); root.append(metrics); }
      const card = el('div', 'metric');
      card.append(el('div', 'metric-value', fmt(b.value)), el('div', 'metric-label', b.label));
      metrics.append(card);
    } else if (b.type === 'text') root.append(el('p', '', b.text));
    else if (b.type === 'table') root.append(renderTable(b));
    else root.append(renderChart(b));
  }
  if (env.interpretation.length) root.append(el('p', 'interp', `Interpreted as: ${env.interpretation.join(' · ')}`));
  if (env.notes.length) root.append(el('p', 'interp', `Notes: ${env.notes.join('; ')}`));
  if (env.queries.length) {
    const d = el('details', 'src');
    d.append(el('summary', '', 'Query used'), el('pre', '', env.queries.map((q) => `// ${q.purpose}\ndb.${q.collection}.aggregate(${JSON.stringify(q.pipeline, null, 1)})`).join('\n\n')));
    root.append(d);
  }
  return root;
}

/** Table with click-to-sort headers (numbers sort numerically). */
function renderTable(b: Extract<Block, { type: 'table' }>): HTMLElement {
  const wrap = el('div');
  if (b.title) wrap.append(el('div', 'block-title', b.title));
  const table = el('table', 'data');
  const thead = el('thead'); const tr = el('tr');
  const tbody = el('tbody');
  let rows = b.rows.slice();
  let sortCol = -1; let dir = 1;
  const fill = (): void => {
    tbody.replaceChildren(...rows.map((r) => { const row = el('tr'); for (const c of r) { const td = el('td', typeof c === 'number' ? 'num' : '', fmt(c)); row.append(td); } return row; }));
  };
  b.columns.forEach((c, i) => {
    const th = el('th', '', c);
    th.addEventListener('click', () => {
      dir = sortCol === i ? -dir : (typeof b.rows[0]?.[i] === 'number' ? -1 : 1); sortCol = i;
      rows = b.rows.slice().sort((x, y) => {
        const a = x[i] ?? null; const z = y[i] ?? null;
        if (a === z) return 0; if (a === null) return 1; if (z === null) return -1;
        return (typeof a === 'number' && typeof z === 'number' ? a - z : String(a).localeCompare(String(z))) * dir;
      });
      thead.querySelectorAll('th').forEach((h, j) => { h.dataset['sort'] = j === i ? (dir > 0 ? 'asc' : 'desc') : ''; });
      fill();
    });
    tr.append(th);
  });
  thead.append(tr); table.append(thead, tbody); fill();
  wrap.append(table);
  wrap.append(el('div', 'table-foot', `${b.total.toLocaleString()} row${b.total === 1 ? '' : 's'}${b.truncated ? ' (first 200 shown)' : ''}`));
  return wrap;
}

/** Dependency-free SVG bar / line chart. */
function renderChart(b: Extract<Block, { type: 'chart' }>): HTMLElement {
  const wrap = el('div', 'chart');
  if (b.title) wrap.append(el('div', 'block-title', b.title));
  const W = 640; const H = 240; const P = { l: 44, r: 12, t: 12, b: 48 };
  const all = b.series.flatMap((s) => s.values.filter((v): v is number => v !== null));
  const max = Math.max(1, ...all); const n = b.labels.length;
  const x = (i: number): number => P.l + ((W - P.l - P.r) * (i + 0.5)) / n;
  const y = (v: number): number => H - P.b - ((H - P.t - P.b) * v) / max;
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`); svg.setAttribute('role', 'img');
  const add = (tag: string, attrs: Record<string, string | number>, text?: string): SVGElement => {
    const e = document.createElementNS(ns, tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
    if (text !== undefined) e.textContent = text; svg.append(e); return e;
  };
  for (const f of [0, 0.5, 1]) { add('line', { x1: P.l, x2: W - P.r, y1: y(max * f), y2: y(max * f), class: 'grid' }); add('text', { x: P.l - 6, y: y(max * f) + 4, class: 'axis', 'text-anchor': 'end' }, fmt(Math.round(max * f))); }
  const step = Math.ceil(n / 12);
  b.labels.forEach((l, i) => { if (i % step === 0) add('text', { x: x(i), y: H - P.b + 16, class: 'axis', 'text-anchor': 'middle' }, l.length > 12 ? `${l.slice(0, 11)}…` : l); });
  b.series.forEach((s, si) => {
    if (b.kind === 'line') {
      const pts = s.values.map((v, i) => (v === null ? null : `${x(i)},${y(v)}`)).filter(Boolean).join(' ');
      add('polyline', { points: pts, class: `series s${si}`, fill: 'none' });
    } else {
      const bw = ((W - P.l - P.r) / n) * 0.8 / b.series.length;
      s.values.forEach((v, i) => { if (v === null) return; const r = add('rect', { x: x(i) - (bw * b.series.length) / 2 + si * bw, y: y(v), width: Math.max(bw, 1), height: H - P.b - y(v), class: `bar s${si}` }); r.append(Object.assign(document.createElementNS(ns, 'title'), { textContent: `${b.labels[i] ?? ''}: ${fmt(v)}` })); });
    }
  });
  wrap.append(svg);
  if (b.series.length > 1) wrap.append(el('div', 'legend', b.series.map((s) => s.name).join(' · ')));
  return wrap;
}

function appendSources(bubble: HTMLElement, s: ChatEvents['sources']): void {
  if (!s.tools.length && !s.records.length && !s.rewritten) return;
  const d = document.createElement('details');
  d.className = 'src';
  const sum = document.createElement('summary');
  sum.textContent = `Sources (${s.route})`;
  const pre = document.createElement('pre');
  const parts: string[] = [];
  if (s.rewritten) parts.push(`Understood as: ${s.rewritten}`);
  for (const t of s.tools) parts.push(`tool ${t.tool}\nargs ${JSON.stringify(t.args)}\n${t.error ? 'ERROR ' + t.error : 'result ' + JSON.stringify(t.output, null, 1)}`);
  if (s.records.length) parts.push('records:\n' + s.records.map((r) => `  ${r.score.toFixed(2)} [${r.type}] ${r.title}`).join('\n'));
  pre.textContent = parts.join('\n\n');
  d.append(sum, pre);
  bubble.append(d);
}

// ---------- composer ----------
const MAX_INPUT_HEIGHT = 160;
function autosize(): void {
  input.style.height = 'auto';
  const needed = input.scrollHeight;
  input.style.height = `${Math.min(needed, MAX_INPUT_HEIGHT)}px`;
  // Only show a scrollbar once the text really exceeds the maximum height.
  input.style.overflowY = needed > MAX_INPUT_HEIGHT ? 'auto' : 'hidden';
  updateSend();
}
input.addEventListener('input', autosize);
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    form.requestSubmit();
  }
});
form.addEventListener('submit', (e) => {
  e.preventDefault();
  void send(input.value);
});
stopBtn.addEventListener('click', () => controller?.abort());

$('newChat').addEventListener('click', () => {
  controller?.abort();
  void fetch('/api/session/clear', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId }) }).catch(() => undefined);
  sessionId = newId();
  messagesEl.querySelectorAll('.msg').forEach((n) => n.remove());
  emptyEl.hidden = false;
  input.focus();
});

const chips = $<HTMLElement>('chips');
for (const s of SUGGESTIONS) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'card';
  const title = document.createElement('b');
  title.textContent = s.label;
  const sub = document.createElement('span');
  sub.textContent = s.query;
  b.append(title, sub);
  b.addEventListener('click', () => void send(s.query));
  chips.append(b);
}

// ---------- health ----------
async function health(): Promise<void> {
  const dot = $<HTMLElement>('health');
  const text = $<HTMLElement>('healthText');
  try {
    const h = (await (await fetch('/api/health')).json()) as { ok: boolean; problems: string[]; index: { docs: number }; chatModel: string; reindexing: boolean; debug?: boolean };
    dot.className = `dot ${h.ok ? 'ok' : 'bad'}`;
    $('settingsBtn').hidden = !h.debug; // developer settings only with SHOW_DEBUG=true
    if (!h.debug) { text.textContent = h.ok ? 'Online' : 'Not ready'; text.title = ''; return; }
    text.textContent = h.ok ? `${h.chatModel} · ${h.index.docs.toLocaleString()} records${h.reindexing ? ' · syncing…' : ''}` : (h.problems[0] ?? 'Not ready');
    text.title = h.problems.join('\n');
  } catch {
    dot.className = 'dot bad';
    text.textContent = 'Server unreachable';
  }
}
void health();
setInterval(() => void health(), 15000);

// ---------- settings drawer ----------
const drawer = $<HTMLElement>('drawer');
const settingsForm = $<HTMLFormElement>('settingsForm');
const settingsMsg = $<HTMLElement>('settingsMsg');
const NUMERIC = new Set(['temperature', 'topP', 'topK', 'numCtx', 'numPredict', 'plannerMaxTokens', 'summaryMaxTokens', 'maxContinuations', 'repeatPenalty', 'seed', 'maxToolIterations', 'retrievalTopK', 'minScore', 'maxContextChars']);

async function putConfig(key: string, value: string): Promise<boolean> {
  const res = await fetch('/api/config', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key, value }) });
  const body = (await res.json()) as { error?: string };
  settingsMsg.textContent = res.ok ? `${key} saved. Applies to the next question.` : `Not saved: ${body.error ?? res.status}`;
  return res.ok;
}

const GROUPS: [string, string[]][] = [
  ['Model', ['chatModel', 'embedModel', 'baseUrl', 'keepAlive']],
  ['Generation', ['temperature', 'topP', 'topK', 'repeatPenalty', 'numCtx', 'numPredict', 'plannerMaxTokens', 'summaryMaxTokens', 'maxContinuations', 'seed', 'think']],
  ['Answers', ['routerMode', 'answerMode', 'retrievalTopK', 'minScore', 'maxContextChars', 'maxToolIterations', 'showSources', 'systemPrompt']],
];
const WIDE = new Set(['chatModel', 'embedModel', 'baseUrl', 'systemPrompt']);

async function openSettings(): Promise<void> {
  const { config, keys } = (await (await fetch('/api/config')).json()) as { config: Config; keys: string[] };
  settingsForm.replaceChildren();
  const grouped = new Set(GROUPS.flatMap(([, k]) => k));
  const sections: [string, string[]][] = GROUPS.map(([t, k]) => [t, k.filter((x) => keys.includes(x))]);
  const rest = keys.filter((k) => !grouped.has(k));
  if (rest.length) sections.push(['Other', rest]);
  for (const [title, sectionKeys] of sections) {
    const group = document.createElement('section');
    group.className = 'group';
    const h = document.createElement('h3');
    h.textContent = title;
    const grid = document.createElement('div');
    grid.className = 'grid';
    group.append(h, grid);
    settingsForm.append(group);
    for (const key of sectionKeys) grid.append(buildField(key, config[key]));
  }
  settingsMsg.textContent = '';
  drawer.hidden = false;
  backdrop.hidden = false;
}

const CHOICES: Record<string, string[]> = { routerMode: ['auto', 'rag', 'tools'], answerMode: ['narrate', 'template', 'llm'] };

function buildField(key: string, current: Config[string]): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = WIDE.has(key) ? 'field wide' : 'field';
  const label = document.createElement('label');
  label.textContent = key.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, (c) => c.toUpperCase());
  label.htmlFor = `cfg-${key}`;
  let ctl: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
  const choices = CHOICES[key];
  if (choices) {
    ctl = document.createElement('select');
    for (const v of choices) ctl.append(new Option(v, v, false, v === current));
  } else if (typeof current === 'boolean') {
    ctl = document.createElement('select');
    for (const v of ['true', 'false']) ctl.append(new Option(v, v, false, String(current) === v));
  } else if (key === 'systemPrompt') {
    ctl = document.createElement('textarea');
    ctl.rows = 4;
    ctl.value = current === undefined ? '' : String(current);
    ctl.placeholder = '(built-in prompt)';
  } else {
    ctl = document.createElement('input');
    ctl.type = NUMERIC.has(key) ? 'number' : 'text';
    if (NUMERIC.has(key)) ctl.step = 'any';
    ctl.value = current === undefined ? '' : String(current);
  }
  ctl.id = `cfg-${key}`;
  ctl.addEventListener('change', () => {
    const raw = ctl.value.trim();
    const value = raw === '' ? 'none' : raw;
    void putConfig(key, value).then((ok) => ctl.classList.toggle('bad', !ok));
  });
  wrap.append(label, ctl);
  return wrap;
}

const backdrop = $<HTMLElement>('backdrop');
const closeDrawer = (): void => { drawer.hidden = true; backdrop.hidden = true; };
backdrop.addEventListener('click', closeDrawer);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !drawer.hidden) closeDrawer(); });
$('settingsBtn').addEventListener('click', () => void openSettings());
$('closeDrawer').addEventListener('click', closeDrawer);
settingsForm.addEventListener('submit', (e) => e.preventDefault());
$('resetBtn').addEventListener('click', () => {
  void fetch('/api/config', { method: 'DELETE' }).then(() => openSettings());
});
$('reindexBtn').addEventListener('click', () => {
  void fetch('/api/reindex', { method: 'POST' }).then((r) => { settingsMsg.textContent = r.ok ? 'Re-sync started. It runs after any current question.' : 'Re-sync could not start.'; });
});

input.focus();
