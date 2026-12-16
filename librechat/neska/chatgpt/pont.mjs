#!/usr/bin/env node
// Neska ChatGPT bridge ("pont"): lets one person's Neska run on their own ChatGPT plan through
// OpenAI's "Sign in with ChatGPT" plan usage for open-source apps on the user's own VM
// (developers.openai.com/siwc/token-sharing-open-source/self-hosted-vms).
//
// It runs as the `chatgpt` service on the private compose network and is the only place that
// holds the ChatGPT tokens. LibreChat talks to it as an OpenAI-compatible endpoint; the bridge
//   - accepts only LibreChat (shared key) and only the plan owner's account (email header that
//     LibreChat fills in on the server, never the browser),
//   - refreshes the tokens itself (access 1 h, rotating refresh 30 days), one refresh at a time,
//   - sends exactly what plan usage accepts to POST https://api.openai.com/v1/responses
//     (store:false, stream:true, no system role, none of the rejected fields, no hosted tools),
//   - turns plan errors into one clear Catalan sentence and never falls back to another payer.
//
// Node built-ins only. Commands:
//   node pont.mjs            serve (PORT, default 8787)
//   node pont.mjs importa    read a credentials file from stdin and save it (keeps this host's id)
//   node pont.mjs estat      who is connected and until when (never prints tokens)
//   node pont.mjs models     the models this plan offers
//   node pont.mjs surt       sign out: revoke the refresh token and delete the credentials

import { createServer } from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

export const AUTH_ISSUER = 'https://auth.openai.com';
export const TOKEN_URL = `${AUTH_ISSUER}/api/accounts/oauth/token`;
export const RESOURCE = 'https://api.openai.com/v1';
export const PLAN_SCOPE = 'chatgpt.tokens.use.direct';
const USAGE_URL = 'https://chatgpt.com/settings/usage';

// Fields plan usage rejects (preview limitations), removed before sending.
export const FORBIDDEN_FIELDS = [
  'background',
  'conversation',
  'max_output_tokens',
  'max_tool_calls',
  'metadata',
  'moderation',
  'multi_agent',
  'prompt',
  'prompt_cache_retention',
  'safety_identifier',
  'temperature',
  'top_logprobs',
  'top_p',
  'truncation',
  'user',
  'previous_response_id',
  'service_tier',
];
// Tool types we may send: our own tools. Hosted tools (file search, code interpreter, image
// generation, hosted MCP, computer use, tool search) are not available on plan usage.
const ALLOWED_TOOL_TYPES = new Set(['function', 'custom', 'namespace']);

// One sentence each, in plain Catalan. The person sees these in the chat.
export const MESSAGES = {
  limit: `Has arribat al límit del teu pla de ChatGPT. Quan es renovi, torna-ho a provar. Pots veure quan es renova a ${USAGE_URL}.`,
  unavailable: 'El teu pla de ChatGPT no respon ara mateix. Torna-ho a provar d’aquí a una estona.',
  notEligible: 'El teu compte de ChatGPT no permet fer servir el pla des de Neska.',
  signIn:
    'Neska ha perdut la connexió amb el teu ChatGPT. Cal tornar a entrar des del Mac (és un minut).',
  notConnected: 'Neska encara no està connectada al teu ChatGPT. Cal entrar-hi des del Mac.',
  notOwner: 'Aquest mode fa servir el pla de ChatGPT d’una altra persona i no està disponible per a tu.',
  unsupported: 'El pla de ChatGPT no accepta una part d’aquesta petició. Prova-ho sense adjunts o amb una altra pregunta.',
  generic: 'El pla de ChatGPT ha donat un error. Torna-ho a provar d’aquí a una estona.',
  tooBig:
    'Aquesta conversa ja és massa gran per enviar-la al pla de ChatGPT: buidaria el límit de 5 hores en poques preguntes. Obre una conversa nova i, si cal, torna-hi a adjuntar els fitxers.',
};

