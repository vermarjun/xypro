/**
 * Codex provider: OAuth (PKCE) + OpenAI-Chat → Codex-Responses translation.
 *
 * This is a self-contained port of the flow the official `openai/codex` CLI and
 * the Hermes / codex2api proxy use:
 *
 *   1. PKCE authorize URL against auth.openai.com (startAuth).
 *   2. Exchange the authorization code (pasted back, or captured on the local
 *      /auth/callback) for access + refresh tokens (exchangeCode).
 *   3. Translate an incoming OpenAI `chat/completions` body into the Codex
 *      Responses API body, post it to chatgpt.com/backend-api/codex/responses,
 *      and translate the provider SSE back into OpenAI chunk / completion shapes.
 *
 * The Codex backend ONLY accepts these top-level fields on /responses:
 *   model, stream, store, include, instructions, input, reasoning, max_output_tokens
 */

import crypto from "crypto";
import {
  AUTH_URL,
  CLIENT_ID,
  REASONING_EFFORTS,
  SCOPE,
  TOKEN_URL,
} from "./constants.js";

const VALID_EFFORTS = new Set<string>(REASONING_EFFORTS);

/**
 * Normalize an incoming reasoning effort to a value the Codex backend accepts.
 * OpenAI clients commonly send `minimal` (valid on the public API, rejected by
 * Codex) — map it to the closest accepted level rather than 400-ing. Anything
 * unrecognized falls back to the provided default.
 */
function normalizeEffort(effort: string | undefined, fallback: string | undefined): string | undefined {
  const e = effort?.trim().toLowerCase();
  if (!e) return fallback;
  if (VALID_EFFORTS.has(e)) return e;
  if (e === "minimal") return "low"; // closest accepted level
  return fallback;
}

// ── OAuth ───────────────────────────────────────────────────────────────────

export interface OAuthStart {
  authUrl: string;
  state: string;
  verifier: string;
}

export interface OAuthTokens {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: Date;
  accountId?: string;
}

/** Build the Codex authorize URL plus the PKCE material to remember for later. */
export function startAuth(redirectUri: string): OAuthStart {
  const verifier = crypto.randomBytes(48).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const state = crypto.randomBytes(16).toString("hex");

  const url = new URL(AUTH_URL);
  url.searchParams.set("client_id", CLIENT_ID);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("scope", SCOPE);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  // Codex-specific params the official CLI sends; OpenAI's Hydra flow expects them.
  url.searchParams.set("id_token_add_organizations", "true");
  url.searchParams.set("codex_cli_simplified_flow", "true");
  url.searchParams.set("state", state);

  return { authUrl: url.toString(), state, verifier };
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  id_token?: string;
}

async function postToken(body: Record<string, string>): Promise<TokenResponse> {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  if (!res.ok) {
    throw new Error(`token endpoint ${res.status}: ${text}`);
  }
  return json as TokenResponse;
}

/** Exchange an authorization code (+ stored verifier) for tokens. */
export async function exchangeCode(opts: {
  code: string;
  verifier: string;
  redirectUri: string;
}): Promise<OAuthTokens> {
  const data = await postToken({
    grant_type: "authorization_code",
    code: opts.code,
    client_id: CLIENT_ID,
    redirect_uri: opts.redirectUri,
    code_verifier: opts.verifier,
  });
  return toTokens(data);
}

/** Exchange a refresh token for a fresh access token. */
export async function refresh(refreshToken: string): Promise<OAuthTokens> {
  // Deliberately NO `scope` param: per RFC 6749 §6 sending scope on refresh can
  // only narrow the grant. Omitting it preserves the originally granted scopes.
  const data = await postToken({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: CLIENT_ID,
  });
  return toTokens(data);
}

