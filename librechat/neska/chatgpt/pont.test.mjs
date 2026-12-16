// Tests for the ChatGPT bridge. Run: node --test neska/chatgpt/pont.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  CredentialStore,
  createHandler,
  sanitizeRequest,
  classifyError,
  MESSAGES,
  TOKEN_URL,
  estimateInputTokens,
  usageLine,
} from './pont.mjs';

const OWNER = 'owner@example.com';
const KEY = 'pont-key';

function jwt(payload) {
  const part = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${part({ alg: 'none' })}.${part(payload)}.sig`;
}

async function newStore({ fetchImpl, now = () => Date.now(), record } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'pont-'));
  const store = new CredentialStore({ dir, fetchImpl, now });
  if (record) {
    await store.import(JSON.stringify(record));
  }
  return { dir, store };
}

const baseRecord = (overrides = {}) => ({
  email: OWNER,
  subject: 'user-sub',
  client_id: 'oaiapp_123',
  ext_agent_host_id: 'urn:uuid:laptop',
  id_token: 'id',
  access_token: jwt({ exp: Math.floor(Date.now() / 1000) + 3600 }),
  refresh_token: 'refresh-1',
  token_type: 'Bearer',
  expires_in: 3600,
  scopes: ['chatgpt.tokens.use.direct', 'offline_access', 'openid'],
  saved_at: new Date().toISOString(),
  ...overrides,
});

function sse(events) {
  return events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
}

/** A fake api.openai.com that records what it received. */
async function fakeUpstream(respond) {
  const seen = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const entry = { method: req.method, url: req.url, auth: req.headers.authorization, body: raw ? JSON.parse(raw) : null };
    seen.push(entry);
    await respond(entry, res, seen.length);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, seen, close: () => server.close() };
}

async function bridge({ store, upstream, maxInputTokens, log }) {
  const handler = createHandler({ store, pontKey: KEY, ownerEmail: OWNER, upstream, maxInputTokens, log });
  const server = createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

const completed = [
  { type: 'response.created', response: { id: 'r1' } },
  { type: 'response.output_text.delta', delta: 'Hola' },
  { type: 'response.completed', response: { id: 'r1', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Hola' }] }] } },
];

test('sanitizeRequest keeps only what plan usage accepts', () => {
  const out = sanitizeRequest({
    model: 'm',
    input: [
      { type: 'message', role: 'system', content: 'Ets Neska.' },
      { role: 'user', content: 'hola' },
    ],
    temperature: 0.4,
    top_p: 1,
    max_output_tokens: 100,
    user: 'u',
    metadata: {},
    truncation: 'auto',
    previous_response_id: 'x',
    store: true,
    stream: false,
    reasoning: { effort: 'low' },
    tools: [{ type: 'function', name: 'f' }, { type: 'file_search' }, { type: 'image_generation' }],
  });
  assert.equal(out.store, false);
  assert.equal(out.stream, true);
  for (const f of ['temperature', 'top_p', 'max_output_tokens', 'user', 'metadata', 'truncation', 'previous_response_id']) {
    assert.equal(f in out, false, f);
  }
  assert.equal(out.input[0].role, 'developer');
  assert.deepEqual(out.tools, [{ type: 'function', name: 'f' }]);
  assert.ok(out.include.includes('reasoning.encrypted_content'));
});

test('classifyError never lets the client retry a used-up plan', () => {
  assert.deepEqual(classifyError(429, 'subscription_sharing_usage_limit_exceeded'), { key: 'limit', status: 429, retry: false });
  assert.equal(classifyError(503, 'subscription_sharing_usage_unavailable').retry, true);
  assert.equal(classifyError(500, undefined).key, 'generic');
});

test('import keeps the server host id, not the laptop one, and writes 0600', async () => {
  const { store, dir } = await newStore({ record: baseRecord() });
  const hostId = await store.hostId();
  const saved = JSON.parse(await readFile(path.join(dir, 'credentials.json'), 'utf8'));
  assert.equal(saved.ext_agent_host_id, hostId);
  assert.notEqual(hostId, 'urn:uuid:laptop');
  assert.match(hostId, /^urn:uuid:[0-9a-f-]{36}$/);
  assert.equal((await stat(path.join(dir, 'credentials.json'))).mode & 0o777, 0o600);
  await assert.rejects(store.import(JSON.stringify(baseRecord({ scopes: ['openid'] }))));
  await assert.rejects(store.import(JSON.stringify(baseRecord({ client_id: 'dynamic_agent_client' }))));
});

test('refresh rotates the token once even when two requests race', async () => {
  let calls = 0;
  const fetchImpl = async (url, init) => {
    assert.equal(url, TOKEN_URL);
    const body = new URLSearchParams(init.body);
    assert.equal(body.get('grant_type'), 'refresh_token');
    assert.equal(body.get('client_id'), 'oaiapp_123');
    assert.equal(body.get('resource'), 'https://api.openai.com/v1');
    assert.equal(body.get('scope'), null);
    calls += 1;
    await new Promise((r) => setTimeout(r, 20));
    return new Response(JSON.stringify({ access_token: jwt({ exp: Math.floor(Date.now() / 1000) + 3600 }), refresh_token: `refresh-${calls + 1}`, expires_in: 3600, scope: 'chatgpt.tokens.use.direct openid' }), { status: 200 });
  };
  const { store } = await newStore({ fetchImpl, record: baseRecord({ access_token: jwt({ exp: Math.floor(Date.now() / 1000) + 10 }) }) });
  const [a, b] = await Promise.all([store.accessToken(), store.accessToken()]);
  assert.equal(calls, 1);
  assert.equal(a, b);
  assert.equal((await store.read()).refresh_token, 'refresh-2');
});

test('a rejected refresh asks to sign in again; a network error keeps the tokens', async () => {
  const rejected = async () => new Response(JSON.stringify({ error: 'refresh_token_reused' }), { status: 400 });
  const { store } = await newStore({ fetchImpl: rejected, record: baseRecord({ access_token: jwt({ exp: 1 }) }) });
  await assert.rejects(store.accessToken(), (e) => e.key === 'signIn');
  assert.equal((await store.read()).needs_sign_in, true);

  const offline = async () => {
    throw new Error('ENOTFOUND');
  };
  const second = await newStore({ fetchImpl: offline, record: baseRecord({ access_token: jwt({ exp: 1 }) }) });
  await assert.rejects(second.store.accessToken(), (e) => e.key === 'unavailable');
  const kept = await second.store.read();
  assert.equal(kept.refresh_token, 'refresh-1');
  assert.equal(kept.needs_sign_in, undefined);
});

test('the bridge refuses other accounts and a missing key', async () => {
  const { store } = await newStore({ record: baseRecord() });
  const up = await fakeUpstream((e, res) => res.end());
  const b = await bridge({ store, upstream: up.url });
  const call = (headers) => fetch(`${b.url}/v1/responses`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: '{}' });
  assert.equal((await call({ Authorization: 'Bearer wrong', 'X-Neska-User-Email': OWNER })).status, 401);
  const other = await call({ Authorization: `Bearer ${KEY}`, 'X-Neska-User-Email': 'other@example.com' });
  assert.equal(other.status, 403);
  assert.equal((await other.json()).error.message, MESSAGES.notOwner);
  assert.equal(up.seen.length, 0);
  b.close();
  up.close();
});

test('streams through with the plan token and a clean body', async () => {
  const { store } = await newStore({ record: baseRecord() });
  const up = await fakeUpstream((e, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(sse(completed));
  });
  const b = await bridge({ store, upstream: up.url });
  const res = await fetch(`${b.url}/v1/responses`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${KEY}`, 'X-Neska-User-Email': 'Owner@Example.com', 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-x', stream: true, temperature: 1, input: [{ role: 'system', content: 'Ets Neska.' }] }),
  });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.match(text, /response\.completed/);
  const sent = up.seen[0];
  assert.equal(sent.url, '/responses');
  assert.equal(sent.auth, `Bearer ${(await store.read()).access_token}`);
  assert.equal(sent.body.store, false);
  assert.equal('temperature' in sent.body, false);
  assert.equal(sent.body.input[0].role, 'developer');
  b.close();
  up.close();
});

