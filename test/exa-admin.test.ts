import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { afterEach, beforeEach } from "node:test";
import { syncEngineKeys, type PolyConfig } from "../src/config.js";
import { EXA } from "../src/engines/exa.js";
import { ExaAdmin } from "../src/exa-admin.js";
import type { EngineAdapter, EngineMeta, TestResult } from "../src/types.js";
import { buildWebApp, type WebDeps } from "../src/web/app.js";

const originalFetch = globalThis.fetch;
const calls: { url: string; method: string; headers: Record<string, string>; body?: string }[] = [];
let balanceDollars: number | null = 12.5;
let expiring: { amountDollars: number; expiresAt: string }[] = [
  { amountDollars: 2.5, expiresAt: "2027-01-31T00:00:00.000Z" },
];
let createdKeys = 0;
let failBalance = false;

beforeEach(() => {
  calls.length = 0;
  balanceDollars = 12.5;
  expiring = [{ amountDollars: 2.5, expiresAt: "2027-01-31T00:00:00.000Z" }];
  createdKeys = 0;
  failBalance = false;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = Object.fromEntries(Object.entries((init?.headers as Record<string, string>) ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
    calls.push({ url, method: init?.method ?? "GET", headers, body: init?.body as string | undefined });
    if (!headers["exa-beta"] || !headers["exa-beta"].includes("admin-api-2026-12-09")) {
      return Response.json({ error: "Exa-Beta header missing" }, { status: 400 });
    }
    if (headers["x-api-key"] !== "exa_sk_admin_test") return Response.json({ error: "Invalid admin key" }, { status: 401 });
    if (url.endsWith("/admin/billing/balance")) {
      if (failBalance) return Response.json({ error: { message: "Billing: Read permission is missing" } }, { status: 403 });
      return Response.json({ balanceDollars, expiringBalance: expiring });
    }
    if (url.endsWith("/admin/api-keys") && init?.method === "POST") {
      return Response.json({ secret: `exa-new-key-${++createdKeys}` }, { status: 201 });
    }
    return Response.json({ error: "not found" }, { status: 404 });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const admin = () => new ExaAdmin({ adminKey: "exa_sk_admin_test", keyId: () => "k1" });

test("reads the prepaid balance and expiry through the Exa Admin API", async () => {
  const balance = await admin().balance();
  assert.equal(balance.label, "$12.50 left · $2.50 expires 31.01.2027");
  assert.equal(balance.remaining, 12.5);
  assert.equal(balance.ok, true);
  assert.equal(balance.unit, "USD");
  assert.equal(balance.shared, true);
  assert.equal(calls[0].headers["x-api-key"], "exa_sk_admin_test");
});

test("marks a low balance and reports usage-billed teams", async () => {
  balanceDollars = 0.75;
  assert.equal((await admin().balance()).label, "$0.75 left · $2.50 expires 31.01.2027 · low");
  balanceDollars = null;
  assert.equal((await admin().balance()).label, "Not billed by usage");
});

test("creates a normal Exa API key with an idempotency key and beta header", async () => {
  assert.equal(await admin().createKey("Work (EU)"), "exa-new-key-1");
  const call = calls.at(-1)!;
  assert.equal(call.url, "https://api.exa.ai/admin/api-keys");
  assert.equal(call.method, "POST");
  assert.equal(call.headers["exa-beta"], "admin-api-2026-12-09");
  assert.ok(call.headers["idempotency-key"]);
  assert.equal(call.body, '{"name":"Work (EU)"}');
});

test("shows Exa permission errors readably", async () => {
  failBalance = true;
  await assert.rejects(admin().balance(), /HTTP 403.*Billing: Read permission is missing/);
});

test("the balance button uses the stored Exa admin key instead of searching", async () => {
  calls.length = 0;
  const balance = await EXA.checkKeyBalance!(
    { id: "k1", key: "normal-key", enabled: true, exaAdminKey: "exa_sk_admin_test" },
    {},
  );
  assert.equal(balance.label, "$12.50 left · $2.50 expires 31.01.2027");
  assert.ok(calls.every((call) => !call.url.includes("/search")));
});

test("a key entry keeps the Exa admin key privately", () => {
  const engine: any = {
    id: "exa",
    enabled: true,
    keys: [{ id: "k1", key: "normal-key", enabled: true, exaAdminKey: "exa_sk_admin_test" }],
  };
  syncEngineKeys(engine);
  assert.equal(engine.keys[0].exaAdminKey, "exa_sk_admin_test");
});

const meta = (id: string): EngineMeta => ({
  id,
  label: "Exa",
  homepage: "https://exa.ai",
  signupUrl: "https://dashboard.exa.ai",
  keyless: "no",
  capabilities: ["search", "fetch"],
  monthlyFree: 0,
});

test("adding an Exa admin key creates the search key and stores the admin key privately", async () => {
  const before = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("api.exa.ai")) return before(input, init);
    return Response.json({ items: [] });
  }) as typeof fetch;
  const adapter: EngineAdapter = { meta: meta("exa"), search: async () => ({ items: [] }) };
  let cfg: PolyConfig = {
    version: 1,
    engines: [{ id: "exa", enabled: true, keys: [] }],
    fetchOrder: [],
    settings: { port: 6277, token: "", monthlyLimits: {} },
  };
  const deps: WebDeps = {
    configPath: path.join(fs.mkdtempSync(path.join(os.tmpdir(), "exa-admin-")), "config.json"),
    getConfig: () => structuredClone(cfg),
    saveConfig: (next) => {
      cfg = structuredClone(next);
    },
    adapters: [adapter],
    router: {} as never,
    status: async () => [],
    month: () => "2026-12",
    testEngine: async (): Promise<TestResult> => ({ ok: true, ms: 0 }),
    historyList: () => [],
    historyClear: () => {},
  };
  const app = buildWebApp(deps);
  const res = await app.request("/api/keys/exa", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ accounts: [{ adminKey: "exa_sk_admin_test", label: "mein@mail.com" }] }),
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).added, 1);
  const entry = cfg.engines[0].keys![0];
  assert.equal(entry.key, "exa-new-key-1");
  assert.equal(entry.exaAdminKey, "exa_sk_admin_test");
  assert.equal(entry.label, "mein@mail.com");
  assert.equal(entry.managedKey, true);
  assert.equal(entry.balance?.label, "$12.50 left · $2.50 expires 31.01.2027");
  const publicConfig = await (await app.request("/api/config")).json();
  assert.ok(!JSON.stringify(publicConfig).includes("exa_sk_admin_test"));
});