function toTokens(data: TokenResponse): OAuthTokens {
  const accountId =
    extractChatgptAccountId(data.id_token ?? "") ??
    extractChatgptAccountId(data.access_token) ??
    undefined;
  return {
    accessToken: data.access_token,
    ...(data.refresh_token ? { refreshToken: data.refresh_token } : {}),
    ...(data.expires_in ? { expiresAt: new Date(Date.now() + data.expires_in * 1000) } : {}),
    ...(accountId ? { accountId } : {}),
  };
}

function decodeJwtClaims(jwt: string): Record<string, unknown> | null {
  try {
    const part = jwt.split(".")[1];
    if (!part) return null;
    return JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Pull the ChatGPT account id out of an access_token / id_token JWT. */
export function extractChatgptAccountId(token: string): string | null {
  const claims = decodeJwtClaims(token);
  if (!claims) return null;
  const auth = claims["https://api.openai.com/auth"] as Record<string, unknown> | undefined;
  const acct = auth?.["chatgpt_account_id"];
  return typeof acct === "string" && acct.length > 0 ? acct : null;
}

// ── Chat → Responses translation ─────────────────────────────────────────────

interface ChatMessagePart {
  type?: string;
  text?: string;
}
interface ChatToolCall {
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
}
interface ChatMessage {
  role: string;
  content: string | ChatMessagePart[];
  /** assistant turns that called tools */
  tool_calls?: ChatToolCall[];
  /** role:"tool" turns answering a specific call */
  tool_call_id?: string;
  name?: string;
}

/** A function call the model asked for, normalised out of the Responses stream. */
export interface FunctionCall {
  call_id: string;
  name: string;
  arguments: string;
}

/**
 * chat/completions nests the schema under `function`; the Responses API wants
 * it flat. Anything that is not a function tool is dropped, because the Codex
 * backend rejects unknown tool types outright.
 */
function toResponsesTools(tools: unknown): Record<string, unknown>[] | undefined {
  if (!Array.isArray(tools)) return undefined;
  const out = tools
    .map((t: any) => {
      const fn = t?.function ?? (t?.name ? t : null);
      if (!fn?.name) return null;
      return {
        type: "function",
        name: fn.name,
        description: fn.description ?? "",
        parameters: fn.parameters ?? { type: "object", properties: {} },
        strict: false,
      };
    })
    .filter(Boolean) as Record<string, unknown>[];
  return out.length ? out : undefined;
}

function toResponsesToolChoice(choice: unknown): unknown {
  if (choice === undefined || choice === null) return undefined;
  if (typeof choice === "string") return choice;
  const named = (choice as any)?.function?.name;
  return named ? { type: "function", name: named } : undefined;
}

function messageText(content: ChatMessage["content"]): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (typeof p === "string" ? p : typeof p?.text === "string" ? p.text : ""))
      .join("");
  }
  return "";
}

export interface TranslateOptions {
  /** Fallback reasoning effort when the request doesn't specify one. */
  defaultReasoningEffort?: string;
  /** reasoning.summary mode. Codex CLI uses "auto" (also: "concise", "detailed"). */
  reasoningSummary?: string;
}

/**
 * Translate an OpenAI chat/completions body into a Codex Responses body.
 * Mirrors codex2api TranslateChatCompletionsToResponses.
 *
 * NOTE: the Codex ChatGPT-account backend does NOT accept `max_output_tokens`
 * (it returns "Unsupported parameter"). So any incoming `max_tokens` /
 * `max_completion_tokens` is intentionally dropped rather than forwarded —
 * forwarding it would 400 every request from a standard OpenAI client.
 */