test('a used-up plan mid-stream reaches the chat in Catalan', async () => {
  const { store } = await newStore({ record: baseRecord() });
  const up = await fakeUpstream((e, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(sse([{ type: 'response.created', response: { id: 'r' } }, { type: 'response.failed', response: { id: 'r', error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'limit' } } }]));
  });
  const b = await bridge({ store, upstream: up.url });
  const res = await fetch(`${b.url}/v1/responses`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${KEY}`, 'X-Neska-User-Email': OWNER, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-x', stream: true, input: 'hola' }),
  });
  const text = await res.text();
  assert.ok(text.includes(JSON.stringify(MESSAGES.limit).slice(1, -1)));
  b.close();
  up.close();
});

test('a used-up plan before the stream reaches a streaming caller as a stream failure', async () => {
  const { store } = await newStore({ record: baseRecord() });
  const up = await fakeUpstream((e, res) => {
    res.writeHead(429, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'x' } }));
  });
  const b = await bridge({ store, upstream: up.url });
  const res = await fetch(`${b.url}/v1/responses`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${KEY}`, 'X-Neska-User-Email': OWNER, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-x', input: 'hola', stream: true }),
  });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.match(text, /event: response\.failed/);
  assert.ok(text.includes('subscription_sharing_usage_limit_exceeded'));
  assert.ok(text.includes(JSON.stringify(MESSAGES.limit).slice(1, -1)));
  b.close();
  up.close();
});

