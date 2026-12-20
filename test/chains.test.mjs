import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_ALLOWED_ENGINES,
  DEFAULT_FALLBACK_ON,
  effectiveAllowedEngines,
  effectiveDisabledEngines,
  enabledEngines,
  enabledEnginesForConfig,
  isExplicitOnlyEngine,
  isKnownEngine,
  isTimeEngine,
  normalizeFallbackOn,
  routeEngines,
} from "../src/guada/chains.js";
import { normalizeConfig } from "../src/guada/config.js";
import { classifyFailure, isKeyRotationCandidate } from "../src/guada/failure.js";

test("default allowed engines include the keyless set", () => {
  const allowed = effectiveAllowedEngines({});
  assert.ok(allowed.includes("bing"));
  assert.ok(allowed.includes("ddg"));
  assert.ok(allowed.includes("ddg-lite"));
  assert.ok(allowed.includes("anysearch"));
  assert.equal(DEFAULT_ALLOWED_ENGINES.every(isKnownEngine), true);
});

test("disabledEngines blacklist is honoured", () => {
  const disabled = effectiveDisabledEngines({ disabledEngines: ["bing"] });
  assert.ok(disabled.includes("bing"));
  assert.ok(!disabled.includes("ddg"));
});

test("explicit allowedEngines acts as whitelist", () => {
  const cfg = normalizeConfig({ allowedEngines: ["ddg", "bing"] });
  const disabled = effectiveDisabledEngines(cfg);
  assert.ok(!disabled.includes("ddg"));
  assert.ok(!disabled.includes("bing"));
  assert.ok(disabled.includes("exa"));
});

test("normalizeFallbackOn defaults to every failure class", () => {
  assert.deepEqual(normalizeFallbackOn(undefined), DEFAULT_FALLBACK_ON);
  assert.ok(normalizeFallbackOn(undefined).includes("invalid-response"));
  assert.deepEqual(normalizeFallbackOn(["quota", "nope"]), ["quota"]);
});

test("routeEngines puts the language pool first", () => {
  const chain = routeEngines("深度求索 最新模型", { disabledEngines: [] });
  assert.equal(chain[0], "bing");
  assert.ok(chain.includes("ddg"));
  assert.ok(chain.includes("ddg-lite"));
  // 中文池默认不含 ddg，但它在尾部的回退链里
  assert.ok(chain.indexOf("bing") < chain.indexOf("ddg"));
});

test("routeEngines skips disabled engines", () => {
  const cfg = normalizeConfig({ disabledEngines: ["bing"] });
  const chain = routeEngines("deepseek news", {
    disabledEngines: effectiveDisabledEngines(cfg),
    fallbackOrder: cfg.fallbackOrder,
    allowedEngines: cfg.allowedEngines,
    chainEnabled: cfg.chainEnabled,
  });
  assert.ok(!chain.includes("bing"));
  assert.ok(chain.length > 0);
});

test("enabledEngines respects chainEnabled default and explicit subset", () => {
  const list = enabledEngines([], [], [], []);
  assert.ok(list.includes("bing"));
  assert.ok(list.includes("brave")); // 合并进来的扩展引擎默认进链
  assert.ok(!list.includes("openai")); // 显式专用（按次计费）不进自动链
  assert.ok(!list.includes("baidu-html")); // HTML serp family off by default
  const subset = enabledEngines([], [], [], ["bing", "ddg"]);
  // 非空链配置会补入默认扩展引擎（与上游 external engine 行为一致），但顺序上 bing/ddg 在前
  assert.deepEqual(subset.slice(0, 2), ["bing", "ddg"]);
  assert.ok(subset.includes("brave"));
  assert.ok(!subset.includes("openai"));
});

test("extension engines are known, timed and explicit-only aware", () => {
  assert.equal(isKnownEngine("brave"), true);
  assert.equal(isKnownEngine("openai"), true);
  assert.equal(isKnownEngine("webz"), false);
  assert.equal(isTimeEngine("brave"), true);
  assert.equal(isTimeEngine("jina"), false);
  assert.equal(isExplicitOnlyEngine("openai"), true);
  assert.equal(isExplicitOnlyEngine("gemini"), true);
  assert.equal(isExplicitOnlyEngine("claude"), true);
  assert.equal(isExplicitOnlyEngine("brave"), false);
  const list = enabledEnginesForConfig(normalizeConfig({}));
  for (const id of ["brave", "baidu", "kimi", "aliyun", "jina", "outcrawl", "tinyfish"]) assert.ok(list.includes(id), id);
  for (const id of ["openai", "gemini", "claude"]) assert.ok(!list.includes(id), id);
});

test("enabledEnginesForConfig excludes explicit-only engines", () => {
  const cfg = normalizeConfig({});
  const list = enabledEnginesForConfig(cfg);
  assert.ok(list.includes("bing"));
  assert.ok(!list.includes("metaso"));
});

test("failure classification", () => {
  assert.equal(classifyFailure(new Error("HTTP 429 rate limit")).class, "transient");
  assert.equal(classifyFailure(new Error("HTTP 429 rate limit")).rateLimited, true);
  assert.equal(classifyFailure(new Error("quota exceeded (429)")).class, "quota");
  assert.equal(classifyFailure(new Error("invalid api key (401)")).class, "auth");
  assert.equal(classifyFailure(new Error("unusual traffic captcha")).class, "bot-wall");
  assert.equal(classifyFailure(new Error("HTTP 502 bad gateway")).class, "transient");
  assert.equal(classifyFailure(new Error("invalid JSON response")).class, "invalid-response");
  assert.equal(isKeyRotationCandidate(new Error("invalid api key (401)")), true);
  assert.equal(isKeyRotationCandidate(new Error("invalid JSON response")), false);
});
