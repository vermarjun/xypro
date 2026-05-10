/**
 * Runtime proxy parameters editable from the frontend.
 *
 * These control how the proxy maps requests to the Codex backend: the default
 * reasoning effort, the reasoning summary mode, and the default model. Persisted
 * so changes survive restarts.
 *
 * NOTE: there is intentionally no output-token cap. The Codex ChatGPT-account
 * backend rejects `max_output_tokens` ("Unsupported parameter"), so capping
 * output isn't available through this backend (verified empirically).
 */

import fs from "fs";
import path from "path";
import {
  REASONING_EFFORTS,
  REASONING_SUMMARIES,
  type ReasoningEffort,
  type ReasoningSummary,
} from "./constants.js";

export interface ProxyConfig {
  /** Effort used when a request omits reasoning_effort. */
  defaultReasoningEffort: ReasoningEffort;
  /** reasoning.summary mode sent to Codex. */
  reasoningSummary: ReasoningSummary;
  /** Default model used when a request omits one. */
  defaultModel: string;
}

const DEFAULTS: ProxyConfig = {
  defaultReasoningEffort: "medium",
  reasoningSummary: "auto",
  defaultModel: "gpt-5.5",
};

export class ConfigStore {
  private config: ProxyConfig;

  constructor(private readonly file: string) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let loaded: Partial<ProxyConfig> = {};
    try {
      loaded = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<ProxyConfig>;
    } catch {
      loaded = {};
    }
    this.config = { ...DEFAULTS, ...loaded };
  }

  get(): ProxyConfig {
    return { ...this.config };
  }

  update(patch: Partial<ProxyConfig>): ProxyConfig {
    const next: ProxyConfig = { ...this.config };

    if (patch.defaultReasoningEffort && (REASONING_EFFORTS as readonly string[]).includes(patch.defaultReasoningEffort)) {
      next.defaultReasoningEffort = patch.defaultReasoningEffort;
    }
    if (patch.reasoningSummary && (REASONING_SUMMARIES as readonly string[]).includes(patch.reasoningSummary)) {
      next.reasoningSummary = patch.reasoningSummary;
    }
    if (typeof patch.defaultModel === "string" && patch.defaultModel.trim()) {
      next.defaultModel = patch.defaultModel.trim();
    }

    this.config = next;
    fs.writeFileSync(this.file, JSON.stringify(next, null, 2), { mode: 0o600 });
    return this.get();
  }
}
