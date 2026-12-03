// Chat page: sends a question to /api/chat and renders the Server-Sent Events it streams back
// (status, token, answer, done, error). Plain JavaScript, no build step.

const $ = (id) => document.getElementById(id);
const messages = $('messages');
const input = $('input');
const send = $('send');
const stop = $('stop');
let sessionId = crypto.randomUUID();
let controller;

const EXAMPLES = [
  'How many tasks are currently in delay?',
  'Which domains are overdue?',
  'Open domains per developer',
  'Show QA pass rate per QA person',
  'How many domains were submitted on time last month?',
  'What is the region of RD-655?',
];

function el(tag, props = {}, ...children) {
  const e = document.createElement(tag);
  Object.assign(e, props);
  for (const c of children) if (c != null) e.append(c);
  return e;
}

/** **bold** and _italic_ only; everything else is text. */
function inline(text) {
  const frag = document.createDocumentFragment();
  for (const part of text.split(/(\*\*[^*]+\*\*|_[^_]+_)/g)) {
    if (part.startsWith('**') && part.endsWith('**')) frag.append(el('b', { textContent: part.slice(2, -2) }));
    else if (part.length > 2 && part.startsWith('_') && part.endsWith('_')) frag.append(el('i', { textContent: part.slice(1, -1) }));
    else frag.append(part);
  }
  return frag;
}

function table(block) {
  const isNum = (s) => /^-?[\d,]+(\.\d+)?%?$/.test(s);
  const t = el('table');
  if (block.title) t.append(el('caption', {}, inline(block.title)));
  t.append(el('thead', {}, el('tr', {}, ...block.columns.map((c) => el('th', { textContent: c })))));
  t.append(el('tbody', {}, ...block.rows.map((r) => el('tr', {}, ...r.map((v) => el('td', { textContent: v, className: isNum(v) ? 'num' : '' }))))));
  return el('div', { className: 'table-wrap' }, t);
}

function renderAnswer(bubble, a) {
  for (const b of a.blocks) {
    if (b.type === 'text') for (const para of b.text.split(/\n\n+/)) bubble.append(el('p', {}, inline(para)));
    else if (b.type === 'table') bubble.append(table(b));
    else if (b.type === 'options') bubble.append(el('div', { className: 'options' }, ...b.options.map((o) => el('button', { type: 'button', textContent: o, onclick: () => ask(o) }))));
  }
  if (a.understood) bubble.append(el('div', { className: 'understood' }, el('b', { textContent: 'Understood: ' }), a.understood));
  if (a.countedAs) bubble.append(el('details', { className: 'how' }, el('summary', { textContent: 'How this is counted' }), el('p', { textContent: a.countedAs })));
  for (const n of a.notes ?? []) bubble.append(el('div', { className: 'note', textContent: n }));
  if (a.debug) bubble.append(el('details', { className: 'how' }, el('summary', { textContent: 'Debug: form and queries' }), el('pre', { className: 'debug', textContent: JSON.stringify(a.debug, null, 2) })));
}

function addMessage(role, text) {
  $('empty')?.remove();
  const bubble = el('div', { className: 'bubble' });
  if (text) bubble.textContent = text;
  const msg = el('div', { className: `msg ${role}` }, bubble);
  messages.append(msg);
  messages.scrollTop = messages.scrollHeight;
  return bubble;
}

async function* events(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buf += decoder.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const raw = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const event = /^event: (.*)$/m.exec(raw)?.[1];
      const data = /^data: (.*)$/m.exec(raw)?.[1];
      if (event && data) yield { event, data: JSON.parse(data) };
    }
  }
}

function busy(on) {
  send.hidden = on;
  stop.hidden = !on;
  input.disabled = on;
  if (!on) input.focus();
}

async function ask(question) {
  if (!question.trim() || controller) return;
  addMessage('user', question);
  const bubble = addMessage('bot');
  const status = el('div', { className: 'status', textContent: 'thinking…' });
  bubble.append(status);
  let streamed;
  controller = new AbortController();
  busy(true);
  try {
    const res = await fetch('/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId, message: question }), signal: controller.signal });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? `HTTP ${res.status}`);
    for await (const { event, data } of events(res)) {
      if (event === 'status') status.textContent = data.text;
      else if (event === 'token') { streamed ??= bubble.insertBefore(el('p'), status); streamed.textContent += data.text; }
      else if (event === 'answer') { status.remove(); if (streamed) streamed.remove(); renderAnswer(bubble, data); }
      else if (event === 'error') { status.remove(); bubble.append(el('p', { className: 'error', textContent: data.message })); }
      messages.scrollTop = messages.scrollHeight;
    }
  } catch (e) {
    status.remove();
    if (e.name !== 'AbortError') bubble.append(el('p', { className: 'error', textContent: e.message }));
    else bubble.append(el('p', { className: 'note', textContent: 'Stopped.' }));
  } finally {
    controller = undefined;
    busy(false);
  }
}

$('composer').addEventListener('submit', (e) => { e.preventDefault(); const q = input.value; input.value = ''; send.disabled = true; ask(q); });
input.addEventListener('input', () => { send.disabled = !input.value.trim(); input.style.height = 'auto'; input.style.height = `${input.scrollHeight}px`; });
input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('composer').requestSubmit(); } });
stop.addEventListener('click', () => controller?.abort());
$('newChat').addEventListener('click', () => {
  void fetch('/api/session/clear', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId }) });
  sessionId = crypto.randomUUID();
  location.reload();
});
$('capsBtn').addEventListener('click', async () => {
  const list = $('capsList');
  if (!list.childElementCount) {
    const { metrics } = await (await fetch('/api/capabilities')).json();
    list.append(el('dl', {}, ...metrics.flatMap((m) => [el('dt', { textContent: m.label }), el('dd', { textContent: `${m.description} Words: ${m.aliases.slice(0, 5).join(', ')}.` })])));
  }
  $('caps').showModal();
});
$('chips').append(...EXAMPLES.map((q) => el('button', { type: 'button', textContent: q, onclick: () => ask(q) })));

fetch('/api/health').then((r) => r.json()).then((h) => {
  const s = $('health');
  s.className = `health ${h.ok ? 'ok' : 'bad'}`;
  s.textContent = h.ok ? `${h.chatModel} · ${h.database.database}` : h.problems.join(' ');
  s.title = `Database ${h.database.database} on ${h.database.host}: ${Object.entries(h.database.counts).map(([k, v]) => `${k} ${v}`).join(', ')}`;
}).catch(() => { $('health').className = 'health bad'; $('health').textContent = 'server unreachable'; });
input.focus();
