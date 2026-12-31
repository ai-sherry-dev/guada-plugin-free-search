import assert from "node:assert/strict";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { createRequire } from "node:module";

import { normalizeConfig } from "../src/guada/config.js";
import {
  buildEngineStatuses,
  defaultTestableEngines,
  isEngineConfigured,
  promptText,
  redactConfigForUi,
} from "../src/guada/status.js";
import { createLocalCommands } from "../src/guada/commands.js";
import { createExtraService, parseSubQuestions } from "../src/guada/extra-service.js";

const require = createRequire(import.meta.url);

function makeDataDir(label) {
  const dir = path.join(os.tmpdir(), `free-search-p3-${label}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const logger = { info() {}, warn() {}, error() {}, debug() {} };

test("status: engine readiness, badges and redaction", () => {
  const cfg = normalizeConfig({ provider: "bing", tavilyApiKey: "tvly-secret-key", braveApiKey: "brave-secret" });
  assert.equal(isEngineConfigured(cfg, "bing"), true);
  assert.equal(isEngineConfigured(cfg, "tavily"), true);
  assert.equal(isEngineConfigured(cfg, "brave"), true);
  assert.equal(isEngineConfigured(cfg, "serper"), false);

  const statuses = buildEngineStatuses(cfg, {});
  const bing = statuses.find((e) => e.id === "bing");
  assert.equal(bing.group, "builtin");
  assert.equal(bing.onChain, true);
  assert.equal(bing.preferred, true);
  assert.equal(bing.keyless, true);
  const brave = statuses.find((e) => e.id === "brave");
  assert.equal(brave.group, "extension");
  assert.equal(brave.configured, true);
  assert.equal(brave.keyKind, "required");
  const openai = statuses.find((e) => e.id === "openai");
  assert.equal(openai.explicitOnly, true);
  assert.equal(openai.onChain, false);

  const cooling = buildEngineStatuses(cfg, {
    cooldowns: {
      isCooling: (id) => id === "ddg",
      remaining: () => 12345,
      isSession: () => false,
      reasonFor: () => "HTTP 429",
    },
  }).find((e) => e.id === "ddg");
  assert.equal(cooling.cooling.remainingMs, 12345);
  assert.equal(cooling.cooling.reason, "HTTP 429");

  const safe = redactConfigForUi(cfg);
  assert.equal(safe.tavilyApiKey, undefined);
  assert.equal(safe.braveApiKey, undefined);
  assert.equal(safe.provider, "bing");
  assert.ok(safe.configuredSecrets.includes("tavilyApiKey"));
  assert.ok(safe.configuredSecrets.includes("braveApiKey"));
  assert.equal(JSON.stringify(safe).includes("secret"), false);

  const testable = defaultTestableEngines(cfg, 8);
  assert.ok(testable.includes("bing"));
  assert.ok(testable.includes("tavily"));
  assert.ok(!testable.includes("serper"));
  assert.ok(testable.length <= 8);

  const promptZh = promptText({ ...cfg, promptLanguage: "zh" });
  assert.match(promptZh, /free_search_extra/);
  assert.match(promptZh, /deep_research/);
  assert.match(promptZh, /parallel_fetch/);
});

test("local commands: /free-search-engine info + switch + validation", async () => {
  const store = { provider: "auto" };
  const storage = { setValue: async (key, value) => { store[key] = value; } };
  const commands = createLocalCommands({
    storage,
    getConfig: async () => normalizeConfig(store),
    searchService: { testEngines: async () => [] },
  });
  assert.deepEqual(commands.map((c) => c.name), ["free-search-engine", "free-search-test"]);
  const engineCmd = commands[0];

  const info = await engineCmd.handler({ args: "" });
  assert.match(info.text, /当前引擎：auto/);
  assert.match(info.text, /free-search-engine/);
  assert.ok(info.text.includes("bing"));

  const changed = await engineCmd.handler({ args: "ddg" });
  assert.equal(changed.data.ok, true);
  assert.equal(store.provider, "ddg");
  assert.match(changed.text, /ddg/);

  const bad = await engineCmd.handler({ args: "not-an-engine" });
  assert.equal(bad.data.ok, false);
  assert.match(bad.text, /未知引擎/);
});

test("local commands: /free-search-test runs selected engines", async () => {
  let seen = null;
  const commands = createLocalCommands({
    storage: { setValue: async () => {} },
    getConfig: async () => normalizeConfig({}),
    searchService: {
      testEngines: async (args) => {
        seen = args;
        return [{ engine: args.engines[0], status: "ok", results: 2 }];
      },
    },
  });
  const testCmd = commands[1];
  const res = await testCmd.handler({ args: "bing, ddg" });
  assert.deepEqual(seen.engines, ["bing", "ddg"]);
  assert.match(res.text, /bing: ok \(2 results\)/);
  const bad = await testCmd.handler({ args: "nope" });
  assert.equal(bad.data.ok, false);
  assert.match(bad.text, /未知引擎/);
});

test("parseSubQuestions tolerates fences, prose and object entries", () => {
  assert.deepEqual(parseSubQuestions('```json\n["a", "b"]\n```'), ["a", "b"]);
  assert.deepEqual(parseSubQuestions('Here you go: ["a", " b ", "a"]'), ["a", "b"]);
  assert.deepEqual(parseSubQuestions('[{"query":"x"},{"question":"y"}]'), ["x", "y"]);
  assert.deepEqual(parseSubQuestions("not json at all"), []);
  assert.deepEqual(parseSubQuestions("", 5), []);
});

test("deep_research plans, gathers, synthesizes and saves the report", async () => {
  const dataDir = makeDataDir("deep");
  const calls = [];
  const complete = async (options) => {
    calls.push(options);
    if (calls.length === 1) {
      return { text: '```json\n["DeepSeek 最新模型", "DeepSeek 发布 评测"]\n```', model: "stub-model" };
    }
    return { text: "# 报告\n\n结论如下 [1]。", model: "stub-model" };
  };
  const extra = createExtraService({
    getConfig: async () => normalizeConfig({ lang: "zh" }),
    logger,
    dataDir,
    complete,
    searchService: {
      searchMulti: async (request) => ({
        engines: ["bing"],
        sources: [
          {
            title: `源 ${request.query}`,
            url: `https://example.com/${encodeURIComponent(request.query)}`,
            snippet: "snippet",
          },
        ],
        errors: [],
      }),
    },
    fetchService: {
      fetchRaw: async (url) => ({ url, statusCode: 200, content: "正文内容 ".repeat(200) }),
    },
  });

  const result = await extra.deepResearch({ query: "DeepSeek 最新动态", depth: 2 });
  assert.equal(calls.length, 2);
  assert.deepEqual(result.subQuestions, ["DeepSeek 最新模型", "DeepSeek 发布 评测"]);
  assert.equal(result.synthesized, true);
  assert.equal(result.report, "# 报告\n\n结论如下 [1]。");
  assert.equal(result.model, "stub-model");
  assert.ok(result.sources.length >= 2);
  assert.ok(result.savedPath && fs.existsSync(result.savedPath), "report file must be written");
  const saved = fs.readFileSync(result.savedPath, "utf8");
  assert.match(saved, /# 报告/);
  assert.match(saved, /DeepSeek 最新动态/);
  assert.match(calls[1].prompt, /来源列表/);
});

