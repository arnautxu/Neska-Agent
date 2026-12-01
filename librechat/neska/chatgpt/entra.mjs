#!/usr/bin/env node
// Sign in with ChatGPT for Neska, run on the plan owner's own Mac (Node 20+, built-ins only).
//
// OpenAI's flow for open-source apps on your own VM: the OAuth sign-in happens on the computer
// with the browser (the 127.0.0.1 callback cannot reach the server), then the protected
// credentials file goes to the server over SSH, and from then on the server refreshes the
// tokens itself (developers.openai.com/siwc/token-sharing-open-source/self-hosted-vms).
//
//   node entra.mjs                       sign in and save ~/.config/neska-chatgpt/credentials.json
//   node entra.mjs --envia neska-hetzner sign in, then send it to that SSH host and remove the
//                                        tokens from this Mac (the server owns refreshes now)
//
// Nothing here prints a token.

import { createServer } from 'node:http';
import { createHash, createPublicKey, randomBytes, randomUUID, verify } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

const ISSUER = 'https://auth.openai.com';
const AUTHORIZE_URL = `${ISSUER}/api/accounts/authorize`;
const TOKEN_URL = `${ISSUER}/api/accounts/oauth/token`;
const RESOURCE = 'https://api.openai.com/v1';
const SCOPES = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const PLAN_SCOPE = 'chatgpt.tokens.use.direct';
const APP_NAME = 'Neska Agent';
const CALLBACK_PATH = '/auth/callback';
const DIR = process.env.NESKA_CHATGPT_LOCAL_DIR ?? path.join(os.homedir(), '.config', 'neska-chatgpt');
const CREDENTIALS = path.join(DIR, 'credentials.json');
const HOST_FILE = path.join(DIR, 'host-id');
// Where the bridge runs on the server (compose project neska-<client>, service chatgpt).
const REMOTE_CONTAINER = process.env.NESKA_CHATGPT_CONTAINER ?? 'neska-prova-chatgpt-1';

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const say = (line) => process.stdout.write(`${line}\n`);

async function writeAtomic(file, text) {
  await fs.mkdir(DIR, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, text, { mode: 0o600 });
  await fs.rename(tmp, file);
}