export function chatToResponses(
  body: Record<string, unknown>,
  opts: TranslateOptions = {},
): Record<string, unknown> {
  const messages = (body["messages"] ?? []) as ChatMessage[];

  // Normalize the requested effort to a value the backend accepts; fall back to
  // the configured default. `minimal` → `low`; unknown → default.
  const effort = normalizeEffort(
    body["reasoning_effort"] as string | undefined,
    opts.defaultReasoningEffort?.trim(),
  );
  const summary = opts.reasoningSummary?.trim() || "auto";

  // system → developer per the Codex CLI source. Tool turns are not messages in
  // the Responses API — a call is a `function_call` item and its result is a
  // `function_call_output` item — so the flat message list is expanded here.
  const input: Record<string, unknown>[] = [];
  for (const m of messages) {
    if (m.role === "tool") {
      input.push({
        type: "function_call_output",
        call_id: m.tool_call_id ?? "",
        output: messageText(m.content),
      });
      continue;
    }

    const text = messageText(m.content);
    if (text || !m.tool_calls?.length) {
      input.push({
        type: "message",
        role: m.role === "system" ? "developer" : m.role,
        content: [
          {
            type: m.role === "assistant" ? "output_text" : "input_text",
            text,
          },
        ],
      });
    }

    for (const tc of m.tool_calls ?? []) {
      input.push({
        type: "function_call",
        call_id: tc.id ?? "",
        name: tc.function?.name ?? "",
        arguments: tc.function?.arguments ?? "{}",
      });
    }
  }

  const tools = toResponsesTools(body["tools"]);
  const toolChoice = toResponsesToolChoice(body["tool_choice"]);

  return {
    model: body["model"] as string,
    stream: true,
    store: false,
    include: ["reasoning.encrypted_content"],
    // Required by the Codex backend executor even when empty.
    instructions: "",
    input,
    reasoning: effort ? { effort, summary } : { summary },
    ...(tools ? { tools } : {}),
    ...(tools && toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
    ...(tools && body["parallel_tool_calls"] !== undefined
      ? { parallel_tool_calls: body["parallel_tool_calls"] }
      : {}),
  };
}

// ── SSE parsing (non-streaming) ───────────────────────────────────────────────

export interface ParsedSse {
  text: string;
  reasoning: string;
  inputTokens: number;
  outputTokens: number;
  toolCalls: FunctionCall[];
}

/** Responses emits a completed function call as an output item. */
function functionCallFrom(item: any): FunctionCall | null {
  if (!item || item.type !== "function_call") return null;
  return {
    call_id: item.call_id ?? item.id ?? "",
    name: item.name ?? "",
    arguments: typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments ?? {}),
  };
}

export function parseCodexSSE(raw: string): ParsedSse {
  let text = "";
  let reasoning = "";
  let inputTokens = 0;
  let outputTokens = 0;
  const toolCalls: FunctionCall[] = [];

  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;

    try {
      const evt = JSON.parse(payload) as {
        type?: string;
        delta?: string;
        item?: unknown;
        response?: { usage?: { input_tokens?: number; output_tokens?: number } };
        usage?: { input_tokens?: number; output_tokens?: number };
      };
      const type = evt.type ?? "";
      if (type === "response.output_item.done") {
        const fc = functionCallFrom(evt.item);
        if (fc) toolCalls.push(fc);
      } else if (type === "response.output_text.delta") {
        text += evt.delta ?? "";
      } else if (
        type === "response.reasoning_summary_text.delta" ||
        type === "response.reasoning_text.delta"
      ) {
        reasoning += evt.delta ?? "";
      } else if (type === "response.completed") {
        const u = evt.response?.usage ?? evt.usage;
        if (u?.input_tokens !== undefined) inputTokens = u.input_tokens;
        if (u?.output_tokens !== undefined) outputTokens = u.output_tokens;
      }
    } catch {
      /* skip malformed lines */
    }
  }

  return { text, reasoning, inputTokens, outputTokens, toolCalls };
}

export interface Usage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