test("deep_research degrades to evidence pack when the host LLM fails", async () => {
  const dataDir = makeDataDir("deep-fallback");
  const extra = createExtraService({
    getConfig: async () => normalizeConfig({ lang: "en" }),
    logger,
    dataDir,
    complete: async () => {
      throw new Error("no model configured");
    },
    searchService: {
      searchMulti: async () => ({
        engines: ["bing"],
        sources: [{ title: "Source", url: "https://example.com/s", snippet: "snip" }],
        errors: [],
      }),
    },
    fetchService: {
      fetchRaw: async (url) => ({ url, statusCode: 200, content: "Content body about DeepSeek ".repeat(60) }),
    },
  });
  const result = await extra.deepResearch({ query: "DeepSeek news", depth: 1 });
  assert.equal(result.synthesized, false);
  assert.match(result.report, /# Research: DeepSeek news/);
  assert.ok(result.notes.some((note) => /planner unavailable/.test(note)));
  assert.ok(result.notes.some((note) => /synthesis unavailable/.test(note)));
  assert.ok(result.savedPath && fs.existsSync(result.savedPath));
});

test("parallel_fetch validates URLs and delegates to Parallel", async () => {
  let called = null;
  const extra = createExtraService({
    getConfig: async () => normalizeConfig({ parallelApiKey: "pk-test", blockedDomains: ["blocked.example.com"] }),
    logger,
    dataDir: makeDataDir("parallel"),
    validateUrl: async () => true,
    parallelCall: async (url, key) => {
      called = { url, key };
      return "x".repeat(25000);
    },
  });
  await assert.rejects(() => extra.parallelFetch({}), /url is required/);
  await assert.rejects(() => extra.parallelFetch({ url: "ftp://example.com/a" }), /only http/);
  await assert.rejects(() => extra.parallelFetch({ url: "https://user:pass@example.com/a" }), /credentials/);
  await assert.rejects(() => extra.parallelFetch({ url: "https://example.com/a?sig=1" }), /query strings/);
  await assert.rejects(() => extra.parallelFetch({ url: "https://blocked.example.com/page" }), /blocked domain/);

  const ok = await extra.parallelFetch({ url: "https://example.com/page#frag" });
  assert.equal(called.url, "https://example.com/page");
  assert.equal(called.key, "pk-test");
  assert.equal(ok.text.length, 20000);
  assert.equal(ok.truncated, true);
  assert.equal(ok.keyed, true);
});

test("built bundle registers commands, RPC handlers, settings slot and new modes", async () => {
  const mod = require("../index.js");
  const PluginClass = mod.default || mod.FreeSearchPlugin || mod;
  const plugin = new PluginClass();

  const registry = { commands: [], rpcs: {}, slots: [], tools: [] };
  const saved = {};
  // v6（apply(ctx)）最小上下文：storage / llm / tools / prompts / commands / rpc / slots
  const ctx = {
    storage: {
      dataDir: os.tmpdir(),
      getData: async () => ({ provider: "bing", tavilyApiKey: "secret-key-value", lang: "zh", promptLanguage: "zh" }),
      setValue: async (key, value) => {
        saved[key] = value;
      },
    },
    llm: {
      listModels: async () => [{ id: "stub-model" }],
      complete: async () => ({ text: "[]", model: "stub-model" }),
    },
    tools: {
      registerKit: (def) => {
        def.onLoad({ registerTool: (tool) => registry.tools.push(tool) });
        return {};
      },
    },
    prompts: { registerSection: () => {} },
    commands: { registerLocal: (command) => registry.commands.push(command) },
    rpc: { register: (methods) => Object.assign(registry.rpcs, methods) },
    slots: { register: (slot) => registry.slots.push(slot) },
  };

  await plugin.apply(ctx);
  assert.deepEqual(registry.commands.map((c) => c.name), ["free-search-engine", "free-search-test"]);
  assert.deepEqual(Object.keys(registry.rpcs).sort(), ["clear_cache", "get_status", "set_provider", "test_engines"]);
  assert.equal(registry.slots.length, 1);
  assert.equal(registry.slots[0].name, "settings");
  assert.equal(registry.slots[0].component, "SettingsPage");
  assert.equal(registry.slots[0].meta.label, "免费网络搜索");

  const status = await registry.rpcs.get_status();
  assert.equal(status.version, "0.3.1");
  assert.equal(status.config.provider, "bing");
  assert.equal(status.config.tavilyApiKey, undefined);
  assert.ok(status.config.configuredSecrets.includes("tavilyApiKey"));
  assert.ok(Array.isArray(status.engines) && status.engines.some((e) => e.id === "bing"));
  assert.match(status.prompt, /free_search_extra/);
  assert.ok(Array.isArray(status.providers) && status.providers.includes("multi"));

  const set = await registry.rpcs.set_provider({ provider: "ddg" });
  assert.equal(set.ok, true);
  assert.equal(saved.provider, "ddg");
  await assert.rejects(() => registry.rpcs.set_provider({ provider: "not-real" }), /unknown provider/);

  const extraTool = registry.tools.find((t) => t.name === "free_search_extra");
  const extraSchema = extraTool.inputSchema;
  assert.equal(extraSchema.safeParse({ mode: "deep_research", query: "x" }).success, true);
  assert.equal(extraSchema.safeParse({ mode: "parallel_fetch", url: "https://example.com" }).success, true);
  assert.equal(extraSchema.safeParse({ mode: "nope" }).success, false);

  // extra tool dispatch → deep_research & parallel_fetch formatters
  plugin.extraService = {
    deepResearch: async (args) => ({
      question: args.query,
      subQuestions: ["a"],
      report: "# Report body",
      sources: [{ title: "S", url: "https://example.com/s" }],
      documents: [],
      notes: [],
      synthesized: true,
      model: "stub",
      savedPath: "/tmp/report.md",
    }),
    parallelFetch: async (args) => ({ url: args.url, text: "page text", truncated: false }),
  };
  const deepOut = await extraTool.execute({ mode: "deep_research", query: "DeepSeek news", depth: 2 }, {}, undefined);
  assert.match(deepOut, /# Deep Research: DeepSeek news/);
  assert.match(deepOut, /# Report body/);
  assert.match(deepOut, /report saved to: \/tmp\/report\.md/);
  const parallelOut = await extraTool.execute({ mode: "parallel_fetch", url: "https://example.com/page" }, {}, undefined);
  assert.match(parallelOut, /Parallel fetch https:\/\/example\.com\/page/);
  assert.match(parallelOut, /page text/);
});
