/**
 * 网页抓取服务：上游 fetch_provider 质量链的无头接线。
 *
 * 质量链：T1 直连 → T1.5 无头浏览器 → Exa/Firecrawl → Crawl4AI → 可选 Parallel /
 * DeepSeek 兼容抓取端点；带 SSRF 校验（禁止 loopback/私网/元数据地址）与域名黑名单。
 */
import { createFetchProvider, detectBrowser } from "../upstream/fetch_provider.js";
import { setConfiguredFetchProxy } from "../upstream/proxy.js";
import { normalizeDomainList, setActiveBlockedDomains, isDomainBlocked } from "../upstream/domain_filter.js";
import { acceptLanguageFor, configLanguage, splitApiKeys } from "../upstream/engines/shared.js";
import { environmentSecrets, redactSecrets, rememberSecret } from "../upstream/redact.js";
import { cooldownDelayFor, keyCooldownId, createCooldownStore } from "../upstream/cooldown.js";
import { classifyFailure, isKeyRotationCandidate } from "./failure.js";
import path from "node:path";

const DEFAULT_MAX_CHARS = 20000;
const MIN_MAX_CHARS = 500;
const MAX_MAX_CHARS = 100000;

/** 与上游 effectiveFetchProxy 一致：显式 fetchProxy > 开关打开时沿用 searchProxy。 */
function effectiveFetchProxy(cfg) {
  const own = String(cfg?.fetchProxy ?? "").trim();
  if (own !== "") return own;
  if (cfg?.fetchUsesSearchProxy === true) return String(cfg?.searchProxy ?? "").trim();
  return "";
}

