/**
 * File-backed token store for a single local user.
 *
 * Keeps one credential record per provider in a JSON file under the data dir
 * (default ~/.codex-proxy/tokens.json). This is a local developer tool, so the
 * file lives in the user's home directory with 0600 permissions rather than a
 * full encryption-at-rest scheme.
 */

import fs from "fs";
import path from "path";

export interface ProviderTokens {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: string | null; // ISO string
  accountId?: string | null;
  updatedAt?: string | null;
}

export type ProviderTokensUpdate = Partial<ProviderTokens>;

type StoreData = Record<string, ProviderTokens>;

export class TokenStore {
  private readonly file: string;

  constructor(file: string) {
    this.file = file;
    fs.mkdirSync(path.dirname(file), { recursive: true });
  }

  private read(): StoreData {
    try {
      return JSON.parse(fs.readFileSync(this.file, "utf8")) as StoreData;
    } catch {
      return {};
    }
  }

  private write(data: StoreData): void {
    fs.writeFileSync(this.file, JSON.stringify(data, null, 2), { mode: 0o600 });
  }

  get(provider: string): ProviderTokens | null {
    return this.read()[provider] ?? null;
  }

  set(provider: string, update: ProviderTokensUpdate): ProviderTokens {
    const data = this.read();
    const next: ProviderTokens = { ...(data[provider] ?? { accessToken: "" }), ...update };
    next.updatedAt = new Date().toISOString();
    data[provider] = next;
    this.write(data);
    return next;
  }

  clear(provider: string): void {
    const data = this.read();
    delete data[provider];
    this.write(data);
  }
}

/** Show only the first/last 4 chars of a token for display. */
export function maskToken(token: string | undefined | null): string | null {
  if (!token) return null;
  if (token.length <= 8) return "••••";
  return token.slice(0, 4) + "••••" + token.slice(-4);
}
