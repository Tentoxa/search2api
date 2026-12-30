/**
 * Exa Admin API (beta): read the team's credit balance and optionally create a normal API key.
 *
 * An Exa admin key starts with exa_sk_admin_ and cannot call Search or Contents. It only works for
 * the /admin endpoints, so a normal search key stays necessary unless the admin key has the
 * "API keys: Write" permission and creates one automatically. Every request needs the beta header
 * Exa-Beta: admin-api-2026-12-09. The key is stored per search key (mode 0600), never sent to the
 * browser and uses the proxy of that key in proxy pool mode.
 */
import { randomUUID } from "node:crypto";
import { withKey } from "./egress.js";
import { HttpError, httpRaw } from "./engines/base.js";
import type { KeyBalance } from "./types.js";

export const EXA_BETA = "admin-api-2026-12-09";
const API_URL = "https://api.exa.ai/admin";
const LOW_BALANCE_USD = 1;

export interface ExaAdminOptions {
  adminKey: string;
  /** Key entry whose proxy the admin requests use. */
  keyId(): string;
  /** Outbound proxy in direct mode; ignored in pool mode where the key's proxy applies. */
  proxyUrl?(): string | undefined;
  now?(): number;
}

export function exaKeyName(raw: string): string {
  const name = raw.trim().slice(0, 100).trim();
  return name || "search2api";
}

function errorDetail(parsed: any): string {
  if (Array.isArray(parsed?.detail)) {
    return parsed.detail
      .map((item: any) => (typeof item === "string" ? item : item?.msg ?? JSON.stringify(item)))
      .join("; ");
  }
  const value = parsed?.error_description ?? parsed?.error?.message ?? parsed?.error ?? parsed?.detail ?? parsed?.message;
  if (typeof value === "string") return value;
  if (value && typeof value === "object") return value.message ?? JSON.stringify(value);
  return "";
}

function formatDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat("de-DE", {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      timeZone: "Europe/Berlin",
    }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

export class ExaAdmin {
  constructor(private readonly options: ExaAdminOptions) {}

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private async send<T>(url: string, init: RequestInit): Promise<T> {
    try {
      const proxyUrl = this.options.proxyUrl?.();
      const { body } = await withKey("exa", this.options.keyId(), () =>
        httpRaw(url, init, { timeoutMs: 15_000, ...(proxyUrl ? { proxyUrl } : {}) }),
      );
      return JSON.parse(body) as T;
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      let detail = "";
      try {
        detail = errorDetail(JSON.parse(error.body));
      } catch {
        // not JSON
      }
      throw new HttpError(
        error.status,
        `Exa refused the request (HTTP ${error.status}${detail ? `: ${detail.slice(0, 200)}` : ""})`,
        url,
      );
    }
  }

  /** Reads the team's prepaid balance and expiring credits in USD. */
  async balance(): Promise<KeyBalance> {
    const answer = await this.send<{
      balanceDollars: number | null;
      expiringBalance?: { amountDollars: number; expiresAt: string }[];
    }>(`${API_URL}/billing/balance`, {
      method: "GET",
      headers: {
        "x-api-key": this.options.adminKey,
        "Exa-Beta": EXA_BETA,
        accept: "application/json",
      },
    });
    const checkedAt = new Date(this.now()).toISOString();
    if (answer.balanceDollars === null) {
      return { unit: "status", label: "Not billed by usage", ok: true, shared: true, checkedAt };
    }
    const usd = Number(answer.balanceDollars ?? 0);
    const expiring = (answer.expiringBalance ?? [])
      .filter((entry) => typeof entry?.amountDollars === "number" && entry.amountDollars > 0 && entry.expiresAt)
      .sort((a, b) => new Date(a.expiresAt).getTime() - new Date(b.expiresAt).getTime())[0];
    const parts = [`$${usd.toFixed(2)} left`];
    if (expiring) parts.push(`$${expiring.amountDollars.toFixed(2)} expires ${formatDate(expiring.expiresAt)}`);
    if (usd < LOW_BALANCE_USD) parts.push("low");
    return {
      unit: "USD",
      remaining: usd,
      label: parts.join(" · "),
      ok: usd >= LOW_BALANCE_USD,
      // One balance for all keys of the team, so it must not be added up per key.
      shared: true,
      checkedAt,
    };
  }

  /** Creates a normal Exa API key. Needs the admin key permission "API keys: Write". */
  async createKey(name: string): Promise<string> {
    const created = await this.send<{ secret?: string }>(`${API_URL}/api-keys`, {
      method: "POST",
      headers: {
        "x-api-key": this.options.adminKey,
        "Exa-Beta": EXA_BETA,
        "Idempotency-Key": randomUUID(),
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({ name: exaKeyName(name) }),
    });
    if (typeof created.secret !== "string" || !created.secret) {
      throw new Error("Exa did not return the new API key secret");
    }
    return created.secret;
  }
}