export function createFetchService({ getConfig, logger = console, dataDir } = {}) {
  const cooldowns = createCooldownStore({
    statePath: dataDir ? path.join(dataDir, "fetch-cooldowns.json") : null,
    logger,
  });
  const keyRings = new Map();
  let latestCfg = null;

  const ringFor = (envName, raw) => {
    const keys = splitApiKeys(raw);
    const signature = keys.join("\u0000");
    const previous = keyRings.get(envName);
    if (!previous || previous.signature !== signature) {
      keyRings.set(envName, { keys, index: 0, signature });
    }
    return keyRings.get(envName);
  };

  const pickKey = (ring, skip = null) => {
    const keys = Array.isArray(ring?.keys) ? ring.keys : [];
    if (keys.length === 0) return "";
    const index = Number(ring.index) || 0;
    for (let i = 0; i < keys.length; i += 1) {
      const at = (index + i) % keys.length;
      const key = keys[at] ?? "";
      if (skip !== null && skip(key)) continue;
      if (keys.length > 1) ring.index = (at + 1) % keys.length;
      return key;
    }
    return "";
  };

  /**
   * 抓取层使用的 key 解析器（拉取方：exa / firecrawl / crawl4ai / parallel / deepseek-fetch）。
   * 与上游约定一致：settingsKey 缺省时只读环境变量。
   */
  const resolveApiKey = async (envName, settingsKey) => {
    const cfg = latestCfg || (await getConfig());
    let raw = settingsKey && cfg[settingsKey] ? String(cfg[settingsKey] ?? "") : "";
    if (!raw) raw = process.env[envName] ?? "";
    if (!raw) return "";
    const ring = ringFor(envName, raw);
    const picked = pickKey(ring, (key) => cooldowns.isCooling(keyCooldownId(envName, key)));
    if (picked) rememberSecret(picked);
    return picked;
  };

  const onKeyFailure = async ({ env, key, error }) => {
    if (!isKeyRotationCandidate(error)) return false;
    const failure = classifyFailure(error);
    const delay = cooldownDelayFor(failure.class, failure.message) ?? (failure.rateLimited ? 60_000 : null);
    if (delay === null) return false;
    cooldowns.set(keyCooldownId(env, key), delay, { reason: failure.message, cls: failure.class });
    const ring = keyRings.get(env);
    if (!ring) return false;
    return ring.keys.some((candidate) => !cooldowns.isCooling(keyCooldownId(env, candidate)));
  };

  const provider = createFetchProvider({
    resolveApiKey,
    onKeyFailure,
    logger,
    acceptLanguage: () => {
      const cfg = latestCfg;
      return cfg ? acceptLanguageFor(cfg) : "zh-CN,zh;q=0.9,en;q=0.8";
    },
    browserEnabled: () => (latestCfg ? latestCfg.browserFetch !== false : true),
    browserPath: () => (latestCfg ? latestCfg.browserPath ?? "" : ""),
    browserProxy: () => (latestCfg ? latestCfg.browserProxy ?? "system" : "system"),
    extract: () => (latestCfg ? latestCfg.extract ?? "off" : "off"),
    prefer: () => (latestCfg && latestCfg.fetchPrefer === "firecrawl" ? "firecrawl" : "exa"),
    parallelFetch: (url) => {
      const cfg = latestCfg;
      if (!cfg) return "off";
      const mode = cfg.parallelFetch;
      if (mode !== "keyless" && mode !== "keyed") return "off";
      if (isDomainBlocked(url, normalizeDomainList(cfg.blockedDomains))) return "off";
      const policy = cfg.engineAccessPolicy?.parallel;
      if (policy === "authOnly" && mode === "keyless") return "off";
      if (policy === "keylessOnly" && mode === "keyed") return "off";
      return mode;
    },
    allowedCidrs: () => (latestCfg ? latestCfg.allowFakeIpCidrs ?? [] : []),
    deepseekFetch: async () => {
      const cfg = latestCfg || {};
      return {
        baseUrl: cfg.deepseekFetchBaseUrl ?? "",
        apiKey:
          cfg.deepseekFetchApiKey ||
          cfg.deepseekToolsApiKey ||
          cfg.deepseekApiKey ||
          process.env.DEEPSEEK_FETCH_API_KEY ||
          process.env.DEEPSEEK_TOOLS_API_KEY ||
          process.env.DEEPSEEK_API_KEY ||
          "",
      };
    },
  });

  /**
   * 抓取原始正文（供 extra 工具 / research / scholar_fulltext 等复用）。
   * 返回 { url, statusCode, content }。
   */
  async function fetchRaw(url, signal) {
    const target = String(url ?? "").trim();
    if (!target) throw new Error("url is required");
    let parsed;
    try {
      parsed = new URL(target);
    } catch {
      throw new Error(`invalid URL: ${target}`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("only http/https URLs are supported");
    }

    const cfg = await getConfig();
    latestCfg = cfg;
    setActiveBlockedDomains(cfg.blockedDomains);
    // 抓取层直接读 proxy.js 的 configured fetch proxy；每次调用前刷新
    setConfiguredFetchProxy(effectiveFetchProxy(cfg));

    try {
      const result = await provider.fetch({ url: target }, signal);
      const content = String(result?.body?.content ?? "");
      return { url: result?.url ?? target, statusCode: result?.statusCode ?? 0, content };
    } catch (error) {
      const failure = classifyFailure(error);
      throw new Error(redactSecrets(failure.message, environmentSecrets()));
    }
  }

  /**
   * 抓取一个 URL。返回格式化后的纯文本（与上游 MCP server 的 web_fetch 输出一致）。
   */
  async function fetchPage({ url, maxChars = DEFAULT_MAX_CHARS } = {}, signal) {
    const requested = Number(maxChars);
    const limit = Number.isFinite(requested)
      ? Math.min(Math.max(Math.floor(requested), MIN_MAX_CHARS), MAX_MAX_CHARS)
      : DEFAULT_MAX_CHARS;
    const result = await fetchRaw(url, signal);
    const content = result.content;
    const text = content.length > limit ? content.slice(0, limit) : content;
    const note = content.length > limit ? `\n\n[truncated to ${limit} characters]` : "";
    return `URL: ${result.url}\nStatus: ${result.statusCode || "unknown"}\n\n${text}${note}`;
  }

  return {
    fetchPage,
    fetchRaw,
    getConfig: () => latestCfg,
    detectBrowser: () => detectBrowser(latestCfg?.browserPath ?? ""),
  };
}

export { DEFAULT_MAX_CHARS, MIN_MAX_CHARS, MAX_MAX_CHARS };
