# Neska fork of LibreChat

Upstream: https://github.com/LibreChat-AI/LibreChat, commit `f4154b6` (v0.8.9-rc1, 2026-10-31),
MIT licence (`LICENSE`, kept unchanged). Imported as plain files (no upstream history).

## Neska changes (keep this list short; prefer config and themes over edits)

| File | Change |
|---|---|
| `packages/client/src/theme/themes/neska.ts` | New bundled theme `neska` (ink #161616, brown #6B3A1E accent, 2px corners, no shadows, Rubik). |
| `packages/client/src/theme/themes/index.ts`, `packages/data-provider/src/theme.ts`, `client/src/Providers/bootVersion.ts` | Register `neska` next to `clickhouse`. |
| `client/src/neska.css`, `client/src/style.css` | Self-hosted Young Serif (product name, headings) / Borna (reading text, `.neska-label` labels) / Geist Mono (code) faces, only under the `neska` theme. Logo: `public/assets/logo.svg` (app/favicon icon, off-white tile), `neska-dog.svg` (dog without tile: model icon, rail mark, landing mark, 3.5% backdrop via `body::after`) and `logo-lockup.svg` (dog + "Neska Agent", sign-in page). Brand hooks `.neska-rail-mark` (`UnifiedSidebar/ExpandedPanel.tsx`) and `.neska-landing-row/.neska-landing-mark` (`Chat/Landing.tsx`) are inert outside the `neska` theme. |
| `client/public/assets/fonts/neska/` | Font files (SIL OFL, see `OFL.md`). |
| `client/src/components/Conversations/{Conversations,ProjectsSection}.tsx` | `neska-label` class on sidebar section labels. |
| `client/src/locales/i18n.ts`, `client/src/store/language.ts`, `client/src/vite-env.d.ts` | Catalan is the default language (`VITE_DEFAULT_LANG` overrides); a saved choice still wins. |
| `client/index.html`, `client/vite.config.ts` | Title, description, `lang="ca"`, PWA name and colours. |
| `client/public/assets/logo.svg`, favicons, PWA icons | Neska pixel mascot. |
| `client/src/components/NeskaIcons/` | Neska's animated icons (lucide-animated + own), `NeskaIcon` maps lucide glyphs to them. |
| `client/src/components/UnifiedSidebar/ExpandedPanel.tsx` | Sidebar rail draws icons through `NeskaIcon`. |
| `neska/` | Per-client config, Docker Compose for Hetzner ARM, env template. |

## Pulling a new upstream version

1. Download the new upstream tree into a scratch folder.
2. Diff it against the previous upstream commit and apply that diff here (`git apply --3way`).
3. Re-check every file in the table above, rebuild, re-render the PNG screens and compare.

## Memory with Claude 5 (2026-11-10)

- `packages/api/src/agents/memory.ts`: the memory agent drops its default temperature (0.4)
  for Anthropic `adaptive` thinking and for every model where `omitsSamplingParameters` is
  true. Claude 5 rejects it either way: locally with adaptive thinking ("temperature is not
  supported when thinking is enabled") and with a 400 when thinking is off ("`temperature`
  is deprecated for this model"). Test in `__tests__/memory.test.ts`.

## Mode picker in the input box (2026-11-10)

Users never pick a raw Anthropic model. `librechat.yaml` defines two model specs with `enforce: true`:
"Ràpid" (Sonnet, default) and "Intel·ligent" (Opus), both signed "Neska". The picker moved from the
chat header into the composer bar (`ModelSelector variant="composer"`, menu opens upward). Because
the specs-only menu has no key-entry row, the Claude key is one company key on the server
(`ANTHROPIC_API_KEY` in `/etc/neska/<client>/neska.env`), not a per-user key.

## Minimal Neska for Restanova (2026-11-11)

Most of the trim is config (`neska/librechat.yaml` `interface:` flags, no
`artifacts` in the specs). Five small client edits hide what config cannot:

- `client/src/components/Chat/Messages/HoverButtons.tsx`: `NESKA_COPY_ONLY` hides edit, branch
  and regenerate under messages; copy and read-aloud stay.
- `client/src/hooks/Nav/useSideNavLinks.ts`: the Memories panel is not shown. Memory itself keeps
  working (it is gated by `MEMORIES.USE`, which stays on).
- `client/src/components/Nav/AccountSettings.tsx`: "Els meus fitxers" removed from the account menu.
- `client/src/hooks/Sharing/useExportShare.tsx`: "Exporta" hidden in the chat menu; "Comparteix" stays.
- `client/src/components/Nav/Settings/registry.tsx`: conversation import hidden in Settings.

## Presentations: only the PDF in the chat (2026-11-24)

- `api/server/controllers/agents/callbacks.js`: images the agent opens with `read_file` (the
  presentation skill's reference decks, its own review sheet) reach the model only. They are no
  longer saved as chat attachments, so template decks never show up for the user. Test in
  `__tests__/callbacks.spec.js`.
- `client/src/components/Chat/Messages/Content/Parts/Attachment.tsx`: a PDF chip opens the in-app
  viewer (`FilePreviewDialog`, which has its own download button) instead of downloading.

## Permission card and "Activitat" (2026-11-24)

Built on LibreChat's own tool approval, tool intents and activity labels, switched on in
`neska/librechat.yaml` (`endpoints.agents.toolApproval`, `tool_intents`, `endpoints.all.activityLabel`).

- Permission card. `toolApproval` runs in `bypass` mode and sends only tools that act outside
  Neska (`*_mcp_*`, `*_action_*`) to review. With `riskLabels: true` (new field in
  `packages/data-provider/src/config.ts`), `packages/api/src/agents/hitl/runtime.ts` replaces the
  review's reason with a server-decided risk line from `hitl/neskaRisk.ts` (by tool name: "Un cop
  fet, no es pot desfer.", "Es pot desfer després." or "No sé segur si es pot desfer...") and
  offers only approve / reject. The model never sets the risk. `client/.../Chat/approval/NeskaApproval.tsx`
  draws the card ("Neska et demana permís", the call's `intent` as title, Permet / Ara no); it is
  used by `approval/Review.tsx` (composer) and `Messages/Content/ToolApproval.tsx` (thread, which
  shows "Esperant el teu permís" while the composer holds the card) under the `neska` theme
  (`html[data-theme='neska']`) whenever a review offers exactly approve + reject. "Ara no" sends a Catalan reason telling the model not to retry.
- Ask before deleting the person's files (2026-11-26). `hitl/neskaDelete.ts` adds a built-in
  hook (on only with `riskLabels: true`, wired in `hitl/hooks.ts`) for `bash_tool` /
  `execute_code`: a delete (`rm`, `unlink`, `find -delete`, `os.remove`, `shutil.rmtree`,
  `Path.unlink`...) that names anything other than scratch (`/tmp`, skill files, the slide
  review sheet) asks with "Esborrarà fitxers teus. Un cop fet, no es pot desfer." Unknown
  targets ask, so the check fails safe.
- Activity in the chat: both specs set `describeIntent: true` and the prompt asks for Catalan
  infinitive intents; a fast model (`activityModel: claude-haiku-5-5`) writes one first-person
  Catalan line per block instead of "Ran N actions". `packages/api/src/agents/activityLabels/host.ts`
  sends the label model an explicit thinking-off setting: Claude 5-era models think when
  `thinking` is omitted, and on the 256-token label cap that left labels empty or cut off.
- "Activitat" panel: `client/src/components/Chat/Activity/` (built only from saved message content:
  intents and activity labels, never tool names or arguments). `ChatView.tsx` wraps the pane in
  `ActivitySurface` (side column on desktop, full overlay on small screens) and `Header.tsx` shows
  the "Activitat" button when the conversation has at least one step.
- What Neska thinks (2026-11-26). `endpoints.all.reasoningLabel` (Haiku, Catalan
  `reasoningLabelPrompt`) gives each stretch of summarized thinking a short first-person
  sentence of what Neska is doing and why. The panel shows it as a grey row (no state shape)
  between the steps (`ActivityThought` in `Activity/model.ts`); the raw thinking never appears
  in the panel.

## Cervell del Racó (2026-11-26)

Shared company brain, see `neska/cervell/README.md`. A stdio MCP server (`neska/cervell/server.mjs`)
over a git-backed Markdown vault mounted at `/app/cervell`; both modes list it in `mcpServers`.

- `packages/data-provider/src/config.ts`, `packages/api/src/agents/hitl/{runtime,neskaRisk}.ts`:
  `toolApproval.ownTools` (globs) lets Neska's own MCP tools skip the permission card that
  `ask: ['*_mcp_*']` would show. `deny` and programmatic hooks still win. Test in `neskaRisk.spec.ts`.
- `client/src/hooks/Nav/useSideNavLinks.ts`: the MCP side panel only counts servers people can
  pick in chat, so the brain (`chatMenu: false`) does not bring the panel back. `interface.mcpServers.use`
  is on only so the modes reach the brain; `create` stays off.
- `Dockerfile`: `git` added (the vault's history).
- `packages/api/src/agents/hitl/neskaWebLearn.ts` (+ spec), registered in `hooks.ts`: once a
  response has called `web_search`, `aprendre_mcp_cervell` is denied for the rest of that
  response (prompt injection from web pages must not reach the shared brain). On only with
  `toolApproval.riskLabels`. The vault also refuses card numbers (Luhn) and IBANs (mod 97).


## ChatGPT plan for one person (2026-11-27)

Prova only, see `neska/chatgpt/README.md`. The plan owner's (`NESKA_CHATGPT_OWNER_EMAIL`) two
modes run on their own ChatGPT plan through OpenAI's "Sign in with ChatGPT" plan usage; everyone
else keeps Claude. Off unless that variable is set.

- `packages/api/src/agents/neskaChatGPT.ts` + `agents/load.ts`: per-request, server-side swap of
  the ephemeral agent to the `ChatGPT` custom endpoint for the owner only. Tests in
  `neskaChatGPT.spec.ts`, `load.spec.ts`.
- `packages/api/src/endpoints/config/models.ts`: `${VAR}` in a custom endpoint's
  `models.default` resolves from the environment; unset entries are dropped.
- `neska/chatgpt/pont.mjs` (compose service `chatgpt`, profile `chatgpt`): holds and refreshes
  the tokens, checks the owner again, sends only what plan usage accepts, Catalan errors.
  `neska/chatgpt/entra.mjs`: sign-in on the Mac, sent to the server over SSH.

## Long PDFs and big spreadsheets stay in the sandbox (2026-12-16)

Two questions about one 229-page PDF emptied the ChatGPT plan's 5-hour window: the PDF went
natively to the model (~694k input tokens) on every step of the turn and on every later turn.

- `packages/api/src/agents/neskaLargeFiles.ts` (+ spec), used by `api/server/controllers/agents/client.js`
  (`addFileContextToMessage` / `processAttachments`): when the turn can run code, a PDF of more than
  20 pages (scans with no text layer: more than 60) and a text attachment (Excel as CSV, Word...) of
  more than 12,000 tokens reach the model as a short Catalan card instead: name, pages or sheets with
  rows × columns, the sandbox path `/mnt/data/<name>` (provisioned on the first code call), how to
  read only the pages or rows the question needs, and the first ~2,500 tokens. Stored records never
  change; the card exists only in that turn's model input. Env: `NESKA_LARGE_FILES=off`,
  `NESKA_LARGE_FILES_PDF_PAGES`, `NESKA_LARGE_FILES_SCANNED_PDF_PAGES`,
  `NESKA_LARGE_FILES_TEXT_TOKENS`, `NESKA_LARGE_FILES_PREVIEW_TOKENS`.
- `neska/chatgpt/pont.mjs`: refuses a call estimated above 250,000 input tokens
  (`NESKA_CHATGPT_MAX_INPUT_TOKENS`, 0 = off) with a Catalan message, and logs one
  `usage model= in= cached= out= reasoning= estimate=` line per finished call (never content).