// Above this many input tokens a single call is refused (Arnau, 2026-12-16): one 229-page PDF
// sent whole cost ~694k tokens per step and two questions emptied the plan's 5-hour window.
// Neska now keeps long files in the sandbox, so this only stops what slips past that.
export const DEFAULT_MAX_INPUT_TOKENS = 250_000;

// Measured on prova: a native PDF costs ~2,800 tokens per page and ~5.4 KB per page.
const PDF_TOKENS_PER_BYTE = 0.52;
const IMAGE_TOKENS = 1_500;

/** Rough input tokens of a Responses request, without a tokenizer. Pure. */
export function estimateInputTokens(payload) {
  let chars = 0;
  let tokens = 0;
  const visit = (value, key) => {
    if (typeof value === 'string') {
      if (key === 'file_data' || key === 'image_url') {
        const comma = value.indexOf(',');
        const base64 = value.startsWith('data:') && comma > 0 ? value.slice(comma + 1) : value;
        const bytes = Math.floor((base64.length * 3) / 4);
        tokens += key === 'image_url' ? IMAGE_TOKENS : Math.ceil(bytes * PDF_TOKENS_PER_BYTE);
        return;
      }
      if (key === 'encrypted_content') return;
      chars += value.length;
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item, key);
      return;
    }
    if (value && typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) visit(v, k);
    }
  };
  visit(payload?.input, 'input');
  visit(payload?.instructions, 'instructions');
  visit(payload?.tools, 'tools');
  return tokens + Math.ceil(chars / 4);
}

/** One log line per finished call: what it cost, never what it said. */
export function usageLine(response, estimate) {
  const u = response?.usage ?? {};
  const cached = u.input_tokens_details?.cached_tokens ?? 0;
  const reasoning = u.output_tokens_details?.reasoning_tokens ?? 0;
  return `usage model=${response?.model ?? '-'} in=${u.input_tokens ?? '?'} cached=${cached} out=${u.output_tokens ?? '?'} reasoning=${reasoning} estimate=${estimate}`;
}

// Which Catalan sentence, which status for LibreChat, and whether its client may retry.
export function classifyError(status, code) {
  switch (code) {
    case 'subscription_sharing_usage_limit_exceeded':
      return { key: 'limit', status: 429, retry: false };
    case 'subscription_sharing_usage_unavailable':
    case 'subscription_sharing_user_unavailable':
      return { key: 'unavailable', status: 503, retry: true };
    case 'subscription_sharing_user_not_eligible':
      return { key: 'notEligible', status: 403, retry: false };
    case 'subscription_sharing_invalid_user':
      return { key: 'signIn', status: 401, retry: false };
    case 'subscription_sharing_unsupported_capability':
      return { key: 'unsupported', status: 400, retry: false };
    case 'chatpass_v2_scope_not_authorized':
    case 'chatpass_v2_invalid_authorization_context':
      return { key: 'notEligible', status: 403, retry: false };
    default:
      break;
  }
  if (status === 401) return { key: 'signIn', status: 401, retry: false };
  if (status === 403) return { key: 'notEligible', status: 403, retry: false };
  if (status === 429) return { key: 'limit', status: 429, retry: false };
  if (status === 503) return { key: 'unavailable', status: 503, retry: true };
  return { key: 'generic', status: status >= 400 && status < 600 ? status : 502, retry: false };
}

// Refresh errors after which the saved tokens cannot work again: the person must sign in again.
const TERMINAL_REFRESH_ERRORS = new Set([
  'invalid_grant',
  'invalid_refresh_token',
  'token_expired',
  'refresh_token_expired',
  'refresh_token_invalidated',
  'refresh_token_reused',
  'invalid_client',
]);

