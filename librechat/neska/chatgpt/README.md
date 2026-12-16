# Neska on one person's ChatGPT plan

Status (2026-11-27): built and tested locally against a fake OpenAI; not deployed.
Only for **prova**, used by Arnau. A client's Neska (Restanova) stays on the company key:
OpenAI binds plan usage to the one person who signed in, so a shared deployment cannot use it.

Based on OpenAI's "Sign in with ChatGPT" plan usage for open-source apps on your own VM:
<https://developers.openai.com/siwc/token-sharing-open-source/self-hosted-vms>.

## How it works

```
Mac mini ──(OAuth in the browser, 127.0.0.1 callback)──> auth.openai.com
   │  entra.mjs --envia neska-hetzner (SSH, file 0600)
   ▼
server: chatgpt service (pont.mjs) ── keeps + refreshes tokens ──> api.openai.com/v1/responses
   ▲  shared key + X-Neska-User-Email (filled by LibreChat on the server)
   │
LibreChat app: the owner's Ràpid / Intel·ligent → custom endpoint "ChatGPT"; everyone else → Claude
```

- `packages/api/src/agents/neskaChatGPT.ts` (called from `agents/load.ts`): when the signed-in
  account is `NESKA_CHATGPT_OWNER_EMAIL`, the ephemeral agent for the `rapid` / `intelligent`
  specs uses endpoint `ChatGPT` with `NESKA_CHATGPT_MODEL_RAPID` (reasoning low) /
  `NESKA_CHATGPT_MODEL_INTELLIGENT` (reasoning high). Claude-only parameters are dropped; the
  spec instructions stay. Anyone else is untouched.
- `pont.mjs` (the `chatgpt` compose service, profile `chatgpt`, same image as the app):
  - accepts only the shared key `NESKA_CHATGPT_PONT_KEY` and only the owner's email header;
  - holds `/data/credentials.json` (0600) and its own `/data/host-id` (`urn:uuid:…`, created
    once; an import never overwrites it with the Mac's id);
  - refreshes before expiry (access 1 h, rotating refresh 30 days), one refresh at a time,
    and every 6 h checks whether the token set is older than 3 days so it never lapses;
  - rewrites each request to what plan usage accepts: `store:false`, `stream:true`, system →
    developer messages, removes `temperature`, `max_output_tokens`, `top_p`, `truncation`,
    `user`, `metadata` and the rest of the rejected fields, drops hosted tools (Neska's own
    function tools stay), asks for encrypted reasoning back;
  - turns plan errors (`subscription_sharing_usage_limit_exceeded`, `_usage_unavailable`,
    `_user_not_eligible`, `_invalid_user`, …) into one Catalan sentence. For streaming callers
    every failure arrives as a `response.failed` event, so the chat shows the sentence; never
    a fallback to the company key.
- `entra.mjs` (run on the Mac): PKCE + state + nonce, `client_id=dynamic_agent_client` with
  `agent_name_hint=Neska Agent` the first time, then the issued `oaiapp_…` id with
  `id_token_hint`/`login_hint`; checks the ID token signature against OpenAI's JWKS, issuer,
  audience, expiry and nonce, and that `chatgpt.tokens.use.direct` was granted. With
  `--envia <ssh-host>` it pipes the file into `pont.mjs importa` on the server and removes the
  tokens from the Mac (only one host may refresh a rotating token).
- `packages/api/src/endpoints/config/models.ts`: `${VAR}` names in a custom endpoint's
  `models.default` resolve from the environment.
- Memory, activity labels, reasoning labels and titles stay on Claude Haiku (company key).

## Turning it on for prova

1. In `/etc/neska/prova/neska.env` add (see `neska.env.example`):
   `ENDPOINTS=anthropic,custom`, `COMPOSE_PROFILES=chatgpt`, `NESKA_CHATGPT_PONT_KEY`
   (`openssl rand -hex 32`), `NESKA_CHATGPT_OWNER_EMAIL` (Arnau's Neska account).
2. Deploy the new image as usual; `docker compose … up -d` now also starts `chatgpt`.
   `install -d -o 1000 -g 1000 -m 700 /srv/neska/prova/chatgpt` first.
3. On the Mac: `node librechat/neska/chatgpt/entra.mjs --envia neska-hetzner`.
4. `docker exec neska-prova-chatgpt-1 node /app/neska/chatgpt/pont.mjs models`, pick two
   slugs, set `NESKA_CHATGPT_MODEL_RAPID` / `_INTELLIGENT`, restart `app`.
5. Accept: Arnau sends one message in each mode (answer arrives, `pont` log shows no error);
   another account still answers with Claude.

Check / sign out: `… pont.mjs estat` (never prints tokens), `… pont.mjs surt` (revokes the
refresh token at OpenAI and deletes the file). Turning it off: remove `NESKA_CHATGPT_OWNER_EMAIL`
and restart `app`; everyone is on Claude again.

## Known limits

- OpenAI calls this a preview; limits and errors may change.
- Plus has a 5-hour limit shared with ChatGPT itself and every other app on the plan.
- Images/files only reach the model if that model accepts them; no audio.
- Not verified against the real OpenAI yet: first live sign-in is the acceptance test.
- Tests: `node --test neska/chatgpt/pont.test.mjs`; `packages/api`:
  `npx jest src/agents/neskaChatGPT.spec.ts src/agents/load.spec.ts`.

## Consum i topall per crida (2026-12-16)

- Cada crida acabada deixa una línia `usage model=… in=… cached=… out=… reasoning=… estimate=…` al
  log del pont (`docker logs <chatgpt>`), sense cap contingut. Així es pot veure què gasta cada pas.
- Una crida estimada per sobre de 250.000 tokens d'entrada no s'envia: Neska diu en català que la
  conversa és massa gran i que n'obris una de nova. `NESKA_CHATGPT_MAX_INPUT_TOKENS` ho canvia (0 = sense topall).
- Els PDF llargs i els Excel grans ja no arriben sencers al model (vegeu `NESKA_FORK.md`).