test('a used-up plan before the stream is a 429 the client must not retry', async () => {
  const { store } = await newStore({ record: baseRecord() });
  const up = await fakeUpstream((e, res) => {
    res.writeHead(429, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'x' } }));
  });
  const b = await bridge({ store, upstream: up.url });
  const res = await fetch(`${b.url}/v1/responses`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${KEY}`, 'X-Neska-User-Email': OWNER, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-x', input: 'hola' }),
  });
  assert.equal(res.status, 429);
  assert.equal(res.headers.get('x-should-retry'), 'false');
  assert.equal((await res.json()).error.message, MESSAGES.limit);
  b.close();
  up.close();
});

test('a 401 refreshes once and retries; non-stream callers get the final response', async () => {
  const fetchImpl = async () => new Response(JSON.stringify({ access_token: 'fresh', refresh_token: 'refresh-2', expires_in: 3600 }), { status: 200 });
  const { store } = await newStore({ fetchImpl, record: baseRecord() });
  const up = await fakeUpstream((e, res, n) => {
    if (n === 1) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end('{"detail":"expired"}');
    }
    assert.equal(e.auth, 'Bearer fresh');
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(sse(completed));
  });
  const b = await bridge({ store, upstream: up.url });
  const res = await fetch(`${b.url}/v1/responses`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${KEY}`, 'X-Neska-User-Email': OWNER, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-x', input: 'títol' }),
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).id, 'r1');
  assert.equal(up.seen.length, 2);
  b.close();
  up.close();
});