/** Rewrites a Responses request into the shape plan usage accepts. Pure. */
export function sanitizeRequest(body) {
  const out = { ...body };
  for (const field of FORBIDDEN_FIELDS) delete out[field];
  out.store = false;
  out.stream = true;
  if (out.stream_options) delete out.stream_options;

  // Explicit system messages are rejected: they become developer messages.
  if (Array.isArray(out.input)) {
    out.input = out.input
      .filter((item) => item && !(item.type === 'item_reference'))
      .map((item) =>
        item && item.role === 'system' && (item.type === 'message' || item.type == null)
          ? { ...item, role: 'developer' }
          : item,
      );
  } else if (typeof out.input === 'string') {
    out.input = [{ type: 'message', role: 'user', content: out.input }];
  }

  if (Array.isArray(out.tools)) {
    out.tools = out.tools.filter((tool) => tool && ALLOWED_TOOL_TYPES.has(tool.type));
    if (out.tools.length === 0) {
      delete out.tools;
      delete out.tool_choice;
      delete out.parallel_tool_calls;
    }
  }

  // Without store, multi-turn reasoning needs the encrypted reasoning back.
  if (out.reasoning) {
    const include = new Set(Array.isArray(out.include) ? out.include : []);
    include.add('reasoning.encrypted_content');
    out.include = [...include];
  }
  return out;
}

/** Splits an SSE byte stream into { event, data } records. */
export function createSSEParser(onEvent) {
  let buffer = '';
  return (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.search(/\r?\n\r?\n/)) !== -1) {
      const raw = buffer.slice(0, index);
      buffer = buffer.slice(index).replace(/^\r?\n\r?\n/, '');
      let event = 'message';
      const data = [];
      for (const line of raw.split(/\r?\n/)) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
      }
      if (data.length) onEvent({ event, data: data.join('\n') });
    }
  };
}

function translateStreamError(payload) {
  // response.failed carries response.error; an `error` event carries the error at top level.
  const target = payload?.response?.error ?? payload?.error ?? payload;
  if (!target || typeof target !== 'object') return payload;
  const { key } = classifyError(0, target.code);
  target.message = MESSAGES[key];
  return payload;
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  return x.length === y.length && timingSafeEqual(x, y);
}

