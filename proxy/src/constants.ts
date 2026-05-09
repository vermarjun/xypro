/**
 * Codex OAuth + backend constants.
 *
 * These mirror the values the official `openai/codex` CLI (codex-rs/login/src)
 * and the Hermes / codex2api proxy use to talk to the ChatGPT subscription
 * Codex backend. They are hardcoded in OpenAI's Hydra allowlist and must match
 * exactly, so do not "tidy" them.
 */

/** OAuth client id baked into OpenAI's Hydra allowlist for the Codex CLI. */
export const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";

export const AUTH_URL = "https://auth.openai.com/oauth/authorize";
export const TOKEN_URL = "https://auth.openai.com/oauth/token";

export const SCOPE = "openid profile email offline_access";

/**
 * The redirect URI must be one of OpenAI's allowlisted localhost values
 * (port 1455, with 1457 as a documented fallback). It CANNOT be a public
 * domain — the upstream rejects anything else with invalid_request. It is only
 * used during the one-time connect, never at request time.
 */
export const DEFAULT_REDIRECT_URI = "http://localhost:1455/auth/callback";

/** ChatGPT subscription Codex backend. Requests hit `${BASE_URL}/responses`. */
export const DEFAULT_BASE_URL = "https://chatgpt.com/backend-api/codex";

/**
 * Reasoning effort levels the Codex backend accepts for a ChatGPT account.
 * VERIFIED empirically against the live backend (2026-06): every supported
 * model advertises exactly these. Note `minimal` is NOT accepted — the backend
 * returns "Unsupported value: 'minimal' ... Supported values are: 'none',
 * 'low', 'medium', 'high', 'xhigh'".
 */
export const REASONING_EFFORTS = ["none", "low", "medium", "high", "xhigh"] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

/** reasoning.summary values the backend accepts (VERIFIED). `none` is rejected. */
export const REASONING_SUMMARIES = ["auto", "concise", "detailed"] as const;
export type ReasoningSummary = (typeof REASONING_SUMMARIES)[number];

export interface ModelSpec {
  id: string;
  label?: string;
  /** Reasoning effort levels this model accepts. */
  efforts?: readonly string[];
  /** Params merged in by the frontend's "thinking on" toggle. */
  think?: Record<string, unknown>;
  /** Params merged in by the frontend's "thinking off" toggle. */
  noThink?: Record<string, unknown>;
}

/**
 * Models the Codex backend exposes to a ChatGPT account. VERIFIED empirically:
 * the backend accepts ONLY these three; every other id (gpt-5, gpt-5-codex,
 * gpt-5.x-codex, o3/o4, codex-mini, …) returns "not supported when using Codex
 * with a ChatGPT account". `gpt-5.5` reasons by default; `gpt-5.4` /
 * `gpt-5.4-mini` do not (effort `none` unless asked).
 */
export const DEFAULT_MODELS: ModelSpec[] = [
  {
    id: "gpt-5.5",
    label: "GPT-5.5",
    efforts: REASONING_EFFORTS,
    think: { reasoning_effort: "high" },
    noThink: { reasoning_effort: "none" },
  },
  {
    id: "gpt-5.4",
    label: "GPT-5.4",
    efforts: REASONING_EFFORTS,
    think: { reasoning_effort: "high" },
    noThink: { reasoning_effort: "none" },
  },
  {
    id: "gpt-5.4-mini",
    label: "GPT-5.4 mini",
    efforts: REASONING_EFFORTS,
    think: { reasoning_effort: "high" },
    noThink: { reasoning_effort: "none" },
  },
];
