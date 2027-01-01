import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import { EXA } from "../src/engines/exa.js";
import { FIRECRAWL } from "../src/engines/firecrawl.js";
import { PARALLEL } from "../src/engines/parallel.js";

const originalFetch = globalThis.fetch;
let calls: { url: string; body: any }[] = [];

beforeEach(() => {
  calls = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, body });
    if (url === "https://api.exa.ai/search") {
      return Response.json({ results: [{ title: "T", url: "https://a.example", highlights: ["relevant one", "relevant two"] }] });
    }
    if (url.endsWith("/v1/search")) {
      return Response.json({ results: [] });
    }
    if (url === "https://api.exa.ai/contents") {
      return Response.json({ results: [{ text: "full page text" }] });
    }
    if (url === "https://api.firecrawl.dev/v2/scrape") {
      return Response.json({ success: true, data: { markdown: "# page" } });
    }
    return Response.json({}, { status: 404 });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const ctx = () => ({
  keys: [{ id: "k1", key: "key", enabled: true }],
  signal: AbortSignal.timeout(10_000),
});

test("Exa search keeps auto mode and uses highlights as the snippet", async () => {
  const out = await EXA.search!({ query: "q", numResults: 3 }, ctx());
  assert.equal(out.items[0].snippet, "relevant one … relevant two");
  const body = calls.find((call) => call.url === "https://api.exa.ai/search")!.body;
  assert.equal(body.type, "auto");
  assert.deepEqual(body.contents, { highlights: true });
});

test("Exa fetch asks for fresh standard text without a character limit", async () => {
  assert.equal(await EXA.fetchUrl!({ url: "https://example.com" }, ctx()), "full page text");
  const body = calls.find((call) => call.url === "https://api.exa.ai/contents")!.body;
  assert.deepEqual(body.urls, ["https://example.com"]);
  assert.deepEqual(body.text, { verbosity: "standard" });
  assert.equal(body.maxAgeHours, 0);
  assert.equal(body.livecrawlTimeout, 15_000);
  assert.equal(body.text.maxCharacters, undefined);
});

test("Firecrawl fetch scrapes fresh Markdown without a location by default", async () => {
  assert.equal(await FIRECRAWL.fetchUrl!({ url: "https://example.com" }, ctx()), "# page");
  const body = calls.find((call) => call.url === "https://api.firecrawl.dev/v2/scrape")!.body;
  assert.deepEqual(body.formats, ["markdown"]);
  assert.equal(body.onlyMainContent, true);
  assert.equal(body.maxAge, 0);
  assert.equal(body.timeout, 120_000);
  assert.equal(body.location, undefined);
});

test("Firecrawl fetch uses DE automatically for .de domains and honors an explicit location", async () => {
  await FIRECRAWL.fetchUrl!({ url: "https://shop.example.de/p" }, ctx());
  assert.deepEqual(calls.at(-1)!.body.location, { country: "DE" });
  await FIRECRAWL.fetchUrl!({ url: "https://shop.example.de/p", location: "at" }, ctx());
  assert.deepEqual(calls.at(-1)!.body.location, { country: "AT" });
  await FIRECRAWL.fetchUrl!({ url: "https://shop.example.com/p", location: "DE" }, ctx());
  assert.deepEqual(calls.at(-1)!.body.location, { country: "DE" });
});

test("Parallel takes date-filtered searches unless the window ends in the past", async () => {
  assert.equal(PARALLEL.supportsSearchTime!({ query: "q", startDate: "2026-01-01" }, ctx()), true);
  assert.equal(PARALLEL.supportsSearchTime!({ query: "q", startDate: "2026-01-01", endDate: "2026-02-01" }, ctx()), false);
  assert.equal(PARALLEL.supportsSearchTime!({ query: "q", endDate: "2099-01-01" }, ctx()), false);
  await PARALLEL.search!({ query: "q", startDate: "2026-01-01" }, ctx());
  const body = calls.find((call) => call.url.endsWith("/v1/search"))!.body;
  assert.deepEqual(body.advanced_settings.source_policy, { after_date: "2026-01-01" });
});
