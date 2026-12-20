import assert from "node:assert/strict";
import test from "node:test";

import { normalizeConfig, listOf, DEFAULT_CONFIG } from "../src/guada/config.js";

test("normalizeConfig: defaults", () => {
  const cfg = normalizeConfig({});
  assert.equal(cfg.provider, "auto");
  assert.equal(cfg.lang, "zh");
  assert.equal(cfg.safeSearch, "off");
  assert.equal(cfg.cache, true);
  assert.equal(cfg.cacheTtl, 5);
  assert.equal(cfg.keylessFirst, true);
  assert.equal(cfg.fallbackOn, undefined);
  assert.deepEqual(cfg.disabledEngines, []);
  assert.deepEqual(cfg.blockedDomains, []);
  assert.equal(DEFAULT_CONFIG.provider, "auto");
});

test("normalizeConfig: textarea lists accept commas, newlines and Chinese commas", () => {
  const cfg = normalizeConfig({
    disabledEngines: "firecrawl, keenable\nbing；ddg",
    fallbackOrder: "ddg, bing",
    blockedDomains: "example.com\nexample.org",
  });
  assert.deepEqual(cfg.disabledEngines, ["firecrawl", "keenable", "bing", "ddg"]);
  assert.deepEqual(cfg.fallbackOrder, ["ddg", "bing"]);
  assert.deepEqual(cfg.blockedDomains, ["example.com", "example.org"]);
});

test("normalizeConfig: fallbackOn only kept when non-empty", () => {
  assert.equal(normalizeConfig({ fallbackOn: "" }).fallbackOn, undefined);
  assert.equal(normalizeConfig({ fallbackOn: [] }).fallbackOn, undefined);
  assert.deepEqual(normalizeConfig({ fallbackOn: "quota, auth" }).fallbackOn, ["quota", "auth"]);
});

test("normalizeConfig: booleans, numbers, enums", () => {
  assert.equal(normalizeConfig({ cache: false }).cache, false);
  assert.equal(normalizeConfig({ cache: "false" }).cache, false);
  assert.equal(normalizeConfig({ cacheTtl: 99 }).cacheTtl, 5);
  assert.equal(normalizeConfig({ cacheTtl: -3 }).cacheTtl, 0);
  assert.equal(normalizeConfig({ fetchPrefer: "nope" }).fetchPrefer, "exa");
  assert.equal(normalizeConfig({ fetchPrefer: "firecrawl" }).fetchPrefer, "firecrawl");
  assert.equal(normalizeConfig({ searchProxy: " http://127.0.0.1:7890 " }).searchProxy, "http://127.0.0.1:7890");
});

test("listOf dedupes and trims", () => {
  assert.deepEqual(listOf(" a, b ; a\n c "), ["a", "b", "c"]);
  assert.deepEqual(listOf(["a", " a ", ""]), ["a"]);
  assert.deepEqual(listOf(undefined), []);
});
