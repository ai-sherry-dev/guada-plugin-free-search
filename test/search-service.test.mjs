import assert from "node:assert/strict";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

import { createSearchService } from "../src/guada/search-service.js";
import { normalizeConfig } from "../src/guada/config.js";
import { formatSearchResults, formatEngineTests } from "../src/guada/format.js";

function makeDataDir(label) {
  const dir = path.join(os.tmpdir(), `free-search-test-${label}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function makeService(config, engines) {
  const cfg = normalizeConfig(config);
  const logger = { info() {}, warn() {}, error() {}, debug() {} };
  const service = createSearchService({
    getConfig: async () => cfg,
    logger,
    dataDir: makeDataDir("svc"),
    engineOverrides: engines,
  });
  return service;
}

const sources = (n, title = "DeepSeek latest model release news") =>
  Array.from({ length: n }, (_, i) => ({
    title: `${title} ${i + 1}`,
    url: `https://example${i + 1}.com/deepseek-news`,
    snippet: `DeepSeek latest model release details ${i + 1}`,
  }));

test("falls back to the next engine when the preferred one fails", async () => {
  let bingCalls = 0;
  let ddgCalls = 0;
  const service = makeService(
    { provider: "bing", allowedEngines: ["bing", "ddg"], cache: false, keylessFirst: false },
    {
      bing: async () => {
        bingCalls += 1;
        throw new Error("HTTP 429 rate limit");
      },
      ddg: async () => {
        ddgCalls += 1;
        return { sources: sources(2), truncated: false };
      },
    },
  );

  const result = await service.search({ query: "DeepSeek latest model release" });
  assert.equal(result.engine, "ddg");
  assert.equal(result.provider, "ddg");
  assert.equal(result.sources.length, 2);
  assert.equal(bingCalls, 1);
  assert.equal(ddgCalls, 1);
  assert.match(result.content, /Note: bing failed \(transient\)/);
  const text = formatSearchResults(result, { query: "DeepSeek latest model release" });
  assert.match(text, /Search results for "DeepSeek latest model release" via ddg/);
  assert.match(text, /https:\/\/example1\.com\/deepseek-news/);
});

test("throws when every engine fails", async () => {
  const service = makeService(
    { provider: "bing", allowedEngines: ["bing", "ddg"], cache: false, keylessFirst: false },
    {
      bing: async () => {
        throw new Error("HTTP 500 upstream error");
      },
      ddg: async () => {
        throw new Error("network socket hang up");
      },
    },
  );
  await assert.rejects(() => service.search({ query: "something" }), /network socket hang up|HTTP 500/);
});

test("auth failure cools the engine down for later calls", async () => {
  let bingCalls = 0;
  let ddgCalls = 0;
  const service = makeService(
    { provider: "bing", allowedEngines: ["bing", "ddg"], cache: false, keylessFirst: false },
    {
      bing: async () => {
        bingCalls += 1;
        throw new Error("invalid api key (401)");
      },
      ddg: async () => {
        ddgCalls += 1;
        return { sources: sources(2), truncated: false };
      },
    },
  );

  const first = await service.search({ query: "DeepSeek latest model release" });
  assert.equal(first.engine, "ddg");
  assert.equal(bingCalls, 1);

  const second = await service.search({ query: "DeepSeek new release notes" });
  assert.equal(second.engine, "ddg");
  assert.equal(bingCalls, 1, "cooling bing must not be called again");
  assert.equal(ddgCalls, 2);
});

test("identical queries hit the in-memory cache", async () => {
  let ddgCalls = 0;
  const service = makeService(
    { provider: "ddg", allowedEngines: ["ddg"], cache: true, cacheTtl: 5, keylessFirst: false },
    {
      ddg: async () => {
        ddgCalls += 1;
        return { sources: sources(2), truncated: false };
      },
    },
  );

  const first = await service.search({ query: "DeepSeek latest model release" });
  const second = await service.search({ query: "DeepSeek latest model release" });
  assert.equal(ddgCalls, 1);
  assert.equal(second.cache, "hit");
  assert.equal(second.engine, "ddg");
  assert.deepEqual(second.sources, first.sources);
});

test("low-confidence results fall through to the next engine", async () => {
  const service = makeService(
    { provider: "bing", allowedEngines: ["bing", "ddg"], cache: false, keylessFirst: false },
    {
      bing: async () => ({
        sources: [{ title: "Pasta cooking tips", url: "https://cook.example.com/pasta", snippet: "Boil water and add salt." }],
        truncated: false,
      }),
      ddg: async () => ({ sources: sources(2), truncated: false }),
    },
  );

  const result = await service.search({ query: "DeepSeek latest model release" });
  assert.equal(result.engine, "ddg");
  assert.equal(result.sources.every((s) => /deepseek/i.test(s.title)), true);
});

test("explicit unknown engine is rejected", async () => {
  const service = makeService({ provider: "bing", allowedEngines: ["bing"] }, {});
  await assert.rejects(() => service.search({ query: "x", engine: "not-an-engine" }), /unknown engine/);
});

test("search rejects when no engine is available on the chain", async () => {
  const service = makeService({ provider: "bing", allowedEngines: ["metaso"] }, {});
  await assert.rejects(() => service.search({ query: "DeepSeek latest model release" }), /disabled/);
});

test("testEngines returns one row per engine", async () => {
  const service = makeService(
    { provider: "bing", allowedEngines: ["bing", "ddg"], keylessFirst: false },
    {
      bing: async () => ({ sources: sources(2), truncated: false }),
      ddg: async () => {
        throw new Error("unusual traffic captcha");
      },
    },
  );
  const rows = await service.testEngines({ engines: ["bing", "ddg", "nope"] });
  assert.equal(rows.length, 3);
  assert.equal(rows[0].status, "ok");
  assert.equal(rows[1].status, "error");
  assert.equal(rows[1].failureClass, "bot-wall");
  assert.equal(rows[2].status, "error");
  const text = formatEngineTests(rows);
  assert.match(text, /bing: ok/);
  assert.match(text, /ddg: bot-wall/);
});