function normalizeEmail(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function decodeJwtPayload(token) {
  try {
    return JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8'));
  } catch {
    return {};
  }
}

/** Keeps the credentials file and this host's id; refreshes one at a time. */
export class CredentialStore {
  constructor({ dir, fetchImpl = fetch, now = () => Date.now(), log = () => {} }) {
    this.dir = dir;
    this.file = path.join(dir, 'credentials.json');
    this.hostFile = path.join(dir, 'host-id');
    this.fetch = fetchImpl;
    this.now = now;
    this.log = log;
    this.refreshing = null;
    this.signedOut = false;
  }

  async hostId() {
    try {
      const id = (await fs.readFile(this.hostFile, 'utf8')).trim();
      if (id) return id;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const id = `urn:uuid:${randomUUID()}`;
    await this.#writeAtomic(this.hostFile, `${id}\n`);
    return id;
  }

  async read() {
    try {
      return JSON.parse(await fs.readFile(this.file, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  async #writeAtomic(file, text) {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    await fs.writeFile(tmp, text, { mode: 0o600 });
    await fs.rename(tmp, file);
  }

  async save(record) {
    await this.#writeAtomic(this.file, `${JSON.stringify(record, null, 2)}\n`);
  }

  /** Imports a credentials file made on the Mac. The VM keeps its own host id. */
  async import(text) {
    let record;
    try {
      record = JSON.parse(text);
    } catch {
      throw new Error('El fitxer no és JSON.');
    }
    for (const field of ['client_id', 'access_token', 'refresh_token', 'subject']) {
      if (typeof record[field] !== 'string' || !record[field]) {
        throw new Error(`Falta el camp ${field}.`);
      }
    }
    if (record.client_id === 'dynamic_agent_client') {
      throw new Error('El client_id és el de registre, no el que retorna OpenAI.');
    }
    const scopes = Array.isArray(record.scopes) ? record.scopes : [];
    if (!scopes.includes(PLAN_SCOPE)) {
      throw new Error('Aquest inici de sessió no té permís per fer servir el pla de ChatGPT.');
    }
    const hostId = await this.hostId();
    const saved = { ...record, ext_agent_host_id: hostId, imported_at: new Date(this.now()).toISOString() };
    if (!saved.saved_at) saved.saved_at = new Date(this.now()).toISOString();
    await this.save(saved);
    this.signedOut = false;
    return saved;
  }

  expiresAt(record) {
    const savedAt = Date.parse(record.saved_at ?? '') || 0;
    const fromResponse = savedAt + (Number(record.expires_in) || 0) * 1000;
    const exp = Number(decodeJwtPayload(record.access_token).exp) * 1000;
    return Number.isFinite(exp) && exp > 0 ? exp : fromResponse;
  }

  /** A usable access token, refreshing first when it is close to expiry. */
  async accessToken({ force = false } = {}) {
    const record = await this.read();
    if (!record) {
      const error = new Error('not connected');
      error.key = this.signedOut ? 'signIn' : 'notConnected';
      throw error;
    }
    if (record.needs_sign_in) {
      const error = new Error('needs sign-in');
      error.key = 'signIn';
      throw error;
    }
    if (!force && this.expiresAt(record) - this.now() > 5 * 60 * 1000) {
      return record.access_token;
    }
    const refreshed = await this.refresh();
    return refreshed.access_token;
  }

  refresh() {
    // Rotating refresh tokens: two refreshes in flight would burn the token.
    if (!this.refreshing) {
      this.refreshing = this.#refresh().finally(() => {
        this.refreshing = null;
      });
    }
    return this.refreshing;
  }

  async #refresh() {
    const record = await this.read();
    if (!record) {
      const error = new Error('not connected');
      error.key = 'notConnected';
      throw error;
    }
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: record.client_id,
      refresh_token: record.refresh_token,
      resource: RESOURCE,
    });
    let response;
    try {
      response = await this.fetch(TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body,
      });
    } catch (cause) {
      // Network trouble never wipes the tokens.
      const error = new Error('refresh network error', { cause });
      error.key = 'unavailable';
      throw error;
    }
    const json = await response.json().catch(() => ({}));
    if (!response.ok) {
      const code = json?.error?.code ?? json?.error ?? json?.code;
      if (TERMINAL_REFRESH_ERRORS.has(code)) {
        await this.save({ ...record, needs_sign_in: true, needs_sign_in_reason: code });
        this.log(`refresh rejected (${code}): sign in again`);
        const error = new Error('needs sign-in');
        error.key = 'signIn';
        throw error;
      }
      this.log(`refresh failed with HTTP ${response.status}`);
      const error = new Error('refresh failed');
      error.key = 'unavailable';
      throw error;
    }
    const scopes = typeof json.scope === 'string' ? json.scope.split(/\s+/).filter(Boolean) : record.scopes;
    const next = {
      ...record,
      access_token: json.access_token,
      refresh_token: json.refresh_token ?? record.refresh_token,
      id_token: json.id_token ?? record.id_token,
      token_type: json.token_type ?? record.token_type,
      expires_in: json.expires_in ?? record.expires_in,
      earliest_refresh_at: json.earliest_refresh_at ?? null,
      scopes,
      saved_at: new Date(this.now()).toISOString(),
    };
    delete next.needs_sign_in;
    delete next.needs_sign_in_reason;
    // Save the access token, expiry, scopes and the new refresh token together.
    await this.save(next);
    this.log('tokens refreshed');
    return next;
  }

  /** Keeps the 30-day refresh token alive when nobody chats for a while. */
  async keepAlive({ maxAgeMs = 3 * 24 * 3600 * 1000 } = {}) {
    const record = await this.read();
    if (!record || record.needs_sign_in) return false;
    const savedAt = Date.parse(record.saved_at ?? '') || 0;
    const earliest = record.earliest_refresh_at ? Date.parse(record.earliest_refresh_at) || 0 : 0;
    if (this.now() - savedAt < maxAgeMs || this.now() < earliest) return false;
    await this.refresh();
    return true;
  }

  async status() {
    const record = await this.read();
    if (!record) return { connectat: false };
    return {
      connectat: !record.needs_sign_in,
      cal_tornar_a_entrar: Boolean(record.needs_sign_in),
      correu: record.email ?? null,
      pla_activat: Array.isArray(record.scopes) && record.scopes.includes(PLAN_SCOPE),
      accés_caduca: new Date(this.expiresAt(record)).toISOString(),
      renovat: record.saved_at ?? null,
      host: record.ext_agent_host_id ?? null,
    };
  }

  async signOut() {
    const record = await this.read();
    if (!record) return { revocat: false, motiu: 'no hi havia sessió' };
    let revoked = false;
    try {
      const discovery = await (await this.fetch(`${AUTH_ISSUER}/.well-known/openid-configuration`)).json();
      const response = await this.fetch(discovery.revocation_endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          token: record.refresh_token,
          token_type_hint: 'refresh_token',
          client_id: record.client_id,
        }),
      });
      revoked = response.ok;
    } catch {
      revoked = false;
    }
    await fs.rm(this.file, { force: true });
    this.signedOut = true;
    return { revocat: revoked };
  }
}

