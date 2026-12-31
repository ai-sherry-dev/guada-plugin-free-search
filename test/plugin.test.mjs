import assert from "node:assert/strict";
import test from "node:test";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

test("built bundle registers the plugin with the GuaDa plugin API", async () => {
  const mod = require("../index.js");
  const PluginClass = mod.default || mod.FreeSearchPlugin || mod;
  assert.equal(typeof PluginClass, "function");

  const plugin = new PluginClass();
  assert.equal(plugin.manifest.id, "free-search");
  assert.equal(plugin.manifest.main, "index.js");
  assert.equal(plugin.manifest.apiVersion, 6);
  assert.equal(typeof plugin.apply, "function");

  const tools = [];
  const prompts = [];
  const kits = [];
  // v6（apply(ctx)）最小上下文：storage / llm / tools / prompts
  const ctx = {
    storage: {
      dataDir: os.tmpdir(),
      getData: async () => ({ provider: "bing", lang: "zh", promptLanguage: "zh" }),
      setValue: async () => {},
    },
    llm: {
      listModels: async () => [{ id: "test-model" }],
      complete: async () => ({ text: "[]", model: "test-model" }),
    },
    tools: {
      registerKit: (def) => {
        kits.push(def);
        def.onLoad({
          registerTool: (tool) => tools.push(tool),
        });
        return {};
      },
    },
    prompts: { registerSection: (section) => prompts.push(section) },
  };

  await plugin.apply(ctx);
  assert.equal(kits.length, 1);
  assert.equal(kits[0].id, "free_search");
  assert.equal(kits[0].loadMode, "eager");
  assert.deepEqual(tools.map((t) => t.name), ["free_web_search", "free_web_fetch", "free_search_test", "free_search_extra"]);
  assert.equal(tools.every((t) => t.readOnly === true), true);

  // zod schema shapes
  const searchArgs = tools[0].inputSchema.parse({ query: "  hello  " });
  assert.equal(searchArgs.query, "hello");
  assert.equal(tools[0].inputSchema.safeParse({ query: "" }).success, false);
  assert.equal(tools[1].inputSchema.safeParse({ url: "https://example.com" }).success, true);
  assert.equal(tools[1].inputSchema.safeParse({ url: "" }).success, false);
  const extraSchema = tools[3].inputSchema;
  assert.equal(extraSchema.safeParse({ mode: "weather", location: "北京" }).success, true);
  assert.equal(extraSchema.safeParse({ mode: "not-a-mode" }).success, false);
  assert.equal(extraSchema.safeParse({}).success, false);

  // prompt section is dynamic and reflects the plugin config
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].name, "free-search.usage");
  const text = await prompts[0].text();
  assert.match(text, /free_web_search/);
  assert.match(text, /free_web_fetch/);
  assert.match(text, /free_search_extra/);
  assert.match(text, /bing/);

  // tool execution wiring (replace search service with a stub → deterministic output)
  plugin.searchService = {
    search: async (args) => {
      assert.equal(args.query, "test query");
      assert.equal(args.maxResults, 2);
      return {
        engine: "stub",
        sources: [
          { title: "Test result", url: "https://example.com/a", snippet: "snippet" },
          { title: "Test result 2", url: "https://example.com/b", snippet: "snippet 2" },
        ],
      };
    },
    getConfig: () => ({ lang: "zh", promptLanguage: "en" }),
  };
  const output = await tools[0].execute({ query: "test query", max_results: 2 }, {}, undefined);
  assert.match(output, /Search results for "test query" via stub/);
  assert.match(output, /https:\/\/example\.com\/a/);

  // extra tool dispatch (stub extraService)
  const calls = [];
  plugin.extraService = {
    weather: async (args) => {
      calls.push(["weather", args]);
      return "Weather for Beijing:\nNow: 20°C";
    },
    multiSearch: async (args) => {
      calls.push(["multiSearch", args]);
      return {
        query: "q",
        engines: ["bing", "ddg"],
        sources: [
          { title: "Shared hit", url: "https://example.com/shared", snippet: "snip", engines: ["bing", "ddg"] },
        ],
        errors: [],
      };
    },
  };
  const weatherOut = await tools[3].execute({ mode: "weather", location: "Beijing", days: 2 }, {}, undefined);
  assert.match(weatherOut, /Weather for Beijing/);
  assert.equal(calls[0][1].location, "Beijing");
  assert.equal(calls[0][1].days, 2);

  const multiOut = await tools[3].execute(
    { mode: "multi_search", query: "q", engines: ["bing", "ddg"], max_results: 5 },
    {},
    undefined,
  );
  assert.match(multiOut, /Search results for "q" via bing, ddg/);
  assert.match(multiOut, /\[bing, ddg\]/);
  assert.equal(calls[1][0], "multiSearch");
  assert.equal(calls[1][1].maxResults, 5);
});

test("v6 ctx.llm: deep_research 通过 ctx.llm.complete 传入 modelId 与 user 消息", async () => {
  const mod = require("../index.js");
  const PluginClass = mod.default || mod.FreeSearchPlugin || mod;
  const plugin = new PluginClass();

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "free-search-v6-llm-"));
  const llmCalls = [];
  const tools = [];
  const ctx = {
    storage: {
      dataDir,
      getData: async () => ({ provider: "bing", lang: "en", promptLanguage: "en" }),
      setValue: async () => {},
    },
    llm: {
      listModels: async () => [{ id: "model-a" }],
      complete: async (request) => {
        llmCalls.push(request);
        return llmCalls.length === 1
          ? { text: '["sub one"]', model: "model-a", modelId: "model-a" }
          : { text: "# Report from LLM", model: "model-a", modelId: "model-a" };
      },
    },
    tools: {
      registerKit: (def) => {
        def.onLoad({ registerTool: (tool) => tools.push(tool) });
        return {};
      },
    },
    prompts: { registerSection: () => {} },
  };

  await plugin.apply(ctx);

  // 只替换检索/抓取，保留 apply 时装配的真实 extraService（含 ctx.llm 包装）
  plugin.searchService.searchMulti = async () => ({
    engines: ["bing"],
    sources: [{ title: "Source", url: "https://example.com/s", snippet: "snip" }],
    errors: [],
  });
  plugin.fetchService.fetchRaw = async (url) => ({
    url,
    statusCode: 200,
    content: "Body text about the topic. ".repeat(40),
  });

  const extraTool = tools.find((tool) => tool.name === "free_search_extra");
  const out = await extraTool.execute({ mode: "deep_research", query: "topic", depth: 1 }, {}, undefined);
  assert.match(out, /# Report from LLM/);

  assert.equal(llmCalls.length, 2);
  assert.deepEqual(
    llmCalls.map((call) => call.purpose),
    ["free-search:deep-research-plan", "free-search:deep-research-synthesize"],
  );
  for (const call of llmCalls) {
    assert.equal(call.modelId, "model-a");
    assert.ok(Array.isArray(call.messages) && call.messages.length === 1);
    assert.equal(call.messages[0].role, "user");
    assert.ok(String(call.messages[0].content).length > 0);
  }
  assert.equal(typeof llmCalls[1].system, "string");
  assert.ok(llmCalls[1].maxTokens > 0);
});