async function readJSON(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function hostId() {
  try {
    const id = (await fs.readFile(HOST_FILE, 'utf8')).trim();
    if (id) return id;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const id = `urn:uuid:${randomUUID()}`;
  await writeAtomic(HOST_FILE, `${id}\n`);
  return id;
}

function listen(port) {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

function openBrowser(url) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open';
  spawn(cmd, [url], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
}

function page(title, text) {
  return `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font:16px system-ui;margin:15vh auto;max-width:28rem;color:#161616"><h1 style="font-size:22px">${title}</h1><p>${text}</p></body>`;
}

async function verifyIdToken(idToken, { clientId, nonce }) {
  const [h, p, s] = String(idToken).split('.');
  const header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8'));
  const claims = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
  const discovery = await (await fetch(`${ISSUER}/.well-known/openid-configuration`)).json();
  const { keys } = await (await fetch(discovery.jwks_uri)).json();
  const jwk = keys.find((k) => k.kid === header.kid) ?? (keys.length === 1 ? keys[0] : null);
  if (!jwk) throw new Error('No trobo la clau d’OpenAI per comprovar la signatura.');
  const algorithms = { RS256: 'sha256', RS384: 'sha384', RS512: 'sha512', ES256: 'sha256', ES384: 'sha384' };
  const hash = algorithms[header.alg];
  if (!hash) throw new Error(`Signatura ${header.alg} no admesa.`);
  const key = createPublicKey({ key: jwk, format: 'jwk' });
  const ok = verify(hash, Buffer.from(`${h}.${p}`), header.alg.startsWith('ES') ? { key, dsaEncoding: 'ieee-p1363' } : key, Buffer.from(s, 'base64url'));
  if (!ok) throw new Error('La signatura de l’inici de sessió no és vàlida.');
  if (claims.iss !== ISSUER && claims.iss !== `${ISSUER}/`) throw new Error('L’emissor no és OpenAI.');
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(clientId)) throw new Error('El token no és per a aquesta app.');
  if (Number(claims.exp) * 1000 < Date.now() - 60_000) throw new Error('El token ja ha caducat.');
  if (claims.nonce !== nonce) throw new Error('El nonce no coincideix.');
  return claims;
}

async function signIn() {
  const previous = await readJSON(CREDENTIALS);
  const host = await hostId();
  const state = b64url(randomBytes(24));
  const nonce = b64url(randomBytes(24));
  const verifier = b64url(randomBytes(48));
  const challenge = b64url(createHash('sha256').update(verifier).digest());

  // 1455 first; a returning sign-in may use another free port (only the port may change).
  let server;
  try {
    server = await listen(1455);
  } catch (error) {
    if (!previous?.client_id) throw new Error('El port 1455 està ocupat. Tanca l’app que l’usa i torna-ho a provar.');
    server = await listen(0);
  }
  const redirectUri = `http://127.0.0.1:${server.address().port}${CALLBACK_PATH}`;
  const registering = !previous?.client_id;
  const clientId = previous?.client_id ?? 'dynamic_agent_client';

  const params = new URLSearchParams({
    client_id: clientId,
    ext_agent_host_id: host,
    response_type: 'code',
    redirect_uri: redirectUri,
    scope: SCOPES,
    resource: RESOURCE,
    state,
    nonce,
    code_challenge_method: 'S256',
    code_challenge: challenge,
  });
  if (registering) params.set('agent_name_hint', APP_NAME);
  if (!registering && previous.id_token) params.set('id_token_hint', previous.id_token);
  if (!registering && previous.email) params.set('login_hint', previous.email);

  const result = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Han passat 10 minuts sense resposta. Torna-ho a provar.')), 10 * 60 * 1000);
    server.on('request', (req, res) => {
      const url = new URL(req.url, redirectUri);
      if (url.pathname !== CALLBACK_PATH) {
        res.writeHead(404).end();
        return;
      }
      const q = url.searchParams;
      const done = (title, text, error, value) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(page(title, text));
        clearTimeout(timer);
        server.close();
        error ? reject(error) : resolve(value);
      };
      if (q.get('state') !== state) return done('No ha funcionat', 'La resposta no coincideix amb aquest intent. Torna-ho a provar.', new Error('state no coincideix'));
      if (q.get('error')) return done('No s’ha connectat', 'No has donat permís a Neska. Pots tancar aquesta pestanya.', new Error(q.get('error') === 'access_denied' ? 'Has dit que no a OpenAI.' : `OpenAI ha respost: ${q.get('error')}`));
      const issued = q.get('client_id');
      if (registering && !issued) return done('No ha funcionat', 'OpenAI no ha retornat l’identificador de l’app.', new Error('Registre incomplet: falta client_id.'));
      if (!registering && issued && issued !== clientId) return done('No ha funcionat', 'La resposta és d’una altra app.', new Error('client_id diferent del desat.'));
      done('Fet', 'Neska ja té accés al teu ChatGPT. Pots tancar aquesta pestanya i tornar al Terminal.', null, { code: q.get('code'), clientId: issued ?? clientId });
    });
  });

  const authorizeUrl = `${AUTHORIZE_URL}?${params}`;
  say('S’obre el navegador per entrar a ChatGPT ("Continue with ChatGPT").');
  say(`Si no s’obre, enganxa aquesta adreça al navegador:\n${authorizeUrl}\n`);
  openBrowser(authorizeUrl);
  const { code, clientId: issuedClientId } = await result;

  const response = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: issuedClientId,
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
      resource: RESOURCE,
    }),
  });
  const tokens = await response.json().catch(() => ({}));
  if (!response.ok) {
    const code = tokens?.error?.code ?? tokens?.error;
    throw new Error(code === 'invalid_grant' ? 'El codi ja no val. Torna a executar l’script.' : `OpenAI no ha donat els tokens (HTTP ${response.status}).`);
  }
  const claims = await verifyIdToken(tokens.id_token, { clientId: issuedClientId, nonce });
  if (previous?.subject && previous.subject !== claims.sub) {
    throw new Error('Has entrat amb un altre compte de ChatGPT. Torna-ho a provar amb el mateix.');
  }
  const scopes = String(tokens.scope ?? '').split(/\s+/).filter(Boolean);
  if (!scopes.includes(PLAN_SCOPE)) {
    throw new Error('Has entrat, però sense permís per fer servir el pla. Torna-ho a provar i accepta "Use your ChatGPT plan".');
  }
  const record = {
    email: claims.email ?? null,
    issuer: ISSUER,
    subject: claims.sub,
    client_id: issuedClientId,
    ext_agent_host_id: host,
    id_token: tokens.id_token,
    access_token: tokens.access_token,
    refresh_token: tokens.refresh_token,
    token_type: tokens.token_type ?? 'Bearer',
    expires_in: tokens.expires_in,
    earliest_refresh_at: tokens.earliest_refresh_at ?? null,
    scopes,
    saved_at: new Date().toISOString(),
  };
  if (!record.refresh_token) throw new Error('OpenAI no ha donat el token per renovar (offline_access).');
  await writeAtomic(CREDENTIALS, `${JSON.stringify(record, null, 2)}\n`);
  say(`Connectat com a ${record.email ?? record.subject}.`);
  return record;
}

function sendToServer(sshHost) {
  return new Promise((resolve, reject) => {
    const child = spawn('ssh', [sshHost, `docker exec -i ${REMOTE_CONTAINER} node /app/neska/chatgpt/pont.mjs importa`], {
      stdio: ['pipe', 'inherit', 'inherit'],
    });
    fs.readFile(CREDENTIALS).then((buf) => child.stdin.end(buf), reject);
    child.on('error', reject);
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`El servidor no l’ha acceptat (sortida ${code}).`))));
  });
}

async function main() {
  const args = process.argv.slice(2);
  const sendIndex = args.indexOf('--envia');
  const sshHost = sendIndex >= 0 ? args[sendIndex + 1] : null;
  const record = await signIn();
  if (!sshHost) {
    say(`Desat a ${CREDENTIALS} (només tu el pots llegir).`);
    return;
  }
  say(`Ho envio a ${sshHost} per SSH…`);
  await sendToServer(sshHost);
  // Only one host may refresh a rotating token: keep the account, drop the tokens here.
  const { access_token, refresh_token, ...keep } = record;
  await writeAtomic(CREDENTIALS, `${JSON.stringify({ ...keep, transferred_to: sshHost, transferred_at: new Date().toISOString() }, null, 2)}\n`);
  say('Fet. A partir d’ara el servidor renova la connexió sol. Prova Neska a prova.neska.cat.');
}

main().catch((error) => {
  process.stderr.write(`\n${error.message}\n`);
  process.exit(1);
});
