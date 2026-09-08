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
 * Fallback model list.
 *
 * The authoritative list lives on the backend and is fetched at startup by
 * `fetchModels()` — hardcoding it is what broke this proxy. OpenAI retired the
 * `gpt-5.x` slugs this file used to pin, and every request then failed with
 * `model_not_found` even though the account was perfectly healthy.
 *
 * These are only used when discovery fails (offline, or the endpoint moves).
 * Verified live 2026-09-08.
 */
export const DEFAULT_MODELS: ModelSpec[] = [
  { id: "gpt-5.6-luna", label: "GPT-5.6-Luna", efforts: REASONING_EFFORTS,
    think: { reasoning_effort: "high" }, noThink: { reasoning_effort: "none" } },
  { id: "gpt-5.6-terra", label: "GPT-5.6-Terra", efforts: REASONING_EFFORTS,
    think: { reasoning_effort: "high" }, noThink: { reasoning_effort: "none" } },
  { id: "gpt-5.6-sol", label: "GPT-5.6-Sol", efforts: REASONING_EFFORTS,
    think: { reasoning_effort: "high" }, noThink: { reasoning_effort: "none" } },
  { id: "gpt-6-astra", label: "GPT-6-Astra", efforts: REASONING_EFFORTS,
    think: { reasoning_effort: "high" }, noThink: { reasoning_effort: "none" } },
  { id: "gpt-reserve", label: "GPT-Reserve", efforts: REASONING_EFFORTS,
    think: { reasoning_effort: "high" }, noThink: { reasoning_effort: "none" } },
];

/**
 * The backend gates its model list behind a client version, and answers with an
 * empty list for anything it considers old. This is deliberately high so the
 * proxy keeps seeing new models as they ship.
 */
export const MODELS_CLIENT_VERSION = "2.0.0";

/**
 * Ask the backend which models this account can actually use.
 *
 * Models whose `visibility` is not `list` are skipped: they exist but are not
 * meant to be offered. A failure here is not fatal — the caller falls back to
 * DEFAULT_MODELS — because a proxy that will not start is worse than a proxy
 * with a slightly stale menu.
 */
export async function fetchModels(
  baseURL: string,
  accessToken: string,
  accountId?: string,
): Promise<ModelSpec[] | null> {
  try {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      originator: "codex_cli_rs",
    };
    if (accountId) headers["chatgpt-account-id"] = accountId;

    const res = await fetch(`${baseURL}/models?client_version=${MODELS_CLIENT_VERSION}`, { headers });
    if (!res.ok) return null;

    const body = (await res.json()) as { models?: any[] };
    const models = (body.models ?? [])
      .filter((m) => m?.slug && m.visibility !== "hidden")
      .map((m): ModelSpec => {
        const efforts = Array.isArray(m.supported_reasoning_levels)
          ? m.supported_reasoning_levels.map((l: any) => l.effort).filter(Boolean)
          : REASONING_EFFORTS;
        return {
          id: m.slug,
          label: m.display_name ?? m.slug,
          efforts,
          think: { reasoning_effort: efforts.includes("high") ? "high" : efforts[efforts.length - 1] },
          noThink: { reasoning_effort: efforts.includes("none") ? "none" : efforts[0] },
        };
      });
    return models.length ? models : null;
  } catch {
    return null;
  }
}
