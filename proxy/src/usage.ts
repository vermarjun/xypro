/**
 * Token-consumption tracker.
 *
 * Every request through the OpenAI-compatible proxy records one usage event.
 * The frontend reads the aggregate (totals + per-model breakdown + recent
 * events) so you can watch consumption live. Events are persisted to a JSON
 * file and capped so the file never grows without bound.
 */

import fs from "fs";
import path from "path";

export interface UsageEvent {
  ts: string; // ISO timestamp
  model: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  latencyMs: number;
  status: number;
  stream: boolean;
  ok: boolean;
}

export interface UsageSummary {
  totals: {
    requests: number;
    errors: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
  byModel: Array<{
    model: string;
    requests: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  }>;
  recent: UsageEvent[];
}

const MAX_EVENTS = 1000;
const RECENT_COUNT = 50;

export class UsageTracker {
  private events: UsageEvent[] = [];

  constructor(private readonly file: string) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      this.events = JSON.parse(fs.readFileSync(file, "utf8")) as UsageEvent[];
    } catch {
      this.events = [];
    }
  }

  private persist(): void {
    try {
      fs.writeFileSync(this.file, JSON.stringify(this.events, null, 2), { mode: 0o600 });
    } catch {
      /* best effort */
    }
  }

  record(event: UsageEvent): void {
    this.events.push(event);
    if (this.events.length > MAX_EVENTS) {
      this.events = this.events.slice(-MAX_EVENTS);
    }
    this.persist();
  }

  reset(): void {
    this.events = [];
    this.persist();
  }

  summary(): UsageSummary {
    const totals = {
      requests: this.events.length,
      errors: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
    };
    const byModelMap = new Map<string, UsageSummary["byModel"][number]>();

    for (const e of this.events) {
      if (!e.ok) totals.errors += 1;
      totals.promptTokens += e.promptTokens;
      totals.completionTokens += e.completionTokens;
      totals.totalTokens += e.totalTokens;

      let m = byModelMap.get(e.model);
      if (!m) {
        m = {
          model: e.model,
          requests: 0,
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
        };
        byModelMap.set(e.model, m);
      }
      m.requests += 1;
      m.promptTokens += e.promptTokens;
      m.completionTokens += e.completionTokens;
      m.totalTokens += e.totalTokens;
    }

    return {
      totals,
      byModel: [...byModelMap.values()].sort((a, b) => b.totalTokens - a.totalTokens),
      recent: this.events.slice(-RECENT_COUNT).reverse(),
    };
  }
}
