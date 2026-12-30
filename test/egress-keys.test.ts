import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { afterEach, beforeEach } from "node:test";
import { makeKeyId, type PolyConfig } from "../src/config.js";
import { egressStatus, PoolEgress, setPoolEgress, type PoolEndpoint } from "../src/egress.js";
import type { EngineAdapter, EngineMeta, TestResult } from "../src/types.js";
import { buildWebApp, type WebDeps } from "../src/web/app.js";

const meta = (id: string): EngineMeta => ({
  id,
  label: id,
  homepage: "https://example.com",
  signupUrl: "https://example.com",
  keyless: "no",
  capabilities: ["search"],
  monthlyFree: 0,
});

const adapter: EngineAdapter = { meta: meta("parallel"), search: async () => ({ items: [] }) };

const endpoint = (id: string): PoolEndpoint => ({
  id,
  upstream: { host: "127.0.0.1", port: 1, protocol: "socks5", username: id, password: "x" },
});

let dir = "";

beforeEach(() => {
  process.env.SEARCH2API_EGRESS = "pool";
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "egress-keys-"));
  let cfg: PolyConfig = {
    version: 1,
    engines: [
      {
        id: "parallel",
        enabled: true,
        searchEnabled: true,
        fetchEnabled: true,
        keys: [],
        apiKey: undefined,
      },
    ],
    fetchOrder: [],
    settings: { port: 6277, token: "", monthlyLimits: {} },
  };
  const activeKeys = () =>
    cfg.engines.flatMap((engine) =>
      (engine.keys ?? []).filter((key) => key.enabled && key.key.trim()).map((key) => `${engine.id}:${key.id}`),
    );
  const egress = new PoolEgress({
    endpoints: () => [endpoint("p1"), endpoint("p2")],
    keys: activeKeys,
    file: path.join(dir, "egress.json"),
  });
  setPoolEgress(egress);
  const deps: WebDeps = {
    configPath: path.join(dir, "config.json"),
    getConfig: () => structuredClone(cfg),
    saveConfig: (next) => {
      cfg = structuredClone(next);
      egress.sync();
    },
    adapters: [adapter],
    router: {} as never,
    status: async () => [],
    month: () => "2026-12",
    testEngine: async (): Promise<TestResult> => ({ ok: true, ms: 0 }),
    historyList: () => [],
    historyClear: () => {},
  };
  app = buildWebApp(deps);
});

let app: ReturnType<typeof buildWebApp>;

afterEach(() => {
  delete process.env.SEARCH2API_EGRESS;
  setPoolEgress(null);
});

const postKeys = (body: Record<string, unknown>) =>
  app.request("/api/keys/parallel", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

test("adding several keys at once gives each its own proxy and never shares one", async () => {
  const res = await postKeys({ keys: "key-a\nkey-b" });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).added, 2);
  const a = egressStatus().assignments[`parallel:${makeKeyId("parallel", "key-a")}`];
  const b = egressStatus().assignments[`parallel:${makeKeyId("parallel", "key-b")}`];
  assert.ok(a && b);
  assert.notEqual(a.proxyId, b.proxyId);
  assert.deepEqual(new Set([a.proxyId, b.proxyId]), new Set(["p1", "p2"]));
});

test("a key that cannot get a free proxy is refused and leaves nothing behind", async () => {
  assert.equal((await postKeys({ keys: "key-a\nkey-b" })).status, 200);
  const res = await postKeys({ keys: "key-c" });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /No free proxy left/);
  assert.equal(Object.keys(egressStatus().assignments).length, 2);
});

test("outbound proxy settings cannot be set in proxy pool mode", async () => {
  const res = await postKeys({ keys: "key-a", proxyUrl: "http://u:p@proxy.test:8080" });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /outbound proxy/);
  assert.equal(Object.keys(egressStatus().assignments).length, 0);
});

test("disabling or deleting a key frees its proxy for the next key", async () => {
  assert.equal((await postKeys({ keys: "key-a\nkey-b" })).status, 200);
  const idA = makeKeyId("parallel", "key-a");
  const idB = makeKeyId("parallel", "key-b");
  const proxyA = egressStatus().assignments[`parallel:${idA}`].proxyId;
  const proxyB = egressStatus().assignments[`parallel:${idB}`].proxyId;

  const disable = await app.request(`/api/keys/parallel/${idA}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(disable.status, 200);
  assert.equal(egressStatus().assignments[`parallel:${idA}`], undefined);

  assert.equal((await postKeys({ keys: "key-c" })).status, 200);
  assert.equal(egressStatus().assignments[`parallel:${makeKeyId("parallel", "key-c")}`].proxyId, proxyA);

  const remove = await app.request(`/api/keys/parallel/${idB}`, { method: "DELETE" });
  assert.equal(remove.status, 200);
  assert.equal(egressStatus().assignments[`parallel:${idB}`], undefined);
  assert.equal(egressStatus().assignments[`parallel:${makeKeyId("parallel", "key-c")}`].proxyId, proxyA);
  assert.notEqual(proxyA, proxyB);
});
