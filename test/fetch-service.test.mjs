import assert from "node:assert/strict";
import test from "node:test";

import { createFetchService } from "../src/guada/fetch-service.js";
import { normalizeConfig } from "../src/guada/config.js";

function makeFetchService(raw = {}) {
  const cfg = normalizeConfig(raw);
  return createFetchService({
    getConfig: async () => cfg,
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  });
}

test("fetchPage validates input URL", async () => {
  const service = makeFetchService();
  await assert.rejects(() => service.fetchPage({ url: "" }), /url is required/);
  await assert.rejects(() => service.fetchPage({ url: "not a url" }), /invalid URL/);
  await assert.rejects(() => service.fetchPage({ url: "file:///etc/passwd" }), /only http\/https/);
});

test("fetchPage blocks loopback / private addresses (SSRF guard)", async () => {
  const service = makeFetchService({ browserFetch: false });
  await assert.rejects(
    () => service.fetchPage({ url: "http://127.0.0.1:9/secret" }),
    (error) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /blocked|loopback|private|not allowed|address|localhost/i);
      return true;
    },
  );
});