test('without credentials the chat says how to connect', async () => {
  const { store } = await newStore();
  const b = await bridge({ store, upstream: 'http://127.0.0.1:1' });
  const res = await fetch(`${b.url}/v1/responses`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${KEY}`, 'X-Neska-User-Email': OWNER, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-x', input: 'hola', stream: true }),
  });
  assert.equal(res.status, 200);
  assert.ok((await res.text()).includes(JSON.stringify(MESSAGES.notConnected).slice(1, -1)));
  b.close();
});

test('status never shows tokens', async () => {
  const { store } = await newStore({ record: baseRecord() });
  const s = JSON.stringify(await store.status());
  assert.equal(s.includes('refresh-1'), false);
  assert.ok(s.includes(OWNER));
});

test('keepAlive refreshes only when the token set is old', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return new Response(JSON.stringify({ access_token: jwt({ exp: Math.floor(Date.now() / 1000) + 3600 }), refresh_token: 'r2', expires_in: 3600 }), { status: 200 });
  };
  const { store, dir } = await newStore({ fetchImpl, record: baseRecord() });
  assert.equal(await store.keepAlive(), false);
  const old = JSON.parse(await readFile(path.join(dir, 'credentials.json'), 'utf8'));
  old.saved_at = new Date(Date.now() - 4 * 24 * 3600 * 1000).toISOString();
  await writeFile(path.join(dir, 'credentials.json'), JSON.stringify(old));
  assert.equal(await store.keepAlive(), true);
  assert.equal(calls, 1);
});

test('estimateInputTokens counts a native PDF by its size, not its base64 text', () => {
  const pdfBytes = 1_241_583; // escandalls_obrador.pdf, 229 pages, ~694k tokens on the plan
  const b64 = Buffer.alloc(pdfBytes).toString('base64');
  const estimate = estimateInputTokens({
    input: [
      { role: 'developer', content: 'Ets Neska.' },
      { role: 'user', content: [{ type: 'input_file', filename: 'a.pdf', file_data: `data:application/pdf;base64,${b64}` }, { type: 'input_text', text: 'Quin cost té el pa?' }] },
    ],
  });
  assert.ok(estimate > 550_000 && estimate < 800_000, `estimate ${estimate}`);
  assert.ok(estimateInputTokens({ input: [{ role: 'user', content: 'hola' }] }) < 10);
});

test('a call past the ceiling is refused in Catalan before it reaches the plan', async () => {
  const { store } = await newStore({ record: baseRecord() });
  const upstream = await fakeUpstream((_e, res) => res.end(sse(completed)));
  const lines = [];
  const b = await bridge({ store, upstream: upstream.url, maxInputTokens: 1000, log: (l) => lines.push(l) });
  try {
    const res = await fetch(`${b.url}/v1/responses`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${KEY}`, 'x-neska-user-email': OWNER, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'm', stream: true, input: [{ role: 'user', content: 'x'.repeat(20_000) }] }),
    });
    const text = await res.text();
    assert.equal(upstream.seen.length, 0);
    assert.match(text, /response\.failed/);
    assert.ok(text.includes('massa gran'));
    assert.ok(lines.some((l) => l.startsWith('refused: about')));
  } finally {
    b.close();
    upstream.close();
  }
});

test('every finished call logs its usage, never its content', async () => {
  const { store } = await newStore({ record: baseRecord() });
  const done = [
    { type: 'response.created', response: { id: 'r1' } },
    { type: 'response.completed', response: { id: 'r1', model: 'gpt-x', usage: { input_tokens: 1200, input_tokens_details: { cached_tokens: 800 }, output_tokens: 40, output_tokens_details: { reasoning_tokens: 10 } }, output: [] } },
  ];
  const upstream = await fakeUpstream((_e, res) => res.end(sse(done)));
  const lines = [];
  const b = await bridge({ store, upstream: upstream.url, log: (l) => lines.push(l) });
  try {
    const res = await fetch(`${b.url}/v1/responses`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${KEY}`, 'x-neska-user-email': OWNER, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-x', stream: true, input: [{ role: 'user', content: 'secret text' }] }),
    });
    await res.text();
    const usage = lines.find((l) => l.startsWith('usage '));
    assert.match(usage, /^usage model=gpt-x in=1200 cached=800 out=40 reasoning=10 estimate=\d+$/);
    assert.ok(!lines.join('\n').includes('secret'));
  } finally {
    b.close();
    upstream.close();
  }
});

test('usageLine tolerates a response without usage', () => {
  assert.equal(usageLine({}, 5), 'usage model=- in=? cached=0 out=? reasoning=0 estimate=5');
});
