/**
 * Neska: run the two modes on one person's own ChatGPT plan ("Sign in with ChatGPT",
 * plan usage). Off unless the server sets NESKA_CHATGPT_OWNER_EMAIL.
 *
 * OpenAI binds plan usage to the one person who signed in, so the swap happens on the
 * server, per request, only for that person's account. Everyone else keeps the spec's
 * own provider (the company key). The `chatgpt` sidecar (neska/chatgpt/pont.mjs) checks
 * the same email again before it spends the plan.
 */

/** The custom endpoint in librechat.yaml that points at the sidecar. */
export const NESKA_CHATGPT_ENDPOINT = 'ChatGPT';

export interface NeskaChatGPTEnv {
  NESKA_CHATGPT_OWNER_EMAIL?: string;
  NESKA_CHATGPT_MODEL_RAPID?: string;
  NESKA_CHATGPT_MODEL_INTELLIGENT?: string;
}

export interface NeskaChatGPTRoute {
  endpoint: string;
  model: string;
  /** Only what an OpenAI Responses model takes: label and reasoning effort. */
  model_parameters: Record<string, unknown>;
}

const MODES: Record<string, { envKey: keyof NeskaChatGPTEnv; effort: string }> = {
  rapid: { envKey: 'NESKA_CHATGPT_MODEL_RAPID', effort: 'low' },
  intelligent: { envKey: 'NESKA_CHATGPT_MODEL_INTELLIGENT', effort: 'high' },
};

function normalizeEmail(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

/**
 * Returns the ChatGPT route for this request, or null to keep the spec as configured.
 * Null whenever anything is missing: no owner set, a different person, an unknown mode,
 * or no model chosen for that mode.
 */
export function resolveNeskaChatGPTRoute({
  spec,
  userEmail,
  modelParameters,
  env = process.env as NeskaChatGPTEnv,
}: {
  spec?: string | null;
  userEmail?: unknown;
  modelParameters?: Record<string, unknown>;
  env?: NeskaChatGPTEnv;
}): NeskaChatGPTRoute | null {
  const owner = normalizeEmail(env.NESKA_CHATGPT_OWNER_EMAIL);
  if (!owner || normalizeEmail(userEmail) !== owner) {
    return null;
  }
  const mode = spec ? MODES[spec] : undefined;
  if (!mode) {
    return null;
  }
  const model = (env[mode.envKey] ?? '').trim();
  if (!model) {
    return null;
  }
  const model_parameters: Record<string, unknown> = { reasoning_effort: mode.effort };
  const label = modelParameters?.modelLabel;
  if (typeof label === 'string' && label) {
    model_parameters.modelLabel = label;
  }
  return { endpoint: NESKA_CHATGPT_ENDPOINT, model, model_parameters };
}
