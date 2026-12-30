import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { afterEach, beforeEach } from "node:test";
import { ParallelAccount, setParallelAccount } from "../src/account.js";
import { PARALLEL } from "../src/engines/parallel.js";

const originalFetch = globalThis.fetch;
const calls: { url: string; auth: string; body?: string }[] = [];
let scope = "apps:read keys:create balance:read";
let cents = 487;
let reject = 0;
let file = "";

beforeEach(() => {
  file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "account-")), "account.json");
  calls.length = 0;
  scope = "apps:read keys:create balance:read";
  cents = 487;
  reject = 0;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, auth: String((init?.headers as Record<string, string>).authorization), body: init?.body as string | undefined });
    if (url.endsWith("/token")) {
      if (calls.at(-1)!.auth !== `Basic ${Buffer.from("id:secret").toString("base64")}`) return Response.json({ error: "invalid_client" }, { status: 401 });
      return Response.json({ access_token: `t${calls.length}`, expires_in: 600, scope });
    }
    if (reject-- > 0) return Response.json({ detail: "expired" }, { status: 401 });
    if (url.endsWith("/balance")) return Response.json({ credit_balance_cents: cents, pending_debit_balance_cents: 0, will_invoice: false });
    if (url.endsWith("/apps")) return Response.json({ apps: [{ app_id: "app 1", app_name: "default" }] });
    if (url.includes("/keys")) return Response.json({ raw_api_key: "new-key" });
    return Response.json({}, { status: 404 });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  setParallelAccount(null);
});

const make = () => new ParallelAccount({ file, keyId: () => "k1" });

test("the credential is stored privately and never shown", async () => {
  const account = make();
  await account.connect("id", "secret");
  assert.equal(account.view().balance?.label, "$4.87 left");
  assert.equal(account.view().balance?.ok, true);
  assert.ok(!JSON.stringify(account.view()).includes("secret"));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(make().connected, true);
  account.disconnect();
  assert.equal(fs.existsSync(file), false);
});

test("a wrong or too weak credential is not stored", async () => {
  await assert.rejects(make().connect("id", "wrong"), /invalid_client/);
  scope = "balance:read";
  await assert.rejects(make().connect("id", "secret"), /apps:read, keys:create/);
  assert.equal(fs.existsSync(file), false);
});

test("unneeded rights are named and a low balance is marked", async () => {
  scope += " balance:add";
  cents = 40;
  const account = make();
  await account.connect("id", "secret");
  assert.deepEqual(account.view().extraScopes, ["balance:add"]);
  assert.equal(account.view().balance?.label, "$0.40 left · low");
  assert.equal(account.view().balance?.ok, false);
});

test("a key is created in the organization's app", async () => {
  const account = make();
  await account.connect("id", "secret");
  assert.equal(await account.createKey("search2api"), "new-key");
  assert.equal(calls.at(-1)!.url, "https://api.parallel.ai/account/service/v1/apps/app%201/keys");
  assert.equal(calls.at(-1)!.body, '{"api_key_name":"search2api"}');
});

test("an expired access token is renewed once", async () => {
  const account = make();
  await account.connect("id", "secret");
  reject = 1;
  assert.equal((await account.refreshBalance()).label, "$4.87 left");
  assert.equal(calls.filter((call) => call.url.endsWith("/token")).length, 2);
});

test("the balance button reads the account balance instead of searching", async () => {
  const account = make();
  await account.connect("id", "secret");
  setParallelAccount(account);
  calls.length = 0;
  const balance = await PARALLEL.checkKeyBalance!({ id: "k1", key: "key", enabled: true }, {});
  assert.equal(balance.label, "$4.87 left");
  assert.ok(calls.every((call) => !call.url.includes("/search")));
});