export function buildChatCompletion(
  model: string,
  parsed: ParsedSse,
): Record<string, unknown> {
  return {
    id: "chatcmpl-" + crypto.randomBytes(12).toString("hex"),
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          // OpenAI clients expect null content when the turn is purely a call.
          content: parsed.toolCalls.length && !parsed.text ? null : parsed.text,
          ...(parsed.reasoning ? { reasoning: parsed.reasoning } : {}),
          ...(parsed.toolCalls.length
            ? {
                tool_calls: parsed.toolCalls.map((c, i) => ({
                  index: i,
                  id: c.call_id,
                  type: "function",
                  function: { name: c.name, arguments: c.arguments },
                })),
              }
            : {}),
        },
        finish_reason: parsed.toolCalls.length ? "tool_calls" : "stop",
      },
    ],
    usage: {
      prompt_tokens: parsed.inputTokens,
      completion_tokens: parsed.outputTokens,
      total_tokens: parsed.inputTokens + parsed.outputTokens,
    },
  };
}

// ── Streaming translator ──────────────────────────────────────────────────────

/**
 * Incrementally converts Codex Responses SSE into OpenAI chat.completion.chunk
 * SSE. Also captures usage off the response.completed event so the caller can
 * record token consumption after the stream ends.
 */
export class CodexStreamTranslator {
  private readonly id = "chatcmpl-" + crypto.randomBytes(12).toString("hex");
  private readonly created = Math.floor(Date.now() / 1000);
  private buffer = "";
  private roleEmitted = false;
  private toolIndex = 0;
  private sawToolCall = false;
  usage: Usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };

  constructor(private readonly model: string) {}

  private chunk(delta: Record<string, unknown>, finish: string | null): string {
    return (
      "data: " +
      JSON.stringify({
        id: this.id,
        object: "chat.completion.chunk",
        created: this.created,
        model: this.model,
        choices: [{ index: 0, delta, finish_reason: finish }],
      }) +
      "\n\n"
    );
  }

  push(upstream: string): string {
    this.buffer += upstream;
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() ?? "";

    let out = "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;

      let evt: {
        type?: string;
        delta?: string;
        item?: unknown;
        response?: { usage?: { input_tokens?: number; output_tokens?: number } };
        usage?: { input_tokens?: number; output_tokens?: number };
      };
      try {
        evt = JSON.parse(payload);
      } catch {
        continue;
      }

      const type = evt.type ?? "";

      if (type === "response.completed") {
        const u = evt.response?.usage ?? evt.usage;
        if (u?.input_tokens !== undefined) this.usage.prompt_tokens = u.input_tokens;
        if (u?.output_tokens !== undefined) this.usage.completion_tokens = u.output_tokens;
        this.usage.total_tokens = this.usage.prompt_tokens + this.usage.completion_tokens;
        continue;
      }

      // A completed function call arrives as one item rather than as deltas, so
      // it is emitted whole: name and arguments together in a single chunk.
      // Clients accumulate by index, and a one-shot chunk is valid input.
      if (type === "response.output_item.done") {
        const fc = functionCallFrom(evt.item);
        if (!fc) continue;
        if (!this.roleEmitted) {
          out += this.chunk({ role: "assistant" }, null);
          this.roleEmitted = true;
        }
        out += this.chunk(
          {
            tool_calls: [
              {
                index: this.toolIndex++,
                id: fc.call_id,
                type: "function",
                function: { name: fc.name, arguments: fc.arguments },
              },
            ],
          },
          null,
        );
        this.sawToolCall = true;
        continue;
      }

      const isContent = type === "response.output_text.delta";
      const isReasoning =
        type === "response.reasoning_summary_text.delta" ||
        type === "response.reasoning_text.delta";
      if (!isContent && !isReasoning) continue;

      if (!this.roleEmitted) {
        out += this.chunk({ role: "assistant" }, null);
        this.roleEmitted = true;
      }

      const deltaText = evt.delta ?? "";
      out += this.chunk(isContent ? { content: deltaText } : { reasoning: deltaText }, null);
    }
    return out;
  }

  end(): string {
    return this.chunk({}, this.sawToolCall ? "tool_calls" : "stop") + "data: [DONE]\n\n";
  }
}
