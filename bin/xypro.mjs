#!/usr/bin/env node
/**
 * Xypro CLI.
 *
 * Your ChatGPT Codex, speaking fluent OpenAI on localhost.
 *
 * Commands:
 *   xypro serve        start the proxy and open the control panel
 *   xypro auth         connect your ChatGPT Codex account
 *   xypro key [value]  set an API key your apps must send (no value = generate one)
 *   xypro help         show help
 */

import { spawn, spawnSync } from "child_process";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import readline from "readline";
import { fileURLToPath } from "url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PROXY = path.join(ROOT, "proxy");
const WEB = path.join(ROOT, "web");
const PORT = Number(process.env.PORT ?? 1455);
const BASE = `http://localhost:${PORT}`;
const DATA_DIR = process.env.CODEX_PROXY_DATA_DIR || path.join(os.homedir(), ".codex-proxy");
const KEY_FILE = path.join(DATA_DIR, "api-key");

// ── tiny helpers ──────────────────────────────────────────────────────────────

const c = {
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  cyan: (s) => `\x1b[36m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  red: (s) => `\x1b[31m${s}\x1b[0m`,
};

function say(...args) {
  console.log(...args);
}

function banner() {
  say("");
  say("  " + c.bold(c.cyan("Xypro")));
  say("  " + c.dim("Your ChatGPT Codex, speaking fluent OpenAI on localhost."));
  say("");
}

function npm(args, cwd) {
  const r = spawnSync(process.platform === "win32" ? "npm.cmd" : "npm", args, {
    cwd,
    stdio: "inherit",
  });
  if (r.status !== 0) {
    say(c.red(`\n  npm ${args.join(" ")} failed in ${cwd}`));
    process.exit(1);
  }
}

function ensureProxyDeps() {
  if (!fs.existsSync(path.join(PROXY, "node_modules", ".bin"))) {
    say(c.dim("  Setting up the proxy for the first time, one moment."));
    npm(["install"], PROXY);
  }
}

function ensureWebBuilt() {
  if (fs.existsSync(path.join(WEB, "dist", "index.html"))) return;
  if (!fs.existsSync(path.join(WEB, "node_modules"))) {
    say(c.dim("  Installing the control panel, one moment."));
    npm(["install"], WEB);
  }
  say(c.dim("  Building the control panel, one moment."));
  npm(["run", "build"], WEB);
}

function openBrowser(url) {
  const cmd =
    process.platform === "darwin" ? "open" : process.platform === "win32" ? "start" : "xdg-open";
  try {
    spawnSync(cmd, [url], { stdio: "ignore", shell: process.platform === "win32" });
  } catch {
    /* no browser, the url is printed anyway */
  }
}

async function fetchJson(url, init, timeoutMs = 4000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: ctrl.signal });
    const body = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, body };
  } finally {
    clearTimeout(t);
  }
}

async function isUp() {
  try {
    const r = await fetchJson(`${BASE}/api/proxy/admin/gateway/status`, {}, 1200);
    return r.ok;
  } catch {
    return false;
  }
}

async function waitForServer(timeoutMs = 60000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await isUp()) return true;
    await new Promise((r) => setTimeout(r, 600));
  }
  return false;
}

function spawnProxy(quiet) {
  const env = { ...process.env, PORT: String(PORT) };
  const compiled = path.join(PROXY, "dist", "index.js");
  // Installed package: run the compiled server (only needs `express`).
  if (fs.existsSync(compiled)) {
    return spawn(process.execPath, [compiled], { cwd: PROXY, env, stdio: quiet ? "ignore" : "inherit" });
  }
  // Dev clone: run the TypeScript source through tsx.
  ensureProxyDeps();
  const tsx = path.join(PROXY, "node_modules", ".bin", process.platform === "win32" ? "tsx.cmd" : "tsx");
  return spawn(tsx, ["src/index.ts"], { cwd: PROXY, env, stdio: quiet ? "ignore" : "inherit" });
}

// ── commands ──────────────────────────────────────────────────────────────────

function help() {
  banner();
  say("  " + c.bold("Usage"));
  say(`    ${c.cyan("xypro serve")}            Start the proxy and open the control panel`);
  say(`    ${c.cyan("xypro auth")}             Connect your ChatGPT Codex account`);
  say(`    ${c.cyan("xypro key")} [value]      Set an API key your apps must send (no value = generate one)`);
  say(`    ${c.cyan("xypro key clear")}        Remove the API key (the proxy becomes open)`);
  say(`    ${c.cyan("xypro help")}             Show this help`);
  say("");
  say("  " + c.bold("After it is running"));
  say(`    Point any OpenAI client at ${c.cyan(`${BASE}/v1`)} and use your usual code.`);
  say(`    First time? Run ${c.cyan("xypro auth")} once, then ${c.cyan("xypro serve")}.`);
  say("");
}

async function serve() {
  banner();
  if (await isUp()) {
    say(c.green("  Xypro is already running.") + ` Opening ${BASE}`);
    openBrowser(BASE);
    return;
  }
  ensureWebBuilt(); // no-op when the control panel is already built (installed package)

  const child = spawnProxy(false);
  const stop = () => {
    child.kill("SIGINT");
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  child.on("exit", (code) => process.exit(code ?? 0));

  if (await waitForServer()) {
    say("");
    say(c.green("  Control panel ready.") + ` Opening ${BASE}`);
    openBrowser(BASE);
  }
}

async function auth() {
  banner();

  const alreadyUp = await isUp();
  const child = alreadyUp ? null : spawnProxy(true);
  if (!alreadyUp && !(await waitForServer())) {
    say(c.red("  Could not start the proxy."));
    if (child) child.kill();
    process.exit(1);
  }

  const start = await fetchJson(`${BASE}/api/proxy/admin/gateway/codex/start-auth`, {
    method: "POST",
  });
  const oauthUrl = start.body?.oauthUrl;
  const state = start.body?.state;
  if (!oauthUrl) {
    say(c.red("  Could not begin sign in."));
    if (child) child.kill();
    process.exit(1);
  }

  say("  Opening your browser to sign in with ChatGPT.");
  say(c.dim("  If it does not open, paste this link:"));
  say("  " + c.cyan(oauthUrl));
  say("");
  say(c.dim("  After signing in it connects on its own. If it does not,"));
  say(c.dim("  paste the code (or the whole redirect URL) here and press enter."));
  say("");
  openBrowser(oauthUrl);

  const done = (ok, msg) => {
    if (child) child.kill();
    say("");
    say(ok ? c.green("  " + msg) : c.red("  " + msg));
    process.exit(ok ? 0 : 1);
  };

  // Race: the local callback auto-connects, or the user pastes a code.
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", async (line) => {
    const code = line.trim();
    if (!code) return;
    const r = await fetchJson(`${BASE}/api/proxy/admin/gateway/codex/exchange-code`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, state }),
    });
    if (r.body?.success) {
      rl.close();
      done(true, "You are in. Xypro is holding your Codex keys now.");
    } else {
      say(c.red(`  ${r.body?.error ?? "That code did not work, try again."}`));
    }
  });

  const startedAt = Date.now();
  while (Date.now() - startedAt < 300000) {
    const s = await fetchJson(`${BASE}/api/proxy/admin/gateway/status`, {}, 3000).catch(() => null);
    if (s?.body?.providers?.[0]?.configured) {
      rl.close();
      done(true, "You are in. Xypro is holding your Codex keys now.");
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  rl.close();
  done(false, "Timed out waiting for sign in. Run xypro auth to try again.");
}

function key(args) {
  banner();
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (args[0] === "clear") {
    try {
      fs.rmSync(KEY_FILE);
    } catch {
      /* nothing to clear */
    }
    say("  API key removed. The proxy is open now (fine for local use).");
    say(c.dim("  Restart xypro serve to apply."));
    return;
  }
  const value = args[0] || crypto.randomBytes(24).toString("hex");
  fs.writeFileSync(KEY_FILE, value + "\n", { mode: 0o600 });
  say("  API key set:");
  say("  " + c.cyan(value));
  say("");
  say("  Your apps must send it as the bearer token, for example:");
  say(c.dim(`    Authorization: Bearer ${value}`));
  say(c.dim("  Restart xypro serve to apply."));
}

// ── dispatch ────────────────────────────────────────────────────────────────

const [cmd, ...rest] = process.argv.slice(2);

switch (cmd) {
  case "serve":
  case "start":
    serve();
    break;
  case "auth":
  case "login":
    auth();
    break;
  case "key":
    key(rest);
    break;
  case undefined:
  case "help":
  case "-h":
  case "--help":
    help();
    break;
  case "-v":
  case "--version": {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
    say(`xypro ${pkg.version}`);
    break;
  }
  default:
    say(c.red(`Unknown command: ${cmd}`));
    help();
    process.exit(1);
}
