/**
 * Pool-only egress (SEARCH2API_EGRESS=pool): every request to a provider leaves through the proxy
 * pool. Each key is bound to one proxy, so the provider always sees the same address for it. Only
 * when that proxy fails does the key get another one, which is then kept.
 *
 * It fails closed. Without a working proxy the request fails; there is no direct fallback, and direct
 * requests from anywhere else in the process are refused.
 *
 * TLS runs end to end to the provider with normal certificate checks, so a proxy sees the host name
 * but neither the API key nor the query. The host name is resolved by the proxy.
 *
 * Every active key gets its own proxy from the pool, automatically and persisted, so the provider
 * always sees the same address for that key. Keys of the same provider never share a proxy, while
 * different providers each choose from the whole pool and may use the same proxy; a request always
 * leaves through the proxy of the key that is actually sending it. A rate limit is never answered by
 * changing the proxy; a proxy only changes when it stops working. Every provider needs at least one
 * active key in this mode.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomInt } from "node:crypto";
import fs from "node:fs";
import tls from "node:tls";
import { Agent, fetch as undiciFetch } from "undici";
import { atomicWriteFile } from "./persistence.js";
import { openTunnel, type UpstreamTarget } from "./proxy/upstream.js";

export interface PoolEndpoint {
  id: string;
  upstream: UpstreamTarget;
}

export interface EgressResponse {
  status: number;
  ok: boolean;
  headers: Headers;
  body: string;
}

/** The proxy a key is bound to. */
export interface Assignment {
  proxyId: string;
  since: string;
  /** Why the key has this proxy: chosen automatically, by hand, or after another one failed. */
  reason: "auto" | "manual" | "failover";
  exitIp?: string;
  country?: string;
}

export interface EgressStatus {
  mode: "direct" | "pool";
  total: number;
  /** Proxies resting after a connection failure. */
  paused: string[];
  /** By key: "<provider>:<key id>". */
  assignments: Record<string, Assignment>;
}

interface EgressOptions {
  endpoints(): PoolEndpoint[];
  /** The active keys ("<provider>:<key id>"); the proxies of inactive keys become free again. */
  keys(): string[];
  /** Where the assignments are kept, so that a restart does not change an address. */
  file: string;
  /** Looks up the address a proxy is seen with. */
  lookup?(endpoint: PoolEndpoint): Promise<{ ip?: string; country?: string }>;
  onTraffic?(id: string, traffic: { up: number; down: number; failed: boolean }): void;
  now?(): number;
  /** For tests: trust the certificate of a local server. */
  ca?: string;
}

const CONNECT_TIMEOUT_MS = 6_000;
const MAX_PROXIES_PER_REQUEST = 4;
const PAUSE_MS = 60_000;
const MAX_PAUSE_MS = 30 * 60_000;

const keyScope = new AsyncLocalStorage<string>();

/** Runs the requests of one key; in pool mode a request outside of this has no proxy and is refused. */
export function withKey<T>(engineId: string, keyId: string, run: () => T): T {
  return keyScope.run(`${engineId}:${keyId}`, run);
}

/** The tunnel or its TLS handshake failed, so the request was never sent and may use another proxy. */
class TunnelError extends Error {}

/** The provider part of a "<provider>:<key id>" key. */
function providerOf(key: string): string {
  const colon = key.indexOf(":");
  return colon === -1 ? key : key.slice(0, colon);
}

export function poolOnly(): boolean {
  const mode = process.env.SEARCH2API_EGRESS?.trim() || "direct";
  if (mode !== "direct" && mode !== "pool") throw new Error(`SEARCH2API_EGRESS must be "direct" or "pool"`);
  return mode === "pool";
}

export function assertDirectAllowed(what: string): void {
  if (poolOnly()) throw new Error(`${what} cannot use the proxy pool and is blocked by SEARCH2API_EGRESS=pool`);
}

/** Why a provider with this many active keys may not be used in pool mode, or null. */
export function accountRule(activeKeys: number): string | null {
  if (!poolOnly() || activeKeys > 0) return null;
  return "needs a key in proxy pool mode";
}

export class PoolEgress {
  private readonly health = new Map<string, { failures: number; until: number }>();
  private assignments: Record<string, Assignment> = {};

  constructor(private readonly options: EgressOptions) {
    if (fs.existsSync(options.file)) this.assignments = JSON.parse(fs.readFileSync(options.file, "utf8")).assignments ?? {};
    this.sync();
  }

