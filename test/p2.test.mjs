import assert from "node:assert/strict";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

import { createSearchService } from "../src/guada/search-service.js";
import { createExtraService } from "../src/guada/extra-service.js";
import { createPageCache } from "../src/guada/cache-store.js";
import { normalizeConfig } from "../src/guada/config.js";

function makeDataDir(label) {
  const dir = path.join(os.tmpdir(), `free-search-p2-${label}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function makeService(config, engines) {
  const cfg = normalizeConfig(config);
  const logger = { info() {}, warn() {}, error() {}, debug() {} };
  return createSearchService({
    getConfig: async () => cfg,
    logger,
    dataDir: makeDataDir("svc"),
    engineOverrides: engines,
  });
}

const sharedHit = (title = "Shared result") => ({
  title,
  url: "https://shared.example.com/page",
  snippet: "shared snippet",
});
const uniqueHit = (host, title) => ({ title, url: `https://${host}.example.com/page`, snippet: `${title} snippet` });

test("searchMulti merges duplicate URLs from parallel engines", async () => {
  const service = makeService(
    { allowedEngines: ["bing", "ddg"], zhPool: ["bing", "ddg"], cache: false, keylessFirst: false },
    {
      bing: async () => ({
        sources: [sharedHit("Shared from bing"), uniqueHit("bing-only", "Bing only result")],
        truncated: false,
      }),
      ddg: async () => ({
        sources: [sharedHit("Shared from ddg"), uniqueHit("ddg-only", "DDG only result")],
        truncated: false,
      }),
    },
  );

  const result = await service.searchMulti({ query: "deepseek latest news", engines: ["bing", "ddg"], maxResults: 5 });
  assert.deepEqual(result.engines, ["bing", "ddg"]);
  assert.equal(result.errors.length, 0);
  const shared = result.sources.find((s) => s.url === "https://shared.example.com/page");
  assert.ok(shared, "shared url must be merged into one row");
  assert.deepEqual([...shared.engines].sort(), ["bing", "ddg"]);
  assert.equal(result.sources.length, 3);
  assert.ok(result.sources.some((s) => s.url.includes("bing-only")));
  assert.ok(result.sources.some((s) => s.url.includes("ddg-only")));
});

test("searchMulti keeps working when one engine fails and reports the error", async () => {
  const service = makeService(
    { allowedEngines: ["bing", "ddg", "exa"], cache: false, keylessFirst: false },
    {
      bing: async () => ({ sources: [uniqueHit("bing-only", "Bing only result")], truncated: false }),
      ddg: async () => {
        throw new Error("unusual traffic captcha");
      },
      exa: async () => ({ sources: [uniqueHit("exa-only", "Exa only result")], truncated: false }),
    },
  );
  const result = await service.searchMulti({ query: "test", engines: ["bing", "ddg", "exa"], maxResults: 5 });
  assert.equal(result.sources.length, 2);
  assert.match(result.errors.join(" "), /ddg/);
  assert.deepEqual(result.engines.sort(), ["bing", "exa"]);
});

test("provider=multi merges the language pool concurrently", async () => {
  const service = makeService(
    {
      provider: "multi",
      allowedEngines: ["bing", "ddg"],
      zhPool: ["bing", "ddg"],
      multiMaxEngines: 2,
      cache: false,
      keylessFirst: false,
    },
    {
      bing: async () => ({ sources: [sharedHit(), uniqueHit("bing-only", "Bing only result")], truncated: false }),
      ddg: async () => ({ sources: [sharedHit(), uniqueHit("ddg-only", "DDG only result")], truncated: false }),
    },
  );
  const result = await service.search({ query: "深度求索 最新消息" });
  assert.equal(result.engine, "multi");
  assert.equal(result.provider, "multi_search");
  assert.equal(result.sources.length, 3);
  assert.deepEqual([...result.engines].sort(), ["bing", "ddg"]);
});

test("extension engine without API key is skipped with a clear message", async () => {
  const saved = process.env.BRAVE_API_KEY;
  delete process.env.BRAVE_API_KEY;
  try {
    const service = makeService(
      { provider: "brave", allowedEngines: ["brave"], chainEnabled: ["brave"], cache: false },
      {},
    );
    await assert.rejects(() => service.search({ query: "test query" }), /BRAVE_API_KEY/);
  } finally {
    if (saved !== undefined) process.env.BRAVE_API_KEY = saved;
  }
});

test("extra service input validation is offline", async () => {
  const dataDir = makeDataDir("extra");
  const extra = createExtraService({
    getConfig: async () => normalizeConfig({}),
    dataDir,
    searchService: { searchMulti: async () => ({ engines: ["bing"], sources: [], errors: [] }) },
    fetchService: { fetchRaw: async (url) => ({ url, statusCode: 200, content: "x".repeat(3000) }) },
  });
  await assert.rejects(() => extra.domainSearch({ query: "x" }), /engine is required/);
  await assert.rejects(() => extra.domainSearch({ query: "x", engine: "nope" }), /unknown domain engine/);
  await assert.rejects(() => extra.platformSearch({ query: "x" }), /platform is required/);
  await assert.rejects(() => extra.platformSearch({ query: "x", platform: "nope" }), /unknown platform/);
  await assert.rejects(() => extra.weather({}), /location is required/);
  await assert.rejects(() => extra.research({}), /query is required/);
  await assert.rejects(() => extra.cacheSearch({}), /query is required/);
});

test("research searches, fetches documents, trims by depth and records quality", async () => {
  const dataDir = makeDataDir("research");
  let fetched = 0;
  const extra = createExtraService({
    getConfig: async () => normalizeConfig({}),
    dataDir,
    searchService: {
      searchMulti: async () => ({
        engines: ["bing", "ddg"],
        sources: [
          { title: "Source A", url: "https://a.example.com/doc", snippet: "DeepSeek latest release" },
          { title: "Source B", url: "https://b.example.com/doc", snippet: "DeepSeek latest release notes" },
          { title: "Source C", url: "https://c.example.com/doc", snippet: "DeepSeek latest release detail" },
        ],
        errors: [],
      }),
    },
    fetchService: {
      fetchRaw: async (url) => {
        fetched += 1;
        return { url, statusCode: 200, content: `DeepSeek latest release content for ${url} `.repeat(120) };
      },
    },
  });

  const value = await extra.research({ query: "DeepSeek latest release", depth: 1 });
  assert.equal(value.question, "DeepSeek latest release");
  assert.equal(fetched, 2); // maxDocuments = 1 + depth
  assert.equal(value.documents.length, 2);
  assert.equal(value.documents[0].truncated, true); // per-document cap at depth 1 = 2100 chars
  assert.equal(value.documents[0].content.length, 2100);
  assert.ok(value.quality && typeof value.quality.level === "string");
  assert.ok(value.estimatedTokens > 0);
  const cached = await extra.cacheSearch({ query: "DeepSeek latest release" });
  assert.equal(Array.isArray(cached.hits), true);
});

test("page cache stores and searches fetched pages", () => {
  const dataDir = makeDataDir("cache");
  const cache = createPageCache(dataDir);
  if (!cache.available()) return; // node:sqlite unavailable in this runtime → no-op fallback
  cache.put("https://example.com/a", "DeepSeek page", "DeepSeek released a new model today.");
  const hits = cache.search("new model", 5);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].url, "https://example.com/a");
  assert.match(hits[0].excerpt, /new model/);
  const fresh = cache.getFresh("https://example.com/a", 60_000);
  assert.ok(fresh);
  assert.equal(fresh.title, "DeepSeek page");
});

test("fetchHtmlWithRetry respects an already-aborted signal without retrying", async () => {
  const { fetchHtmlWithRetry } = await import("../src/upstream/engines/shared.js");
  const controller = new AbortController();
  controller.abort(new Error("budget exhausted"));
  const startedAt = Date.now();
  await assert.rejects(
    () => fetchHtmlWithRetry("https://example.invalid/search", controller.signal),
    /budget exhausted|aborted/i,
  );
  assert.ok(Date.now() - startedAt < 1000, "aborted signal must fail immediately, not retry 3x");
});
