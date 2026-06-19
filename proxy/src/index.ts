/**
 * Entry point. Reads env, resolves the data dir + built frontend path, and
 * starts the server.
 *
 * Env:
 *   PORT                 listen port (default 1455 — the canonical Codex port,
 *                        which makes the popup OAuth callback land here directly)
 *   CODEX_BASE_URL       Codex backend (default https://chatgpt.com/backend-api/codex)
 *   CODEX_REDIRECT_URI   OAuth redirect (default http://localhost:1455/auth/callback;
 *                        must stay an OpenAI-allowlisted localhost value)
 *   PROXY_API_KEY        optional bearer key required on /v1 (empty = open, local only)
 *   CODEX_PROXY_DATA_DIR where tokens/usage/config live (default ~/.codex-proxy)
 */

import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { createServer, DEFAULT_BASE_URL, DEFAULT_MODELS, DEFAULT_REDIRECT_URI } from "./server.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Load proxy/.env if present (Node 22 built-in; no dotenv dependency).
try {
  process.loadEnvFile(path.resolve(__dirname, "..", ".env"));
} catch {
  /* no .env file — rely on the ambient environment */
}

const port = Number(process.env.PORT ?? 1455);
const baseURL = process.env.CODEX_BASE_URL ?? DEFAULT_BASE_URL;
const redirectUri = process.env.CODEX_REDIRECT_URI ?? DEFAULT_REDIRECT_URI;
const dataDir = process.env.CODEX_PROXY_DATA_DIR ?? path.join(os.homedir(), ".codex-proxy");

// API key: env wins, otherwise the file written by `xypro key` (kept in the data
// dir, not the package dir, so it survives reinstalls and global installs).
let apiKey = process.env.PROXY_API_KEY ?? "";
if (!apiKey) {
  try {
    apiKey = fs.readFileSync(path.join(dataDir, "api-key"), "utf8").trim();
  } catch {
    apiKey = "";
  }
}

// proxy/src -> proxy -> codex-proxy -> web/dist
const webDist = path.resolve(__dirname, "..", "..", "web", "dist");

const { app } = createServer({
  port,
  baseURL,
  redirectUri,
  apiKey,
  dataDir,
  models: DEFAULT_MODELS,
  webDist,
});

app.listen(port, () => {
  /* eslint-disable no-console */
  console.log(`\n  Xypro is up. Your ChatGPT Codex now speaks OpenAI on localhost.`);
  console.log(`  Control panel : http://localhost:${port}`);
  console.log(`  OpenAI base   : http://localhost:${port}/v1`);
  console.log(`  OAuth callback: ${redirectUri}`);
  console.log(`  Data dir      : ${dataDir}`);
  console.log(`  API key       : ${apiKey ? "required" : "open (fine for local use)"}\n`);
  /* eslint-enable no-console */
});