  /** Drops bindings of keys that are no longer active, so their proxies are free again. */
  sync(activeKeys: string[] = this.options.keys()): void {
    const active = new Set(activeKeys);
    let changed = false;
    for (const key of Object.keys(this.assignments)) {
      if (!active.has(key)) {
        delete this.assignments[key];
        changed = true;
      }
    }
    if (changed) this.save();
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private paused(id: string): number {
    const until = this.health.get(id)?.until ?? 0;
    return until > this.now() ? until : 0;
  }

  private save(): void {
    atomicWriteFile(this.options.file, `${JSON.stringify({ assignments: this.assignments }, null, 2)}\n`);
  }

  /** Binds a key to a proxy: the given one, or a random ready one that no other key of the same provider uses. */
  assign(key: string, reason: Assignment["reason"], proxyId?: string, avoid = new Set<string>()): PoolEndpoint {
    const provider = providerOf(key);
    const taken = new Set(
      Object.entries(this.assignments).flatMap(([other, { proxyId: id }]) => (other === key || providerOf(other) !== provider ? [] : [id])),
    );
    const endpoints = this.options.endpoints();
    let choice = endpoints.filter((endpoint) => (proxyId ? endpoint.id === proxyId : !avoid.has(endpoint.id) && !taken.has(endpoint.id)));
    if (proxyId && taken.has(proxyId)) throw new Error("This proxy already belongs to another key of this provider");
    if (!proxyId) {
      const ready = choice.filter((endpoint) => !this.paused(endpoint.id));
      if (ready.length) choice = ready;
      else choice.sort((a, b) => this.paused(a.id) - this.paused(b.id)).splice(1);
    }
    if (!choice.length) throw new Error(proxyId ? "Proxy not found or turned off" : "No free proxy left in the pool (every key of this provider needs its own proxy)");
    const endpoint = choice[randomInt(choice.length)];
    const assignment: Assignment = { proxyId: endpoint.id, since: new Date(this.now()).toISOString(), reason };
    this.assignments[key] = assignment;
    this.save();
    void this.options
      .lookup?.(endpoint)
      .then(({ ip, country }) => {
        if (this.assignments[key] !== assignment) return;
        Object.assign(assignment, { exitIp: ip, country });
        this.save();
      })
      .catch(() => {});
    return endpoint;
  }

  /** Whether the key has a binding to a proxy that still exists and is turned on. */
  has(key: string): boolean {
    return Boolean(this.assigned(key));
  }

  /** Hands the proxy of one binding to another, so the provider keeps seeing the same address. */
  move(from: string, to: string): void {
    const assignment = this.assignments[from];
    if (!assignment) return;
    delete this.assignments[from];
    this.assignments[to] = assignment;
    this.save();
  }

  /** Frees the proxy of a key, for example when the key is deleted or turned off. */
  release(key: string): void {
    if (!this.assignments[key]) return;
    delete this.assignments[key];
    this.save();
  }

  private assigned(key: string): PoolEndpoint | undefined {
    const id = this.assignments[key]?.proxyId;
    return id ? this.options.endpoints().find((endpoint) => endpoint.id === id) : undefined;
  }

  async request(url: string, init: RequestInit, key = keyScope.getStore()): Promise<EgressResponse> {
    if (new URL(url).protocol !== "https:") throw new Error("Proxy pool mode sends only https requests");
    if (!key) throw new Error("This request belongs to no key and has no proxy");
    const failed = new Set<string>();
    let reason = "";
    let repeated = false;
    while (failed.size < MAX_PROXIES_PER_REQUEST) {
      init.signal?.throwIfAborted();
      let endpoint = this.assigned(key);
      if (!endpoint || failed.has(endpoint.id)) {
        try {
          endpoint = this.assign(key, this.assignments[key] ? "failover" : "auto", undefined, failed);
        } catch (error) {
          reason ||= (error as Error).message;
          break;
        }
      }
      try {
        const response = await this.send(endpoint, url, init);
        this.health.delete(endpoint.id);
        return response;
      } catch (error) {
        const failure = error instanceof TunnelError ? error : (error as { cause?: unknown }).cause;
        if (init.signal?.aborted || !(failure instanceof TunnelError)) throw error;
        reason = failure.message;
        // A single hiccup must not change the address of the key.
        if (!repeated) {
          repeated = true;
          continue;
        }
        failed.add(endpoint.id);
        const failures = (this.health.get(endpoint.id)?.failures ?? 0) + 1;
        this.health.set(endpoint.id, { failures, until: this.now() + Math.min(PAUSE_MS * 2 ** (failures - 1), MAX_PAUSE_MS) });
      }
    }
    throw new Error(`No proxy could reach ${new URL(url).host} (${failed.size} tried, last: ${reason}). Nothing was sent directly.`);
  }

  private async send(endpoint: PoolEndpoint, url: string, init: RequestInit): Promise<EgressResponse> {
    let socket: tls.TLSSocket | undefined;
    // One connection per request, so no idle connection outlives a change of the proxy.
    const agent = new Agent({
      connections: 1,
      connect: (target, callback) => {
        this.connect(endpoint.upstream, target.hostname, Number(target.port) || 443).then(
          (connected) => callback(null, (socket = connected)),
          (error: Error) => callback(new TunnelError(error.message), null),
        );
      },
    });
    let failed = true;
    try {
      // A redirect could carry the key to another host.
      const response = await undiciFetch(url, { ...init, redirect: "error", dispatcher: agent } as never);
      const body = await response.text();
      failed = false;
      return { status: response.status, ok: response.ok, headers: response.headers as unknown as Headers, body };
    } finally {
      this.options.onTraffic?.(endpoint.id, { up: socket?.bytesWritten ?? 0, down: socket?.bytesRead ?? 0, failed });
      void agent.destroy().catch(() => {});
    }
  }

  private async connect(upstream: UpstreamTarget, host: string, port: number): Promise<tls.TLSSocket> {
    const tunnel = await openTunnel(upstream, host, port, undefined, CONNECT_TIMEOUT_MS);
    if (tunnel.rest.length) tunnel.socket.unshift(tunnel.rest);
    const socket = tls.connect({
      socket: tunnel.socket,
      servername: host,
      ALPNProtocols: ["http/1.1"],
      rejectUnauthorized: true,
      ...(this.options.ca ? { ca: this.options.ca } : {}),
    });
    return new Promise((resolve, reject) => {
      const fail = (error: Error) => {
        clearTimeout(timer);
        tunnel.socket.destroy();
        reject(new Error(`TLS through the proxy failed: ${(error as NodeJS.ErrnoException).code ?? error.message}`));
      };
      const timer = setTimeout(() => fail(new Error("timeout")), CONNECT_TIMEOUT_MS);
      socket.once("error", fail);
      socket.once("secureConnect", () => {
        clearTimeout(timer);
        socket.off("error", fail);
        resolve(socket);
      });
    });
  }

  status(): EgressStatus {
    const ids = this.options.endpoints().map((endpoint) => endpoint.id);
    return { mode: "pool", total: ids.length, paused: ids.filter((id) => this.paused(id)), assignments: this.assignments };
  }
}

let current: PoolEgress | null = null;

export function setPoolEgress(egress: PoolEgress | null): void {
  current = egress;
}

export function egressStatus(): EgressStatus {
  return current && poolOnly() ? current.status() : { mode: "direct", total: 0, paused: [], assignments: {} };
}

/** Binds a key to the given proxy, or to a free one that no other key of the same provider uses. */
export function assignProxy(engineId: string, keyId: string, proxyId?: string): void {
  if (!current) throw new Error("Proxy pool mode is off");
  current.assign(`${engineId}:${keyId}`, proxyId ? "manual" : "auto", proxyId);
}

/** Gives a key its own free proxy, unless it already has one. */
export function ensureProxy(engineId: string, keyId: string): void {
  if (!current) throw new Error("Proxy pool mode is off");
  const key = `${engineId}:${keyId}`;
  if (!current.has(key)) current.assign(key, "auto");
}

export function moveProxy(engineId: string, fromKeyId: string, toKeyId: string): void {
  current?.move(`${engineId}:${fromKeyId}`, `${engineId}:${toKeyId}`);
}

/** Frees the proxy of a key when the key is removed, so another key can use it. */
export function unassignProxy(engineId: string, keyId: string): void {
  current?.release(`${engineId}:${keyId}`);
}

export function poolRequest(url: string, init: RequestInit): Promise<EgressResponse> {
  if (!current) throw new Error("The proxy pool is not ready");
  return current.request(url, init);
}

/** Second line of defence: code that bypasses poolRequest() must not reach the network. */
export function blockDirectRequests(): void {
  globalThis.fetch = async () => {
    throw new Error("Direct requests are blocked by SEARCH2API_EGRESS=pool");
  };
}
