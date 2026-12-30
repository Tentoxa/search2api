/**
 * Parallel Account API with an account client credential (OAuth client credentials).
 *
 * Optional. It reads the balance of the organization and creates the search key, which a normal API
 * key cannot do. The credential stays in its own file (mode 0600), never reaches the browser and is
 * sent only to Parallel, through the same proxy as the search key in proxy pool mode.
 */
import fs from "node:fs";
import { withKey } from "./egress.js";
import { HttpError, httpRaw } from "./engines/base.js";
import { atomicWriteFile } from "./persistence.js";
import type { KeyBalance } from "./types.js";

/** What the credential needs. Nothing that spends money or deletes anything. */
export const ACCOUNT_SCOPES = ["apps:read", "keys:create", "balance:read"];
const TOKEN_URL = "https://platform.parallel.ai/getServiceKeys/token";
const API_URL = "https://api.parallel.ai/account/service/v1";
const LOW_BALANCE_USD = 1;

interface Stored {
  clientId: string;
  clientSecret: string;
  balance?: KeyBalance;
  /** Rights of the credential beyond what is needed. */
  extraScopes?: string[];
}

export interface AccountView {
  connected: boolean;
  clientId?: string;
  balance?: KeyBalance;
  extraScopes?: string[];
  error?: string;
}

interface Options {
  file: string;
  /** Key whose proxy the account requests use. */
  keyId(): string;
  now?(): number;
}

export class ParallelAccount {
  private stored?: Stored;
  private token?: { value: string; until: number };
  private error?: string;

  constructor(private readonly options: Options) {
    if (fs.existsSync(options.file)) this.stored = JSON.parse(fs.readFileSync(options.file, "utf8"));
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  get connected(): boolean {
    return Boolean(this.stored);
  }

  get balance(): KeyBalance | undefined {
    return this.stored?.balance;
  }

  view(): AccountView {
    if (!this.stored) return { connected: false };
    const { clientId, balance, extraScopes } = this.stored;
    return { connected: true, clientId, balance, extraScopes, error: this.error };
  }

  private async send<T>(url: string, init: RequestInit): Promise<T> {
    try {
      const { body } = await withKey("parallel", this.options.keyId(), () => httpRaw(url, init, { timeoutMs: 15_000 }));
      return JSON.parse(body) as T;
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      let detail = "";
      try {
        const parsed = JSON.parse(error.body);
        detail = String(parsed.error_description ?? parsed.error?.message ?? parsed.error ?? parsed.detail ?? parsed.message ?? "");
      } catch {
        // not JSON
      }
      throw new HttpError(error.status, `Parallel refused the request (HTTP ${error.status}${detail ? `: ${detail.slice(0, 200)}` : ""})`, url);
    }
  }

  private async authorize(clientId: string, clientSecret: string): Promise<string[] | undefined> {
    const answer = await this.send<{ access_token: string; expires_in?: number; scope?: string }>(TOKEN_URL, {
      method: "POST",
      headers: {
        authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: "grant_type=client_credentials",
    });
    this.token = { value: answer.access_token, until: this.now() + Math.max((answer.expires_in ?? 600) - 60, 30) * 1000 };
    return answer.scope?.split(" ").filter(Boolean);
  }

  private async api<T>(path: string, body?: unknown, retried = false): Promise<T> {
    if (!this.stored) throw new Error("No account credential is stored");
    if (!this.token || this.token.until <= this.now()) await this.authorize(this.stored.clientId, this.stored.clientSecret);
    try {
      return await this.send<T>(`${API_URL}${path}`, {
        method: body ? "POST" : "GET",
        headers: { authorization: `Bearer ${this.token!.value}`, accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch (error) {
      if (retried || !(error instanceof HttpError) || error.status !== 401) throw error;
      this.token = undefined;
      return this.api<T>(path, body, true);
    }
  }

  private save(): void {
    atomicWriteFile(this.options.file, `${JSON.stringify(this.stored, null, 2)}\n`);
  }

  /** Stores the credential only if it works and can read the balance. */
  async connect(clientId: string, clientSecret: string): Promise<void> {
    const previous = { stored: this.stored, token: this.token };
    try {
      const scopes = await this.authorize(clientId, clientSecret);
      const missing = scopes ? ACCOUNT_SCOPES.filter((scope) => !scopes.includes(scope)) : [];
      if (missing.length) throw new Error(`The credential lacks these rights: ${missing.join(", ")}`);
      this.stored = { clientId, clientSecret, extraScopes: scopes?.filter((scope) => !ACCOUNT_SCOPES.includes(scope)) };
      await this.refreshBalance();
    } catch (error) {
      this.stored = previous.stored;
      this.token = previous.token;
      this.error = undefined;
      throw error;
    }
  }

  async refreshBalance(): Promise<KeyBalance> {
    try {
      const answer = await this.api<{ credit_balance_cents: number; pending_debit_balance_cents?: number; will_invoice?: boolean }>("/balance");
      const usd = answer.credit_balance_cents / 100;
      const pending = (answer.pending_debit_balance_cents ?? 0) / 100;
      const checkedAt = new Date(this.now()).toISOString();
      const balance: KeyBalance = answer.will_invoice
        ? { unit: "status", label: "Billed by invoice", ok: true, shared: true, checkedAt }
        : {
            unit: "USD",
            label: `$${usd.toFixed(2)} left${pending ? ` ($${pending.toFixed(2)} pending)` : ""}${usd < LOW_BALANCE_USD ? " · low" : ""}`,
            ok: usd >= LOW_BALANCE_USD,
            // One balance for all keys of the account, so it must not be added up per key.
            shared: true,
            checkedAt,
          };
      this.stored!.balance = balance;
      this.error = undefined;
      this.save();
      return balance;
    } catch (error) {
      this.error = (error as Error).message;
      throw error;
    }
  }

  /** Creates an API key in the first app of the organization and returns its secret, shown only once. */
  async createKey(name: string): Promise<string> {
    const { apps } = await this.api<{ apps: { app_id: string; app_name: string }[] }>("/apps");
    const app = apps.find((candidate) => candidate.app_name === name) ?? apps[0];
    if (!app) throw new Error("The organization has no app. Create one on platform.parallel.ai first.");
    const created = await this.api<{ raw_api_key: string }>(`/apps/${encodeURIComponent(app.app_id)}/keys`, { api_key_name: name });
    return created.raw_api_key;
  }

  disconnect(): void {
    this.stored = undefined;
    this.token = undefined;
    this.error = undefined;
    fs.rmSync(this.options.file, { force: true });
  }
}

let current: ParallelAccount | null = null;

export function setParallelAccount(account: ParallelAccount | null): void {
  current = account;
}

export function parallelAccount(): ParallelAccount | null {
  return current;
}