function sendJSON(res, status, body, headers = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text), ...headers });
  res.end(text);
}

function sendError(res, key, status, retry, extra = {}) {
  sendJSON(
    res,
    status,
    { error: { message: MESSAGES[key], type: 'neska_chatgpt', code: extra.code ?? key, param: extra.param ?? null } },
    // The OpenAI SDK honours this header: no retries on a used-up plan.
    { 'x-should-retry': retry ? 'true' : 'false' },
  );
}

async function readBody(req, limit = 50 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error('too large'), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Builds the HTTP handler. `config` comes from the environment in main(). */
export function createHandler({
  store,
  pontKey,
  ownerEmail,
  upstream = RESOURCE,
  fetchImpl = fetch,
  log = () => {},
  maxInputTokens = DEFAULT_MAX_INPUT_TOKENS,
}) {
  const owner = normalizeEmail(ownerEmail);

  async function callUpstream(pathname, init) {
    let token = await store.accessToken();
    let response = await fetchImpl(`${upstream}${pathname}`, {
      ...init,
      headers: { ...init.headers, Authorization: `Bearer ${token}` },
    });
    if (response.status === 401) {
      // One refresh and one retry; after that the person must sign in again.
      await response.body?.cancel?.().catch(() => {});
      token = await store.accessToken({ force: true });
      response = await fetchImpl(`${upstream}${pathname}`, {
        ...init,
        headers: { ...init.headers, Authorization: `Bearer ${token}` },
      });
    }
    return response;
  }

  // LibreChat shows a stream failure's message in the chat as it is, while an HTTP error
  // becomes its own generic English sentence. So a streaming caller always gets a stream:
  // a used-up plan reads the same whether it fails before or during the answer.
  function streamFailure(res, key, code) {
    const id = `resp_neska_${randomUUID()}`;
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    const error = { code: code ?? key, message: MESSAGES[key] };
    res.write(`event: response.created\ndata: ${JSON.stringify({ type: 'response.created', sequence_number: 0, response: { id, object: 'response', status: 'in_progress', output: [] } })}\n\n`);
    res.end(`event: response.failed\ndata: ${JSON.stringify({ type: 'response.failed', sequence_number: 1, response: { id, object: 'response', status: 'failed', output: [], error } })}\n\n`);
  }

  async function upstreamErrorVerdict(response) {
    const text = await response.text().catch(() => '');
    let json = {};
    try {
      json = JSON.parse(text);
    } catch {
      json = {};
    }
    const code = json?.error?.code;
    log(`upstream HTTP ${response.status} ${code ?? ''} request ${response.headers.get('x-request-id') ?? '-'}`);
    return { ...classifyError(response.status, code), code: code ?? undefined, param: json?.error?.param };
  }

  async function forwardError(res, response) {
    const verdict = await upstreamErrorVerdict(response);
    sendError(res, verdict.key, verdict.status, verdict.retry, { code: verdict.code ?? verdict.key, param: verdict.param });
  }

  async function responses(req, res) {
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch (error) {
      return sendError(res, 'generic', error.status ?? 400, false);
    }
    const wantsStream = body.stream === true;
    const payload = sanitizeRequest(body);
    const estimate = estimateInputTokens(payload);
    if (maxInputTokens > 0 && estimate > maxInputTokens) {
      log(`refused: about ${estimate} input tokens (limit ${maxInputTokens})`);
      if (!wantsStream) return sendError(res, 'tooBig', 413, false, { code: 'neska_input_too_large' });
      return streamFailure(res, 'tooBig', 'neska_input_too_large');
    }
    let response;
    try {
      response = await callUpstream('/responses', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify(payload),
      });
    } catch (error) {
      if (!wantsStream) throw error;
      log(`error: ${error.key ?? 'generic'}`);
      return streamFailure(res, error.key ?? 'generic');
    }
    if (!response.ok) {
      if (!wantsStream) return forwardError(res, response);
      const verdict = await upstreamErrorVerdict(response);
      return streamFailure(res, verdict.key, verdict.code);
    }

    const decoder = new TextDecoder();
    if (wantsStream) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      const parse = createSSEParser(({ event, data }) => {
        let out = data;
        if (event === 'response.completed' || event === 'response.incomplete') {
          try {
            log(usageLine(JSON.parse(data).response, estimate));
          } catch {
            /* usage is best effort */
          }
        }
        if (event === 'response.failed' || event === 'error' || data.includes('"response.failed"')) {
          try {
            const json = JSON.parse(data);
            if (json.type === 'response.failed' || json.type === 'error' || event === 'error') {
              out = JSON.stringify(translateStreamError(json));
              log(`stream ended with ${json.response?.error?.code ?? json.error?.code ?? json.code ?? 'error'}`);
            }
          } catch {
            /* pass through */
          }
        }
        res.write(`event: ${event}\ndata: ${out}\n\n`);
      });
      try {
        for await (const chunk of response.body) parse(decoder.decode(chunk, { stream: true }));
      } catch {
        log('upstream stream interrupted');
      }
      return res.end();
    }

    // A caller that did not ask for a stream (titles, one-off calls) gets the final response.
    let finalResponse = null;
    let failure = null;
    const parse = createSSEParser(({ data }) => {
      try {
        const json = JSON.parse(data);
        if (json.type === 'response.completed' || json.type === 'response.incomplete') {
          finalResponse = json.response;
          log(usageLine(json.response, estimate));
        }
        if (json.type === 'response.failed') failure = json.response?.error ?? {};
        if (json.type === 'error') failure = json.error ?? json;
      } catch {
        /* ignore keep-alives */
      }
    });
    for await (const chunk of response.body) parse(decoder.decode(chunk, { stream: true }));
    if (failure || !finalResponse) {
      const verdict = classifyError(0, failure?.code);
      return sendError(res, verdict.key, verdict.status, verdict.retry, { code: failure?.code ?? verdict.key });
    }
    return sendJSON(res, 200, finalResponse);
  }

  async function models(res) {
    const response = await callUpstream('/models', { method: 'GET', headers: { Accept: 'application/json' } });
    if (!response.ok) return forwardError(res, response);
    const json = await response.json();
    const list = Array.isArray(json.models) ? json.models : Array.isArray(json.data) ? json.data : [];
    const data = list
      .filter((m) => m.visibility == null || m.visibility === 'list')
      .map((m) => ({ id: m.slug ?? m.id, object: 'model', owned_by: 'chatgpt', display_name: m.display_name ?? m.slug ?? m.id }));
    return sendJSON(res, 200, { object: 'list', data });
  }

  return async function handler(req, res) {
    const url = new URL(req.url, 'http://pont');
    try {
      if (req.method === 'GET' && url.pathname === '/salut') {
        return sendJSON(res, 200, { ok: true });
      }
      const bearer = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
      if (!pontKey || !safeEqual(bearer, pontKey)) {
        return sendJSON(res, 401, { error: { message: 'unauthorized', code: 'unauthorized' } });
      }
      // The plan belongs to one person. LibreChat fills this header on the server.
      if (!owner || normalizeEmail(req.headers['x-neska-user-email']) !== owner) {
        log('refused a request for another account');
        return sendError(res, 'notOwner', 403, false);
      }
      if (req.method === 'POST' && (url.pathname === '/v1/responses' || url.pathname === '/responses')) {
        return await responses(req, res);
      }
      if (req.method === 'GET' && (url.pathname === '/v1/models' || url.pathname === '/models')) {
        return await models(res);
      }
      if (req.method === 'GET' && url.pathname === '/estat') {
        return sendJSON(res, 200, await store.status());
      }
      // Chat Completions and everything else are not available on plan usage.
      return sendError(res, 'unsupported', 404, false, { code: 'route_not_supported' });
    } catch (error) {
      if (res.headersSent) return res.end();
      const key = error.key ?? 'generic';
      const verdict = { signIn: 401, notConnected: 401, unavailable: 503 }[key] ?? 502;
      log(`error: ${key}`);
      return sendError(res, key, verdict, key === 'unavailable');
    }
  };
}

