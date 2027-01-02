import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test, { after, afterEach, before, beforeEach } from "node:test";
import { accountRule, blockDirectRequests, egressStatus, ensureProxy, PoolEgress, poolOnly, setPoolEgress, unassignProxy, withKey, type PoolEndpoint } from "../src/egress.js";
import { getProxyDispatcher, httpRaw, HttpError } from "../src/engines/base.js";
import { loadPlaywright } from "../src/engines/steel-session.js";
import { withHostedMcp } from "../src/engines/hosted-mcp.js";
import { ADAPTERS } from "../src/engines/index.js";
import { SearchRouter } from "../src/router.js";

const originalFetch = globalThis.fetch;
const requests: { proxy: string; key?: string; path?: string }[] = [];
const proxies: { server: net.Server; hosts: string[]; endpoint: PoolEndpoint }[] = [];
const portToProxy = new Map<number, string>();
let ca = "";
let dir = "";
let provider: https.Server;
let respond: (path: string) => { status: number; headers?: Record<string, string>; body: string };

/** SOCKS5 with a password; every host name leads to the local provider. */
async function socksProxy(id: string): Promise<void> {
  const hosts: string[] = [];
  const server = net.createServer((client) => {
    client.on("error", () => {});
    client.once("data", () => {
      client.write(Buffer.from([5, 2]));
      client.once("data", (auth) => {
        const user = auth.subarray(2, 2 + auth[1]).toString();
        client.write(Buffer.from([1, user === id ? 0 : 1]));
        client.once("data", (connect) => {
          assert.equal(connect[3], 3, "the proxy resolves the host name");
          hosts.push(connect.subarray(5, 5 + connect[4]).toString());
          const target = net.connect((provider.address() as net.AddressInfo).port, "127.0.0.1", () => {
            portToProxy.set(target.localPort!, id);
            client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
            client.pipe(target).pipe(client);
          });
          target.on("error", () => client.destroy());
        });
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  proxies.push({ server, hosts, endpoint: { id, upstream: { host: "127.0.0.1", port, protocol: "socks5", username: id, password: "secret" } } });
}

const live = () => proxies.map((proxy) => proxy.endpoint);
const dead = (id: string): PoolEndpoint => ({ id, upstream: { host: "127.0.0.1", port: 1, protocol: "socks5", username: id, password: "x" } });
const url = "https://provider.test/v1/search";
const post = { method: "POST", headers: { "x-api-key": "key-1" }, body: "{}" };

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "egress-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=provider.test", "-addext", "subjectAltName=DNS:provider.test", "-keyout", `${dir}/key.pem`, "-out", `${dir}/cert.pem`], { stdio: "ignore" });
  ca = fs.readFileSync(`${dir}/cert.pem`, "utf8");
  provider = https.createServer({ key: fs.readFileSync(`${dir}/key.pem`), cert: ca }, (req, res) => {
    requests.push({ proxy: portToProxy.get(req.socket.remotePort!) ?? "DIRECT", key: req.headers["x-api-key"] as string, path: req.url });
    const answer = respond(req.url!);
    res.writeHead(answer.status, answer.headers).end(answer.body);
  });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  for (const id of ["a", "b", "c"]) await socksProxy(id);
});
after(() => {
  provider.close();
  for (const proxy of proxies) proxy.server.close();
});
beforeEach(() => {
  process.env.SEARCH2API_EGRESS = "pool";
  requests.length = 0;
  for (const proxy of proxies) proxy.hosts.length = 0;
  respond = () => ({ status: 200, body: '{"ok":true}' });
});
afterEach(() => {
  delete process.env.SEARCH2API_EGRESS;
  setPoolEgress(null);
  globalThis.fetch = originalFetch;
});

const KEYS = ["parallel:k1", "exa:k1"];
const make = (options: Partial<ConstructorParameters<typeof PoolEgress>[0]> = {}) =>
  new PoolEgress({ endpoints: live, keys: () => KEYS, file: path.join(dir, `${Math.random()}.json`), ca, ...options });
const used = () => requests.map((request) => request.proxy);

test("a key keeps its proxy, also after a restart, and no two keys of one provider share one", async () => {
  const file = path.join(dir, "restart.json");
  const first = make({ file });
  for (let i = 0; i < 5; i++) for (const key of KEYS) assert.equal((await first.request(url, post, key)).status, 200);
  const [parallel, exa] = used();
  assert.deepEqual(used(), Array(5).fill([parallel, exa]).flat());
  assert.ok(requests.every((request) => request.key === "key-1"));
  assert.deepEqual(new Set(proxies.flatMap((proxy) => proxy.hosts)), new Set(["provider.test"]));
  requests.length = 0;
  await make({ file }).request(url, post, "parallel:k1");
  assert.deepEqual(used(), [parallel]);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test("a failed proxy is replaced once and the new one is kept", async () => {
  let down = "";
  const egress = make({ endpoints: () => live().map((endpoint) => (endpoint.id === down ? dead(endpoint.id) : endpoint)) });
  await egress.request(url, post, KEYS[0]);
  down = used()[0];
  for (let i = 0; i < 3; i++) await egress.request(url, post, KEYS[0]);
  down = "";
  await egress.request(url, post, KEYS[0]);
  const [before, after] = [used()[0], used()[1]];
  assert.notEqual(before, after);
  assert.deepEqual(used().slice(1), Array(4).fill(after));
  assert.equal(egress.status().assignments[KEYS[0]].reason, "failover");
  assert.deepEqual(egress.status().paused, [before]);
});

test("a single hiccup does not change the proxy", async () => {
  let calls = 0;
  const egress = make({ endpoints: () => live().slice(0, 1).map((endpoint) => (++calls === 2 ? dead(endpoint.id) : endpoint)) });
  await egress.request(url, post, KEYS[0]);
  await egress.request(url, post, KEYS[0]);
  assert.equal(egress.status().assignments[KEYS[0]].reason, "auto");
  assert.deepEqual(egress.status().paused, []);
});

test("a proxy can be chosen by hand, but not one another key of the same provider has", async () => {
  const egress = make({ lookup: async () => ({ ip: "192.0.2.1", country: "DE" }) });
  egress.assign(KEYS[0], "manual", "b");
  await egress.request(url, post, KEYS[0]);
  assert.deepEqual(used(), ["b"]);
  assert.deepEqual([egress.status().assignments[KEYS[0]].exitIp, egress.status().assignments[KEYS[0]].country], ["192.0.2.1", "DE"]);
  assert.throws(() => egress.assign("parallel:k2", "manual", "b"), /another key/);
  assert.throws(() => egress.assign(KEYS[1], "manual", "unknown"), /not found/);
  // Another provider may use the same proxy.
  egress.assign(KEYS[1], "manual", "b");
  assert.equal(egress.status().assignments[KEYS[1]].proxyId, "b");
});

test("without a working proxy the request fails and nothing is sent directly", async () => {
  await assert.rejects(make({ endpoints: () => [dead("x"), dead("y")] }).request(url, post, KEYS[0]), /No proxy could reach provider\.test \(2 tried/);
  await assert.rejects(make({ endpoints: () => [] }).request(url, post, KEYS[0]), /No free proxy/);
  await assert.rejects(make().request(url, post), /belongs to no key/);
  assert.equal(requests.length, 0);
});

test("a proxy that intercepts TLS never sees the key", async () => {
  await assert.rejects(make({ ca: undefined }).request(url, post, KEYS[0]), /TLS through the proxy failed/);
  assert.equal(requests.length, 0);
});

test("plain http and redirects are refused", async () => {
  const egress = make();
  await assert.rejects(egress.request("http://provider.test/", post, KEYS[0]), /only https/);
  respond = (target) => (target === "/moved" ? { status: 200, body: "" } : { status: 302, headers: { location: "https://provider.test/moved" }, body: "" });
  await assert.rejects(egress.request(url, post, KEYS[0]));
  assert.deepEqual(requests.map((request) => request.path), ["/v1/search"]);
});

test("a rate limit reaches the caller and is not retried through another proxy", async () => {
  setPoolEgress(make());
  respond = () => ({ status: 429, headers: { "retry-after": "30" }, body: "slow down" });
  await assert.rejects(withKey("parallel", "k1", () => httpRaw(url, post)), (error: HttpError) => error instanceof HttpError && error.status === 429);
  assert.equal(requests.length, 1);
});

test("everything that cannot use the pool is blocked", async () => {
  blockDirectRequests();
  await assert.rejects(fetch("https://example.com"), /blocked/);
  await assert.rejects(httpRaw(url, post), /not ready/);
  assert.throws(() => getProxyDispatcher("http://proxy.test:1"), /blocked/);
  await assert.rejects(loadPlaywright(), /blocked/);
  await assert.rejects(withHostedMcp("https://mcp.test/mcp", {}, 1000, async () => 1), /blocked/);
});

test("any number of active keys is allowed, each gets its own proxy and is used only through it", async () => {
  const keys = ["parallel:k1", "parallel:k2"];
  assert.equal(accountRule(1), null);
  assert.equal(accountRule(2), null);
  const egress = make({ keys: () => keys });
  setPoolEgress(egress);
  const search = (entries: { id: string; key: string; enabled: boolean }[]) =>
    new SearchRouter({
      getConfig: () => ({ engines: [{ id: "parallel", enabled: true, searchEnabled: true, fetchEnabled: true, keys: entries }], fetchOrder: [], settings: { port: 1, routingMode: "priority" } }) as never,
      usage: { monthKey: () => "2026-12", get: () => ({}), record() {}, recordSuccess() {}, recordError() {} } as never,
      adapters: ADAPTERS,
    }).search({ query: "x" });
  const key = (id: string, enabled = true) => ({ id: `k${id}`, key: `key-${id}`, enabled, baseUrl: "https://provider.test" });
  // No active key is refused; nothing reaches a proxy.
  await assert.rejects(search([]));
  assert.equal(proxies.flatMap((proxy) => proxy.hosts).length, 0);
  // Two active keys are accepted. Each key is balanced across requests, and every request leaves
  // through the proxy of the key that sends it, never through another key's proxy.
  const entries = [key("1"), key("2")];
  await search(entries);
  await search(entries);
  const assignments = egressStatus().assignments;
  assert.ok(assignments["parallel:k1"] && assignments["parallel:k2"]);
  assert.notEqual(assignments["parallel:k1"].proxyId, assignments["parallel:k2"].proxyId);
  const byProxy = Object.fromEntries(requests.map((request) => [request.proxy, request.key]));
  assert.deepEqual(byProxy, {
    [assignments["parallel:k1"].proxyId]: "key-1",
    [assignments["parallel:k2"].proxyId]: "key-2",
  });
  assert.deepEqual(requests.map((request) => request.proxy).sort(), [assignments["parallel:k1"].proxyId, assignments["parallel:k2"].proxyId].sort());
});

test("every active key gets a free proxy until the pool runs out, and released proxies are reused", () => {
  const egress = new PoolEgress({
    endpoints: () => live().slice(0, 2),
    keys: () => ["parallel:k1", "parallel:k2", "parallel:k3"],
    file: path.join(dir, "capacity.json"),
    ca,
  });
  egress.assign("parallel:k1", "auto");
  egress.assign("parallel:k2", "auto");
  const first = egress.status().assignments["parallel:k1"].proxyId;
  const second = egress.status().assignments["parallel:k2"].proxyId;
  assert.notEqual(first, second);
  assert.throws(() => egress.assign("parallel:k3", "auto"), /No free proxy left/);
  egress.release("parallel:k2");
  egress.assign("parallel:k3", "auto");
  assert.equal(egress.status().assignments["parallel:k3"].proxyId, second);
  assert.equal(Object.keys(egress.status().assignments).length, 2);
  setPoolEgress(egress);
  ensureProxy("parallel", "k1");
  const before = egressStatus().assignments["parallel:k1"].proxyId;
  ensureProxy("parallel", "k1");
  assert.equal(egressStatus().assignments["parallel:k1"].proxyId, before);
  unassignProxy("parallel", "k1");
  assert.equal(egressStatus().assignments["parallel:k1"], undefined);
});

test("the proxy limit is per provider: proxies taken by one provider stay free for the others", () => {
  const egress = new PoolEgress({
    endpoints: () => live().slice(0, 2),
    keys: () => ["parallel:k1", "parallel:k2", "parallel:k3", "firecrawl:k1", "firecrawl:k2"],
    file: path.join(dir, "capacity-provider.json"),
    ca,
  });
  egress.assign("parallel:k1", "auto");
  egress.assign("parallel:k2", "auto");
  assert.throws(() => egress.assign("parallel:k3", "auto"), /No free proxy left/);
  egress.assign("firecrawl:k1", "auto");
  egress.assign("firecrawl:k2", "auto");
  const assigned = egress.status().assignments;
  assert.deepEqual(new Set([assigned["parallel:k1"].proxyId, assigned["parallel:k2"].proxyId]), new Set(["a", "b"]));
  assert.deepEqual(new Set([assigned["firecrawl:k1"].proxyId, assigned["firecrawl:k2"].proxyId]), new Set(["a", "b"]));
  // Releasing a proxy frees it only for the provider that held it.
  egress.release("parallel:k2");
  egress.assign("parallel:k3", "auto");
  assert.equal(egress.status().assignments["firecrawl:k1"].proxyId !== undefined, true);
  assert.throws(() => egress.assign("firecrawl:k3", "auto"), /No free proxy left/);
});

test("a restart keeps active bindings and frees proxies of keys that were turned off or removed", () => {
  const file = path.join(dir, "sync.json");
  const first = make({ file, keys: () => ["parallel:k1", "parallel:k2"] });
  first.assign("parallel:k1", "auto");
  first.assign("parallel:k2", "auto");
  const kept = first.status().assignments["parallel:k1"].proxyId;
  const second = make({ file, keys: () => ["parallel:k1"] });
  assert.equal(second.status().assignments["parallel:k1"].proxyId, kept);
  assert.equal(second.status().assignments["parallel:k2"], undefined);
});

test("the mode is explicit", () => {
  assert.equal(poolOnly(), true);
  assert.equal(accountRule(0), "needs a key in proxy pool mode");
  assert.equal(accountRule(5), null);
  process.env.SEARCH2API_EGRESS = "poool";
  assert.throws(poolOnly, /must be/);
  delete process.env.SEARCH2API_EGRESS;
  assert.equal(poolOnly(), false);
  assert.equal(accountRule(0), null);
  assert.equal(egressStatus().mode, "direct");
});
