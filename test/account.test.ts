import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { afterEach, beforeEach } from "node:test";
import { ParallelAccount } from "../src/account.js";
import { syncEngineKeys, type PolyConfig } from "../src/config.js";
import { PARALLEL } from "../src/engines/parallel.js";
import type { EngineAdapter, EngineMeta, TestResult } from "../src/types.js";
import { buildWebApp, type WebDeps } from "../src/web/app.js";

const originalFetch = globalThis.fetch;
const calls: { url: string; auth: string; body?: string }[] = [];
let scope = "apps:read keys:create balance:read";
let cents = 487;
let reject = 0;
let createdKeys = 0;
let force422 = false;

beforeEach(() => {
  calls.length = 0;
  scope = "apps:read keys:create balance:read";
  cents = 487;
  reject = 0;
  createdKeys = 0;
  force422 = false;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const auth = String((init?.headers as Record<string, string>)?.authorization ?? "");
    calls.push({ url, auth, body: init?.body as string | undefined });
    if (url.endsWith("/token")) {
      const ok =
        auth === `Basic ${Buffer.from("id:secret").toString("base64")}` ||
        auth === `Basic ${Buffer.from("id2:secret2").toString("base64")}`;
      if (!ok) return Response.json({ error: "invalid_client" }, { status: 401 });
      return Response.json({ access_token: `t${calls.length}`, expires_in: 600, scope });
    }
    if (reject-- > 0) return Response.json({ detail: "expired" }, { status: 401 });
    if (url.endsWith("/balance")) return Response.json({ credit_balance_cents: cents, pending_debit_balance_cents: 0, will_invoice: false });
    if (url.endsWith("/apps")) return Response.json({ apps: [{ app_id: "app 1", app_name: "default" }] });
    if (url.includes("/keys")) {
      if (force422) {
        return Response.json(
          {
            detail: [
              {
                type: "value_error",
                loc: ["body", "api_key_name"],
                msg: "Value error, API key name must be 64 characters or fewer and use only letters, numbers, spaces, hyphens, and underscores.",
              },
            ],
          },
          { status: 422 },
        );
      }
      return Response.json({ raw_api_key: `new-key-${++createdKeys}` });
    }
    return Response.json({}, { status: 404 });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const make = (clientId = "id", clientSecret = "secret") =>
  new ParallelAccount({ clientId, clientSecret, keyId: () => "k1" });

test("a credential with the needed rights verifies and reads the balance", async () => {
  const account = make();
  assert.deepEqual(await account.verify(), []);
  const balance = await account.refreshBalance();
  assert.equal(balance.label, "$4.87 left");
  assert.equal(balance.remaining, 4.87);
  assert.equal(balance.ok, true);
});

test("a wrong or too weak credential is refused", async () => {
  await assert.rejects(make("id", "wrong").verify(), /invalid_client/);
  scope = "balance:read";
  await assert.rejects(make().verify(), /apps:read, keys:create/);
});

test("unneeded rights are named and a low balance is marked", async () => {
  scope += " balance:add";
  cents = 40;
  const account = make();
  assert.deepEqual(await account.verify(), ["balance:add"]);
  const balance = await account.refreshBalance();
  assert.equal(balance.label, "$0.40 left · low");
  assert.equal(balance.ok, false);
});

test("a key is created in the organization's app", async () => {
  const account = make();
  assert.equal(await account.createKey("search2api"), "new-key-1");
  assert.equal(calls.at(-1)!.url, "https://api.parallel.ai/account/service/v1/apps/app%201/keys");
  assert.equal(calls.at(-1)!.body, '{"api_key_name":"search2api"}');
});

test("key names are cleaned to the allowed pattern before creating them", async () => {
  const account = make();
  await account.createKey("Work (EU) über");
  const name = JSON.parse(String(calls.at(-1)!.body)).api_key_name;
  assert.match(name, /^[A-Za-z0-9 _-]{1,64}$/);
  assert.equal(name, "Work EU uber");
});

test("a validation error from Parallel is shown readably", async () => {
  force422 = true;
  await assert.rejects(
    make().createKey("search2api"),
    (err: Error) => /HTTP 422/.test(err.message) && /API key name must be/.test(err.message) && !/object Object/.test(err.message),
  );
});

test("an expired access token is renewed once", async () => {
  const account = make();
  await account.verify();
  reject = 1;
  assert.equal((await account.refreshBalance()).label, "$4.87 left");
  assert.equal(calls.filter((call) => call.url.endsWith("/token")).length, 2);
});

test("the balance button reads the key's account balance instead of searching", async () => {
  calls.length = 0;
  const balance = await PARALLEL.checkKeyBalance!(
    { id: "k1", key: "key", enabled: true, accountClientId: "id", accountClientSecret: "secret" },
    {},
  );
  assert.equal(balance.label, "$4.87 left");
  assert.ok(calls.every((call) => !call.url.includes("/search")));
});

test("a key entry keeps its own account credential and may omit the API key", () => {
  const engine: any = {
    id: "parallel",
    enabled: true,
    keys: [
      { id: "k1", key: "", enabled: true, accountClientId: "id", accountClientSecret: "secret", managedKey: true },
      { id: "k2", key: "", enabled: true },
    ],
  };
  syncEngineKeys(engine);
  assert.equal(engine.keys.length, 1);
  assert.equal(engine.keys[0].accountClientId, "id");
  assert.equal(engine.keys[0].accountClientSecret, "secret");
  assert.equal(engine.keys[0].managedKey, true);
});

const meta = (id: string): EngineMeta => ({
  id,
  label: "Parallel",
  homepage: "https://parallel.ai",
  signupUrl: "https://platform.parallel.ai",
  keyless: "no",
  capabilities: ["search"],
  monthlyFree: 5000,
});

test("adding several account credentials creates their keys and never exposes the secret", async () => {
  const adapter: EngineAdapter = { meta: meta("parallel"), search: async () => ({ items: [] }) };
  let cfg: PolyConfig = {
    version: 1,
    engines: [{ id: "parallel", enabled: true, keys: [] }],
    fetchOrder: [],
    settings: { port: 6277, token: "", monthlyLimits: {} },
  };
  const deps: WebDeps = {
    configPath: path.join(fs.mkdtempSync(path.join(os.tmpdir(), "account-route-")), "config.json"),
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
  const res = await app.request("/api/keys/parallel", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      accounts: [
        { clientId: "id", clientSecret: "secret", label: "A" },
        { clientId: "id2", clientSecret: "secret2", label: "B" },
        { key: "plain-key", label: "C" },
      ],
    }),
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).added, 3);
  const keys = cfg.engines[0].keys!;
  assert.equal(keys.length, 3);
  assert.deepEqual(
    keys.map((k) => k.key).sort(),
    ["new-key-1", "new-key-2", "plain-key"],
  );
  const managed = keys.filter((k) => k.managedKey);
  assert.equal(managed.length, 2);
  assert.deepEqual(managed.map((k) => k.accountClientId).sort(), ["id", "id2"]);
  const publicConfig = await (await app.request("/api/config")).json();
  assert.ok(!JSON.stringify(publicConfig).includes("secret2"));
});

test("an existing key can get its own account credential later", async () => {
  const adapter: EngineAdapter = { meta: meta("parallel"), search: async () => ({ items: [] }) };
  let cfg: PolyConfig = {
    version: 1,
    engines: [{ id: "parallel", enabled: true, keys: [{ id: "k1", key: "existing-key", enabled: true }] }],
    fetchOrder: [],
    settings: { port: 6277, token: "", monthlyLimits: {} },
  };
  const deps: WebDeps = {
    configPath: path.join(fs.mkdtempSync(path.join(os.tmpdir(), "account-edit-")), "config.json"),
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
  const res = await app.request("/api/keys/parallel/k1", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ accountClientId: "id", accountClientSecret: "secret" }),
  });
  assert.equal(res.status, 200);
  assert.equal(cfg.engines[0].keys![0].accountClientId, "id");
  assert.equal(cfg.engines[0].keys![0].accountClientSecret, "secret");
  assert.equal(cfg.engines[0].keys![0].key, "existing-key");
});
