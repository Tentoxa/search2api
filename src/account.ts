/**
 * Parallel Account API with an account client credential (OAuth client credentials).
 *
 * Each Parallel key can carry its own credential. It reads the balance of the organization and
 * creates the search key, which a normal API key cannot do. The credential stays with its key in
 * the private config file (mode 0600), never reaches the browser and is sent only to Parallel,
 * through the same proxy as the search key in proxy pool mode.
 */
import { withKey } from "./egress.js";
import { HttpError, httpRaw } from "./engines/base.js";
import type { KeyBalance } from "./types.js";

/** What a credential needs. Nothing that spends money or deletes anything. */
export const ACCOUNT_SCOPES = ["apps:read", "keys:create", "balance:read"];
const TOKEN_URL = "https://platform.parallel.ai/getServiceKeys/token";
const API_URL = "https://api.parallel.ai/account/service/v1";
const LOW_BALANCE_USD = 1;

/** Parallel accepts API key names of 1-64 letters, numbers, spaces, hyphens and underscores. */
export function parallelKeyName(raw: string): string {
  const ascii = raw.normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
  const clean = ascii.replace(/[^A-Za-z0-9 _-]+/g, " ").replace(/\s+/g, " ").trim();
  return (clean || "search2api").slice(0, 64).trim();
}

function errorDetail(parsed: any): string {
  if (Array.isArray(parsed?.detail)) {
    return parsed.detail
      .map((item: any) => {
        if (typeof item === "string") return item;
        const where = Array.isArray(item?.loc) ? ` (${item.loc.join(".")})` : "";
        return `${item?.msg ?? JSON.stringify(item)}${where}`;
      })
      .join("; ");
  }
  const value = parsed?.error_description ?? parsed?.error?.message ?? parsed?.error ?? parsed?.detail ?? parsed?.message;
  if (typeof value === "string") return value;
  if (value && typeof value === "object") return value.message ?? JSON.stringify(value);
  return "";
}

export interface CredentialOptions {
  clientId: string;
  clientSecret: string;
  /** Key entry whose proxy the account requests use. */
  keyId(): string;
  /** Outbound proxy in direct mode; ignored in pool mode where the key's proxy applies. */
  proxyUrl?(): string | undefined;
  now?(): number;
}

export class ParallelAccount {
  private token?: { value: string; until: number };

  constructor(private readonly options: CredentialOptions) {}

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private async send<T>(url: string, init: RequestInit): Promise<T> {
    try {
      const proxyUrl = this.options.proxyUrl?.();
      const { body } = await withKey("parallel", this.options.keyId(), () =>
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
        `Parallel refused the request (HTTP ${error.status}${detail ? `: ${detail.slice(0, 200)}` : ""})`,
        url,
      );
    }
  }

  private async authorize(): Promise<string[] | undefined> {
    const { clientId, clientSecret } = this.options;
    const answer = await this.send<{ access_token: string; expires_in?: number; scope?: string }>(TOKEN_URL, {
      method: "POST",
      headers: {
        authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: "grant_type=client_credentials",
    });
    this.token = {
      value: answer.access_token,
      until: this.now() + Math.max((answer.expires_in ?? 600) - 60, 30) * 1000,
    };
    return answer.scope?.split(" ").filter(Boolean);
  }

  private async api<T>(path: string, body?: unknown, retried = false): Promise<T> {
    if (!this.token || this.token.until <= this.now()) await this.authorize();
    try {
      return await this.send<T>(`${API_URL}${path}`, {
        method: body ? "POST" : "GET",
        headers: {
          authorization: `Bearer ${this.token!.value}`,
          accept: "application/json",
          ...(body ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch (error) {
      if (retried || !(error instanceof HttpError) || error.status !== 401) throw error;
      this.token = undefined;
      return this.api<T>(path, body, true);
    }
  }

  /** Checks that the credential works and has the needed rights; returns any extra rights. */
  async verify(): Promise<string[] | undefined> {
    const scopes = await this.authorize();
    const missing = scopes ? ACCOUNT_SCOPES.filter((scope) => !scopes.includes(scope)) : [];
    if (missing.length) throw new Error(`The credential lacks these rights: ${missing.join(", ")}`);
    return scopes?.filter((scope) => !ACCOUNT_SCOPES.includes(scope));
  }

  async refreshBalance(): Promise<KeyBalance> {
    const answer = await this.api<{
      credit_balance_cents: number;
      pending_debit_balance_cents?: number;
      will_invoice?: boolean;
    }>("/balance");
    const usd = answer.credit_balance_cents / 100;
    const pending = (answer.pending_debit_balance_cents ?? 0) / 100;
    const checkedAt = new Date(this.now()).toISOString();
    return answer.will_invoice
      ? { unit: "status", label: "Billed by invoice", ok: true, shared: true, checkedAt }
      : {
          unit: "USD",
          remaining: usd,
          label: `$${usd.toFixed(2)} left${pending ? ` ($${pending.toFixed(2)} pending)` : ""}${usd < LOW_BALANCE_USD ? " · low" : ""}`,
          ok: usd >= LOW_BALANCE_USD,
          // One balance for all keys of the account, so it must not be added up per key.
          shared: true,
          checkedAt,
        };
  }

  /** Creates an API key in the first app of the organization and returns its secret, shown only once. */
  async createKey(name: string): Promise<string> {
    const { apps } = await this.api<{ apps: { app_id: string; app_name: string }[] }>("/apps");
    const app = apps.find((candidate) => candidate.app_name === name) ?? apps[0];
    if (!app) throw new Error("The organization has no app. Create one on platform.parallel.ai first.");
    const created = await this.api<{ raw_api_key: string }>(`/apps/${encodeURIComponent(app.app_id)}/keys`, {
      api_key_name: parallelKeyName(name),
    });
    return created.raw_api_key;
  }
}