function logLine(message) {
  // Never tokens: only short status lines.
  process.stdout.write(`${new Date().toISOString()} pont ${message}\n`);
}

async function main() {
  const command = process.argv[2] ?? 'serve';
  const dir = process.env.NESKA_CHATGPT_DIR ?? '/data';
  const store = new CredentialStore({ dir, log: logLine });

  if (command === 'importa') {
    const saved = await store.import(await readBody(process.stdin));
    process.stdout.write(`Connectat: ${saved.email ?? saved.subject}. Aquest servidor és ${saved.ext_agent_host_id}.\n`);
    return;
  }
  if (command === 'estat') {
    process.stdout.write(`${JSON.stringify(await store.status(), null, 2)}\n`);
    return;
  }
  if (command === 'models') {
    const token = await store.accessToken();
    const response = await fetch(`${RESOURCE}/models`, { headers: { Authorization: `Bearer ${token}` } });
    const json = await response.json();
    for (const m of json.models ?? json.data ?? []) {
      if (m.visibility == null || m.visibility === 'list') process.stdout.write(`${m.slug ?? m.id}\t${m.display_name ?? ''}\n`);
    }
    return;
  }
  if (command === 'surt') {
    const result = await store.signOut();
    process.stdout.write(result.revocat ? 'Sessió tancada i revocada a OpenAI.\n' : 'Sessió esborrada aquí; OpenAI no ha confirmat la revocació.\n');
    return;
  }

  const port = Number(process.env.PORT ?? 8787);
  await store.hostId();
  const handler = createHandler({
    store,
    pontKey: process.env.NESKA_CHATGPT_PONT_KEY,
    ownerEmail: process.env.NESKA_CHATGPT_OWNER_EMAIL,
    // Local tests only: a fake api.openai.com. Never set on a server.
    upstream: process.env.NESKA_CHATGPT_TEST_UPSTREAM || RESOURCE,
    log: logLine,
    // 0 turns the per-call ceiling off.
    maxInputTokens: Number.parseInt(process.env.NESKA_CHATGPT_MAX_INPUT_TOKENS ?? '', 10) >= 0
      ? Number.parseInt(process.env.NESKA_CHATGPT_MAX_INPUT_TOKENS, 10)
      : DEFAULT_MAX_INPUT_TOKENS,
  });
  createServer(handler).listen(port, '0.0.0.0', () => logLine(`listening on ${port}`));
  const keepAlive = () => store.keepAlive().catch((error) => logLine(`keep-alive: ${error.key ?? 'error'}`));
  setInterval(keepAlive, 6 * 3600 * 1000).unref();
  keepAlive();
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  });
}
