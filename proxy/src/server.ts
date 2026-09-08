/**
 * Standalone Codex proxy server.
 *
 * One Express app that exposes:
 *   - OpenAI-compatible endpoints under /v1  (point your app's OPENAI_BASE_URL here)
 *       POST /v1/chat/completions   → mapped to Codex /responses
 *       GET  /v1/models
 *   - Admin API under /api/proxy/admin/gateway/*  (consumed by the frontend)
 *   - OAuth callback at /auth/callback  (popup flow; paste flow is also supported)
 *   - the built frontend (web/dist) when present
 */

import express, { type Request, type Response } from "express";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { Readable } from "stream";

import {
  DEFAULT_BASE_URL,
  DEFAULT_MODELS,
  fetchModels,
  DEFAULT_REDIRECT_URI,
  type ModelSpec,
} from "./constants.js";
import {
  CodexStreamTranslator,
  buildChatCompletion,
  chatToResponses,
  exchangeCode,
  parseCodexSSE,
  refresh as refreshTokens,
  startAuth,
} from "./codex.js";
import { TokenStore, maskToken, type ProviderTokens } from "./store.js";
import { UsageTracker } from "./usage.js";
import { ConfigStore } from "./config.js";

const PROVIDER = "codex";

export interface ServerOptions {
  port: number;
  baseURL: string;
  redirectUri: string;
  /** Optional bearer key required on /v1. Empty = open (local dev only). */
  apiKey?: string;
  dataDir: string;
  models: ModelSpec[];
  /** Absolute path to the built frontend, served when it exists. */
  webDist?: string;
}

interface PkceEntry {
  verifier: string;
  createdAt: number;
}

export function createServer(opts: ServerOptions) {
  const store = new TokenStore(path.join(opts.dataDir, "tokens.json"));
  const usage = new UsageTracker(path.join(opts.dataDir, "usage.json"));
  const config = new ConfigStore(path.join(opts.dataDir, "config.json"));

  // In-memory PKCE state. Pruned every 5 min; entries live 10 min.
  const pkce = new Map<string, PkceEntry>();
  const prune = setInterval(() => {
    const cutoff = Date.now() - 10 * 60_000;
    for (const [k, v] of pkce) if (v.createdAt < cutoff) pkce.delete(k);
  }, 5 * 60_000);
  prune.unref();

  // Single-flight refresh so concurrent 401s don't race on a rotating token.
  let refreshInFlight: Promise<string> | null = null;
  async function refreshAccessToken(): Promise<string> {
    if (refreshInFlight) return refreshInFlight;
    refreshInFlight = (async () => {
      const tokens = store.get(PROVIDER);
      if (!tokens?.refreshToken) {
        throw new Error("No refresh token stored. Re-connect Codex.");
      }
      const result = await refreshTokens(tokens.refreshToken);
      store.set(PROVIDER, {
        accessToken: result.accessToken,
        ...(result.refreshToken ? { refreshToken: result.refreshToken } : {}),
        ...(result.expiresAt ? { expiresAt: result.expiresAt.toISOString() } : {}),
        ...(result.accountId ? { accountId: result.accountId } : {}),
      });
      return result.accessToken;
    })().finally(() => {
      refreshInFlight = null;
    });
    return refreshInFlight;
  }

  // ── upstream call ───────────────────────────────────────────────────────────

  function upstreamHeaders(tokens: ProviderTokens): Record<string, string> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${tokens.accessToken}`,
      "Content-Type": "application/json",
      "OpenAI-Beta": "responses=experimental",
      originator: "codex_cli_rs",
    };
    if (tokens.accountId) headers["chatgpt-account-id"] = tokens.accountId;
    return headers;
  }

  /**
   * POST the responses body, refreshing + retrying once on a 401.
   *
   * The Codex backend also returns transient 404 `model_not_found` and 429/5xx
   * for a model it served correctly moments earlier, so those are retried with
   * backoff. Without this an agent loop dies mid-run on a blip, and callers
   * cannot retry for us because a 404 is not a retryable status to them.
   */
  const TRANSIENT = new Set([404, 408, 409, 425, 429, 500, 502, 503, 504]);
  const MAX_ATTEMPTS = Number(process.env.XYPRO_UPSTREAM_ATTEMPTS ?? 4);

  async function callResponses(responsesBody: unknown): Promise<Response2> {
    const doCall = async (tokens: ProviderTokens) =>
      fetch(`${opts.baseURL}/responses`, {
        method: "POST",
        headers: upstreamHeaders(tokens),
        body: JSON.stringify(responsesBody),
      });

    let tokens = store.get(PROVIDER);
    if (!tokens) throw new HttpError(503, `Codex not connected. Open the frontend and connect first.`);

    let res!: Response2;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      res = await doCall(tokens);

      if (res.status === 401 && tokens.refreshToken) {
        await refreshAccessToken();
        const refreshed = store.get(PROVIDER);
        if (refreshed) {
          tokens = refreshed;
          res = await doCall(tokens);
        }
      }

      if (!TRANSIENT.has(res.status) || attempt === MAX_ATTEMPTS) return res;

      // The body must be drained before the socket can be reused.
      await res.text().catch(() => undefined);
      const backoff = 400 * 2 ** (attempt - 1) + Math.floor(Math.random() * 250);
      console.warn(`[xypro] upstream ${res.status}; retry ${attempt}/${MAX_ATTEMPTS - 1} in ${backoff}ms`);
      await new Promise((r) => setTimeout(r, backoff));
    }
    return res;
  }

  const app = express();
  app.use(express.json({ limit: "25mb" }));

  // Minimal permissive CORS (fallback for when the frontend isn't same-origin).
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Credentials", "true");
    }
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, Authorization",
    );
    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }
    next();
  });

  // ── OpenAI-compatible: /v1 ────────────────────────────────────────────────────

  function checkApiKey(req: Request, res: Response): boolean {
    if (!opts.apiKey) return true;
    const auth = req.headers.authorization ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : auth;
    if (token !== opts.apiKey) {
      res.status(401).json({ error: { message: "Invalid API key", type: "invalid_request_error" } });
      return false;
    }
    return true;
  }

  app.get("/v1/models", (req, res) => {
    if (!checkApiKey(req, res)) return;
    res.json({
      object: "list",
      data: opts.models.map((m) => ({
        id: m.id,
        object: "model",
        created: 0,
        owned_by: "codex",
      })),
    });
  });

  app.post("/v1/chat/completions", async (req, res) => {
    if (!checkApiKey(req, res)) return;

    const cfg = config.get();
    const body = (req.body ?? {}) as Record<string, unknown>;
    const model = (typeof body["model"] === "string" && body["model"]) || cfg.defaultModel;
    const wantsStream = body["stream"] === true;
    const started = Date.now();

    const responsesBody = chatToResponses(
      { ...body, model },
      {
        defaultReasoningEffort: cfg.defaultReasoningEffort,
        reasoningSummary: cfg.reasoningSummary,
      },
    );

    try {
      const upstream = await callResponses(responsesBody);

      if (!upstream.ok) {
        const errText = await upstream.text();
        usage.record({
          ts: new Date().toISOString(),
          model,
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          latencyMs: Date.now() - started,
          status: upstream.status,
          stream: wantsStream,
          ok: false,
        });
        let parsed: unknown;
        try {
          parsed = JSON.parse(errText);
        } catch {
          parsed = { error: { message: errText, type: "upstream_error" } };
        }
        res.status(upstream.status).json(parsed);
        return;
      }

      if (wantsStream) {
        res.status(200);
        res.setHeader("Content-Type", "text/event-stream");
        res.setHeader("Cache-Control", "no-cache");
        res.setHeader("Connection", "keep-alive");
        res.flushHeaders?.();

        const translator = new CodexStreamTranslator(model);
        const decoder = new TextDecoder();
        const nodeStream = Readable.fromWeb(upstream.body as any);

        try {
          for await (const chunk of nodeStream) {
            const out = translator.push(decoder.decode(chunk as Buffer, { stream: true }));
            if (out) res.write(out);
          }
          const tail = translator.push(decoder.decode());
          if (tail) res.write(tail);
          res.write(translator.end());
        } finally {
          res.end();
          usage.record({
            ts: new Date().toISOString(),
            model,
            promptTokens: translator.usage.prompt_tokens,
            completionTokens: translator.usage.completion_tokens,
            totalTokens: translator.usage.total_tokens,
            latencyMs: Date.now() - started,
            status: 200,
            stream: true,
            ok: true,
          });
        }
        return;
      }

      // Non-streaming: collect the SSE body and fold into one completion.
      const raw = await upstream.text();
      const parsed = parseCodexSSE(raw);
      const completion = buildChatCompletion(model, parsed);
      usage.record({
        ts: new Date().toISOString(),
        model,
        promptTokens: parsed.inputTokens,
        completionTokens: parsed.outputTokens,
        totalTokens: parsed.inputTokens + parsed.outputTokens,
        latencyMs: Date.now() - started,
        status: 200,
        stream: false,
        ok: true,
      });
      res.json(completion);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 502;
      res.status(status).json({
        error: {
          message: err instanceof Error ? err.message : String(err),
          type: "proxy_error",
        },
      });
    }
  });

  // ── Admin API: /api/proxy/admin/gateway ──────────────────────────────────────

  const admin = express.Router();

  admin.get("/status", (_req, res) => {
    const rec = store.get(PROVIDER);
    res.json({
      providers: [
        {
          provider: PROVIDER,
          baseURL: opts.baseURL,
          authKind: "oauth-pkce",
          configured: !!rec,
          maskedToken: maskToken(rec?.accessToken),
          hasRefreshToken: !!rec?.refreshToken,
          hasAccountId: !!rec?.accountId,
          expiresAt: rec?.expiresAt ?? null,
          updatedAt: rec?.updatedAt ?? null,
          updatedBy: null,
          models: opts.models,
        },
      ],
      internalKeySet: !!opts.apiKey,
      proxyBase: `http://localhost:${opts.port}/v1`,
    });
  });

  // Manual access-token paste (kept for parity with the reused frontend).
  admin.put("/providers/:provider", (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const token = typeof body["token"] === "string" ? body["token"].trim() : "";
    if (!token) {
      res.status(400).json({ message: "token is required" });
      return;
    }
    store.set(PROVIDER, {
      accessToken: token,
      ...(typeof body["refreshToken"] === "string" && body["refreshToken"].trim()
        ? { refreshToken: (body["refreshToken"] as string).trim() }
        : {}),
      ...(typeof body["accountId"] === "string" && body["accountId"].trim()
        ? { accountId: (body["accountId"] as string).trim() }
        : {}),
      ...(typeof body["expiresAt"] === "string" ? { expiresAt: body["expiresAt"] as string } : {}),
    });
    res.json({ success: true, provider: PROVIDER });
  });

  // Step 1 of OAuth: hand back the authorize URL + the state to remember.
  admin.post("/:provider/start-auth", (_req, res) => {
    const result = startAuth(opts.redirectUri);
    pkce.set(result.state, { verifier: result.verifier, createdAt: Date.now() });
    res.json({ oauthUrl: result.authUrl, state: result.state, redirectUri: opts.redirectUri });
  });

  // Step 2 (paste flow): user pastes the code (or the full redirect URL) back.
  admin.post("/:provider/exchange-code", async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    let code = typeof body["code"] === "string" ? body["code"].trim() : "";
    let state = typeof body["state"] === "string" ? body["state"].trim() : "";

    // Tolerate a pasted redirect URL in either field.
    const maybeUrl = code || (typeof body["url"] === "string" ? (body["url"] as string) : "");
    if (maybeUrl.includes("code=") || maybeUrl.startsWith("http")) {
      try {
        const u = new URL(maybeUrl, "http://localhost");
        code = u.searchParams.get("code") ?? code;
        state = u.searchParams.get("state") ?? state;
      } catch {
        /* fall through with whatever we parsed */
      }
    }

    if (!code) {
      res.status(400).json({ success: false, error: "code is required" });
      return;
    }

    // Find the verifier: by explicit state, else the only pending entry.
    let entry = state ? pkce.get(state) : undefined;
    if (!entry && pkce.size === 1) entry = [...pkce.values()][0];
    if (!entry) {
      res.status(400).json({
        success: false,
        error: "No matching auth session. Click Connect again, then paste the code.",
      });
      return;
    }
    if (state) pkce.delete(state);

    try {
      const tokens = await exchangeCode({ code, verifier: entry.verifier, redirectUri: opts.redirectUri });
      store.set(PROVIDER, {
        accessToken: tokens.accessToken,
        ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}),
        ...(tokens.expiresAt ? { expiresAt: tokens.expiresAt.toISOString() } : {}),
        ...(tokens.accountId ? { accountId: tokens.accountId } : {}),
      });
      res.json({ success: true, provider: PROVIDER, accountId: tokens.accountId ?? null });
    } catch (err) {
      res.status(400).json({ success: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  admin.post("/:provider/refresh", async (_req, res) => {
    try {
      const token = await refreshAccessToken();
      res.json({ success: true, maskedToken: maskToken(token) });
    } catch (err) {
      res.status(400).json({ success: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Runtime proxy parameters.
  admin.get("/config", (_req, res) => res.json(config.get()));
  admin.put("/config", (req, res) => res.json(config.update((req.body ?? {}) as Record<string, never>)));

  // Token consumption.
  admin.get("/usage", (_req, res) => res.json(usage.summary()));
  admin.delete("/usage", (_req, res) => {
    usage.reset();
    res.json({ success: true });
  });

  // One-off test completion (used by the frontend test panel).
  admin.post("/test", async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const model = typeof body["model"] === "string" ? body["model"].trim() : "";
    const promptRaw = typeof body["prompt"] === "string" ? body["prompt"].trim() : "";
    const params = (body["params"] ?? {}) as Record<string, unknown>;
    if (!model) {
      res.status(400).json({ error: "model is required" });
      return;
    }

    const rec = store.get(PROVIDER);
    if (!rec) {
      res.status(503).json({ success: false, error: "Codex not connected." });
      return;
    }

    const cfg = config.get();
    const { stream: _drop, ...safeParams } = params as Record<string, unknown> & { stream?: unknown };
    const chatBody = {
      model,
      messages: [{ role: "user", content: promptRaw || "Hi! Just say API OK and nothing else." }],
      ...safeParams,
    };
    const responsesBody = chatToResponses(chatBody, {
      defaultReasoningEffort: cfg.defaultReasoningEffort,
      reasoningSummary: cfg.reasoningSummary,
    });

    const started = Date.now();
    try {
      const upstream = await callResponses(responsesBody);
      const raw = await upstream.text();
      const latencyMs = Date.now() - started;

      if (!upstream.ok) {
        usage.record(usageEventFor(model, { inputTokens: 0, outputTokens: 0 } as any, latencyMs, upstream.status, false, false));
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          parsed = raw;
        }
        res.status(200).json({
          success: false,
          provider: PROVIDER,
          model,
          latencyMs,
          httpStatus: upstream.status,
          error: typeof parsed === "string" ? parsed : JSON.stringify(parsed),
          raw: parsed,
        });
        return;
      }

      const parsed = parseCodexSSE(raw);
      const completion = buildChatCompletion(model, parsed);
      usage.record(usageEventFor(model, parsed, latencyMs, 200, false, true));

      res.json({
        success: true,
        provider: PROVIDER,
        model,
        latencyMs,
        httpStatus: 200,
        reply: parsed.text || null,
        finishReason: "stop",
        usage: (completion as any).usage,
        raw: completion,
      });
    } catch (err) {
      res.status(502).json({
        success: false,
        provider: PROVIDER,
        model,
        latencyMs: Date.now() - started,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.use("/api/proxy/admin/gateway", admin);

  // ── OAuth callback (popup flow) ───────────────────────────────────────────────

  app.get("/auth/callback", async (req, res) => {
    const code = typeof req.query.code === "string" ? req.query.code : "";
    const state = typeof req.query.state === "string" ? req.query.state : "";
    const queryError = typeof req.query.error === "string" ? req.query.error : "";

    if (queryError || !code || !state) {
      res.status(200).send(errorHtml(queryError || "Auth was cancelled or no code returned."));
      return;
    }
    const entry = pkce.get(state);
    if (!entry) {
      res.status(200).send(errorHtml("Auth session expired. Click Connect again."));
      return;
    }
    pkce.delete(state);

    try {
      const tokens = await exchangeCode({ code, verifier: entry.verifier, redirectUri: opts.redirectUri });
      store.set(PROVIDER, {
        accessToken: tokens.accessToken,
        ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}),
        ...(tokens.expiresAt ? { expiresAt: tokens.expiresAt.toISOString() } : {}),
        ...(tokens.accountId ? { accountId: tokens.accountId } : {}),
      });
      res.status(200).send(successHtml());
    } catch (err) {
      res.status(200).send(errorHtml(err instanceof Error ? err.message : String(err)));
    }
  });

  // ── Static frontend ───────────────────────────────────────────────────────────

  if (opts.webDist && fs.existsSync(opts.webDist)) {
    app.use(express.static(opts.webDist));
    app.get(/^\/(?!v1|api|auth).*/, (_req, res) => {
      res.sendFile(path.join(opts.webDist!, "index.html"));
    });
  } else {
    app.get("/", (_req, res) => {
      res.type("html").send(
        `<h2>Codex proxy is running</h2>
         <p>OpenAI base URL: <code>http://localhost:${opts.port}/v1</code></p>
         <p>The frontend isn't built yet. Run <code>npm run dev</code> in <code>web/</code>,
         or <code>npm run build</code> there to have this server serve it.</p>`,
      );
    });
  }

  /**
   * Replace the model menu with whatever the backend actually offers.
   *
   * Mutates in place because `opts.models` is read at request time by
   * /v1/models and by the control panel. Pinning a model list in source is what
   * broke this proxy when OpenAI retired the gpt-5.x slugs, so discovery runs
   * on every start and the hardcoded list is only a fallback.
   */
  async function refreshModels(): Promise<boolean> {
    const tokens = store.get(PROVIDER);
    if (!tokens?.accessToken) return false;
    const live = await fetchModels(opts.baseURL, tokens.accessToken, tokens.accountId ?? undefined);
    if (!live?.length) return false;
    opts.models.splice(0, opts.models.length, ...live);
    return true;
  }

  // Fire and forget: a slow or failed discovery must not delay listening.
  void refreshModels().then((ok) => {
    if (ok) console.log(`[xypro] models: ${opts.models.map((m) => m.id).join(", ")}`);
    else console.warn("[xypro] model discovery failed; using the built-in fallback list");
  });

  app.post("/v1/models/refresh", async (req, res) => {
    if (!checkApiKey(req, res)) return;
    const ok = await refreshModels();
    res.json({ refreshed: ok, models: opts.models.map((m) => m.id) });
  });

  return { app, store, usage, config, refreshModels };
}

// ── helpers ─────────────────────────────────────────────────────────────────

// fetch's Response, named to avoid clashing with express Response.
type Response2 = Awaited<ReturnType<typeof fetch>>;

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

function usageEventFor(
  model: string,
  parsed: { inputTokens: number; outputTokens: number },
  latencyMs: number,
  status: number,
  stream: boolean,
  ok: boolean,
) {
  return {
    ts: new Date().toISOString(),
    model,
    promptTokens: parsed.inputTokens,
    completionTokens: parsed.outputTokens,
    totalTokens: parsed.inputTokens + parsed.outputTokens,
    latencyMs,
    status,
    stream,
    ok,
  };
}

function successHtml(): string {
  return `<!DOCTYPE html><html><head><title>Connected</title>
<style>*{margin:0;box-sizing:border-box}body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#0f172a;color:#e2e8f0;display:flex;align-items:center;justify-content:center;min-height:100vh}</style></head>
<body><div style="text-align:center;background:#1e293b;border:1px solid #334155;border-radius:16px;padding:2.5rem 3rem;max-width:380px">
<div style="font-size:3rem;margin-bottom:1rem">&#10003;</div>
<h2 style="color:#4ade80;font-size:1.25rem;margin-bottom:0.5rem">Connected!</h2>
<p style="color:#94a3b8;font-size:0.9rem">Tokens saved. You can close this window.</p></div>
<script>if(window.opener){window.opener.postMessage({type:"proxykit:connected",provider:"codex"},"*");}setTimeout(()=>window.close(),1500);</script>
</body></html>`;
}

function errorHtml(message: string): string {
  const msg = JSON.stringify(message);
  return `<!DOCTYPE html><html><head><title>Auth Error</title>
<style>*{margin:0;box-sizing:border-box}body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#0f172a;color:#e2e8f0;display:flex;align-items:center;justify-content:center;min-height:100vh}</style></head>
<body><div style="text-align:center;background:#1e293b;border:1px solid #334155;border-radius:16px;padding:2.5rem 3rem;max-width:420px">
<div style="font-size:3rem;margin-bottom:1rem">&#10007;</div>
<h2 style="color:#f87171;font-size:1.25rem;margin-bottom:0.5rem">Auth Failed</h2>
<p style="color:#94a3b8;font-size:0.85rem;word-break:break-word">${message}</p></div>
<script>if(window.opener){window.opener.postMessage({type:"proxykit:error",provider:"codex",error:${msg}},"*");}</script>
</body></html>`;
}

export { DEFAULT_BASE_URL, DEFAULT_MODELS, DEFAULT_REDIRECT_URI };
