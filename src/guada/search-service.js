/**
 * 无头搜索服务：把上游 dsh-free-search 的引擎层接到 GuaDa 插件里。
 *
 * 行为对齐上游 lib/index.js 的 provider.searchOnce：
 *  - provider=auto：语言池路由 + 意图重排 + 回退链；
 *  - 指定引擎：优先该引擎，失败按 fallbackOn 分类回退；
 *  - 失败分类 + 引擎/key 冷却（持久化到插件 dataDir）+ 多 key 轮换；
 *  - keylessFirst（可选 key 引擎优先匿名档，失败后再用 key）；
 *  - 单 query LRU 缓存（TTL 0-5 分钟）；
 *  - 整次搜索总预算（searchBudgetMs / searchProfile）；
 *  - 结果质量评估：低置信度结果继续尝试下一引擎，最后兜底返回。
 *
 * 不包含上游的 DSH 宿主粘合层（settings 桥路由、activity 面板、外部扩展引擎安装）。
 */
import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";

import {
  cooldownDelayFor,
  createCooldownStore,
  DEFAULT_QUOTA_COOLDOWN_MS,
  keyCooldownId,
  SHORT_COOLDOWN_MS,
} from "../upstream/cooldown.js";
import { createEngineRuntime, ENGINE_CONCURRENCY_LIMIT, SERP_CONCURRENCY_LIMIT } from "../upstream/engine_runtime.js";
import { attachSearchTrace } from "../upstream/search_trace.js";
import { assessResultQuality } from "../upstream/result_quality.js";
import { environmentSecrets, redactSecrets, rememberSecret } from "../upstream/redact.js";
import { sanitizeError } from "../upstream/safe_text.js";
import {
  applyBlockedFilterToResult,
  normalizeDomainList,
  setActiveBlockedDomains,
} from "../upstream/domain_filter.js";
import { proxyFetch, setActiveSearchProxy } from "../upstream/proxy_fetch.js";
import { setConfiguredFetchProxy } from "../upstream/proxy.js";
import {
  acceptLanguageFor,
  cleanSnippet,
  configLanguage,
  isFirecrawlKeylessBlocked,
  parseTimeRange,
  searchLanguage,
  setActiveAcceptLanguage,
  setActiveOutputLanguage,
  snippetCap,
  splitApiKeys,
} from "../upstream/engines/shared.js";
import { ALL_ENGINES } from "../upstream/engine_meta.js";import {
  domainOf,
  effectiveMaxEngines,
  effectiveSearchBudgetMs,
  normalizeSearchProfile,
  profileAppliesTo,
  profileWantsMulti,
  rankMergedResults,
  selectEngines,
} from "../upstream/multi_policy.js";
import { SERP_FAMILY, searchSerpEngine } from "../upstream/serp_engines.js";

import { searchDdgHtml } from "../upstream/engines/ddg.js";
import { searchDdgLite } from "../upstream/engines/ddg-lite.js";
import { searchBing } from "../upstream/engines/bing.js";
import { searchSearxng } from "../upstream/engines/searxng.js";
import { searchDegoog } from "../upstream/engines/degoog.js";
import { searchAnysearch } from "../upstream/engines/anysearch.js";
import { searchExa, searchExaMCP } from "../upstream/engines/exa.js";
import { searchTavily } from "../upstream/engines/tavily.js";
import { searchKeenable } from "../upstream/engines/keenable.js";
import { searchFirecrawl } from "../upstream/engines/firecrawl.js";
import { searchParallel, searchParallelMCP } from "../upstream/engines/parallel.js";
import { searchZhipu } from "../upstream/engines/zhipu.js";
import { searchPerplexity } from "../upstream/engines/perplexity.js";
import { searchDeepSeekOfficial } from "../upstream/engines/deepseek-official.js";
import { searchDeepSeekTools } from "../upstream/engines/deepseek-tools.js";
import { searchSerpbase } from "../upstream/engines/serpbase.js";
import { searchSerper } from "../upstream/engines/serper.js";
import { searchSerply } from "../upstream/engines/serply.js";
import { searchGoogle } from "../upstream/engines/google.js";
import { searchMetaso } from "../upstream/engines/metaso.js";
import { searchYandex } from "../upstream/engines/yandex.js";
import { searchYuanbao } from "../upstream/engines/yuanbao.js";
import { searchSpecStream } from "../upstream/engines/specstream.js";
import { searchTapline } from "../upstream/engines/tapline.js";
import { searchSearchApi } from "../upstream/engines/searchapi.js";
import { searchSerpApi } from "../upstream/engines/serpapi.js";
import { resolveYoucomApiKey, searchYoucom } from "../upstream/engines/you.js";
import { searchDoubao } from "../upstream/engines/doubao.js";
import { searchZhihuGlobal } from "../upstream/engines/zhihu_global.js";
import { searchZhihuSite } from "../upstream/engines/zhihu_site.js";
import { searchAgy, agyAvailable } from "../upstream/agy.js";

import { normalizeConfig } from "./config.js";
import { EXTRA_ENGINES, EXTRA_KEY_SETTINGS, normalizeExtraEngineResult } from "./extra-engines.js";
import {
  effectiveDisabledEngines,
  enabledEngines,
  hasCustomFallbackOrder,
  isExplicitOnlyEngine,
  isKnownEngine,
  isTimeEngine,
  KNOWN_ENGINE_IDS,
  languagePool,
  normalizeFallbackOn,
  normalizeFallbackOrder,
  routeEngines,
} from "./chains.js";
import { classifyFailure, FAILURE_CLASS_LABELS, isKeyRotationCandidate } from "./failure.js";

const CACHE_MAX_ENTRIES = 50;
const DEFAULT_RESULTS = 8;
const MAX_RESULTS = 20;

/** 与上游 index.js 相同：只探测存在性，不消耗 key 环位置。 */
function pickKeyFromRing(ring, peek = false, skip = null) {
  const keys = Array.isArray(ring?.keys) ? ring.keys : [];
  if (keys.length === 0) return "";
  const index = Number(ring.index) || 0;
  for (let i = 0; i < keys.length; i += 1) {
    const at = (index + i) % keys.length;
    const key = keys[at] ?? "";
    if (skip !== null && skip(key)) continue;
    if (!peek && keys.length > 1) ring.index = (at + 1) % keys.length;
    return key;
  }
  return "";
}

/** 组合外部取消信号与剩余预算超时（Node ≥ 20 有 AbortSignal.any）。 */
function withDeadline(signal, remainingMs) {
  const timeout = AbortSignal.timeout(Math.max(1, remainingMs));
  if (signal === undefined || signal === null) return timeout;
  if (typeof AbortSignal.any === "function") return AbortSignal.any([signal, timeout]);
  // 极旧运行时的兜底：用一个手动控制器桥接
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  timeout.addEventListener("abort", () => controller.abort(timeout.reason), { once: true });
  return controller.signal;
}

export function createSearchService({ getConfig, logger = console, dataDir, engineOverrides } = {}) {
  const cooldowns = createCooldownStore({
    statePath: dataDir ? path.join(dataDir, "cooldowns.json") : null,
    logger,
  });
  const engineRuntime = createEngineRuntime();
  const searchCache = new Map();
  const keyRings = new Map();
  const keylessTier = new AsyncLocalStorage();
  const requestConfig = new AsyncLocalStorage();
  const keylessRestUntil = new Map();
  let latestCfg = normalizeConfig({});

  const current = () => requestConfig.getStore() ?? latestCfg;

  // ---- 冷却 ----
  const isCoolingDown = (engine) => cooldowns.isCooling(engine);
  const clearCooldown = (engine) => cooldowns.clear(engine);
  const applyFailureCooldown = (engine, cls, rateLimited = false, message = "") => {
    const delay = cooldownDelayFor(cls, message) ?? (rateLimited ? SHORT_COOLDOWN_MS : null);
    if (delay === null) return null;
    return cooldowns.set(engine, delay, { reason: message, cls });
  };

  // ---- key 管理（配置 > 环境变量；同一字段支持多把 key 轮换） ----
  const ringFor = (envName, raw) => {
    const keys = splitApiKeys(raw);
    const signature = keys.join("\u0000");
    const previous = keyRings.get(envName);
    if (!previous || previous.signature !== signature) {
      keyRings.set(envName, { keys, index: 0, signature });
    }
    return keyRings.get(envName);
  };

  const OPTIONAL_ENGINE_KEY_ENVS = {
    anysearch: "ANYSEARCH_API_KEY",
    exa: "EXA_API_KEY",
    tavily: "TAVILY_API_KEY",
    keenable: "KEENABLE_API_KEY",
    firecrawl: "FIRECRAWL_API_KEY",
    parallel: "PARALLEL_API_KEY",
  };

  const ENGINE_KEY_ENVS = {
    ...OPTIONAL_ENGINE_KEY_ENVS,
    searxng: "SEARXNG_BEARER_TOKEN",
    degoog: "DEGOOG_API_KEY",
    zhipu: "ZHIPU_API_KEY",
    perplexity: "PERPLEXITY_API_KEY",
    "deepseek-official": "DEEPSEEK_API_KEY",
    "deepseek-tools": "DEEPSEEK_TOOLS_API_KEY",
    serpbase: "SERPBASE_API_KEY",
    serper: "SERPER_API_KEY",
    serply: "SERPLY_API_KEY",
    google: "GOOGLE_CSE_API_KEY",
    metaso: "METASO_API_KEY",
    yandex: "YANDEX_API_KEY",
    yuanbao: "TENCENTCLOUD_WSA_APIKEY",
    specstream: "SPECSTREAM_API_KEY",
    tapline: "TAPLINE_API_KEY",
    searchapi: "SEARCHAPI_API_KEY",
    serpapi: "SERPAPI_API_KEY",
    you: "YDC_API_KEY",
    doubao: "DOUBAO_SEARCH_API_KEY",
    zhihu_global: "ZHIHU_API_KEY",
    zhihu_site: "ZHIHU_API_KEY",
  };
  // 合并进来的扩展引擎（brave/baidu/kimi/aliyun/jina/outcrawl/tinyfish/openai/gemini/claude）
  for (const engine of EXTRA_ENGINES) {
    const first = Array.isArray(engine.requiresKey) ? engine.requiresKey[0] : undefined;
    if (first) ENGINE_KEY_ENVS[engine.id] = first;
  }

  const keyRingEnvsForEngine = (engine) => {
    const env = ENGINE_KEY_ENVS[engine];
    return env ? [env] : [];
  };

  const keyRingLengthFor = (engine) => {
    let max = 1;
    for (const envName of keyRingEnvsForEngine(engine)) {
      const ring = keyRings.get(envName);
      if (ring) max = Math.max(max, ring.keys.length);
    }
    return max;
  };

  /**
   * 解析某引擎的 API Key：配置字段（settingsKey）> 环境变量（envName）。
   * keylessFirst 的匿名档运行期间通过 AsyncLocalStorage 强制返回空串，
   * 让引擎走自己的免 key 分支。
   */
  const resolveApiKey = async (envName, settingsKey, peek = false) => {
    if (keylessTier.getStore() === true) {
      const ring = keyRings.get(envName);
      if (ring) ring.lastUsed = undefined;
      return "";
    }
    let raw = "";
    const cfg = current();
    if (settingsKey && cfg[settingsKey]) raw = String(cfg[settingsKey] ?? "");
    if (!raw) raw = process.env[envName] ?? "";
    if (!raw) return "";
    const ring = ringFor(envName, raw);
    const picked = pickKeyFromRing(ring, peek, (key) => cooldowns.isCooling(keyCooldownId(envName, key)));
    if (picked) {
      rememberSecret(picked);
      if (!peek) ring.lastUsed = { key: picked, at: Date.now() };
    }
    return picked;
  };

  /** 失败先按 key 冻结：一把 key 额度用尽不应冻结还有额度的引擎。返回 true 表示还有可用 key。 */
  const coolKeysForEngine = (engine, cls, message, rateLimited = false) => {
    const delay = cooldownDelayFor(cls, message) ?? (rateLimited ? SHORT_COOLDOWN_MS : null);
    if (delay === null) return false;
    const envNames = keyRingEnvsForEngine(engine);
    if (envNames.length === 0) return false;
    let cooled = 0;
    let usable = 0;
    for (const envName of envNames) {
      const ring = keyRings.get(envName);
      if (!ring || !ring.lastUsed) continue;
      cooldowns.set(keyCooldownId(envName, ring.lastUsed.key), delay, { reason: message, cls });
      cooled += 1;
      usable += ring.keys.filter((key) => !cooldowns.isCooling(keyCooldownId(envName, key))).length;
    }
    if (cooled === 0) return false;
    if (usable > 0) {
      logger?.warn?.(`free-search: ${engine} key rested for ${Math.round(delay / 1000)}s, ${usable} key(s) still usable`);
      return true;
    }
    return false;
  };

  const resolveDoubaoKey = async () => {
    const primary = await resolveApiKey("DOUBAO_SEARCH_API_KEY", "doubaoApiKey");
    if (primary) return primary;
    return resolveApiKey("WEB_SEARCH_API_KEY", undefined);
  };

  const resolveZhihuKey = (peek = false) => resolveApiKey("ZHIHU_API_KEY", "zhihuApiKey", peek);

  const resolveYoucomKey = async () =>
    keylessTier.getStore() === true
      ? ""
      : resolveYoucomApiKey({
          resolveCredential: async () => "",
          settingsValue: current().youcomApiKey,
          env: process.env,
        });

  // ---- 引擎执行器 ----
  class EngineSkip extends Error {
    constructor(message, preferredMessage = message) {
      super(message);
      this.preferredMessage = preferredMessage;
    }
  }

  const requireEngineKey = async (env, settingsKey, label, hint = "") => {
    const key = await resolveApiKey(env, settingsKey);
    if (!key) throw new EngineSkip(`${label} requires ${env}${hint}`, `${env} is not configured`);
    return key;
  };

  const engineRunners = {
    ddg: ({ query, maxResults, cfg, timeRange, signal }) =>
      searchDdgHtml(query, maxResults, { ...cfg, timeRange }, signal),
    "ddg-lite": ({ query, maxResults, cfg, timeRange, signal }) =>
      searchDdgLite(query, maxResults, { ...cfg, timeRange }, signal),
    bing: ({ query, maxResults, cfg, signal }) => searchBing(query, maxResults, cfg, signal),
    searxng: async ({ query, maxResults, cfg, timeRange, signal }) =>
      searchSearxng(
        query,
        maxResults,
        {
          ...cfg,
          timeRange,
          searxngBearerToken: await resolveApiKey("SEARXNG_BEARER_TOKEN", "searxngBearerToken"),
        },
        signal,
      ),
    degoog: async ({ query, maxResults, cfg, timeRange, signal }) =>
      searchDegoog(
        query,
        maxResults,
        {
          ...cfg,
          timeRange,
          lang: searchLanguage(configLanguage(cfg)),
          degoogApiKey: await resolveApiKey("DEGOOG_API_KEY", "degoogApiKey"),
        },
        signal,
      ),
    anysearch: async ({ query, maxResults, signal }) =>
      searchAnysearch(query, maxResults, signal, await resolveApiKey("ANYSEARCH_API_KEY", "anysearchApiKey")),
    exa: async ({ query, maxResults, timeRange, signal }) => {
      const key = await resolveApiKey("EXA_API_KEY", "exaApiKey");
      return key ? searchExa(query, maxResults, key, timeRange, signal) : searchExaMCP(query, maxResults, timeRange, signal);
    },
    tavily: async ({ query, maxResults, timeRange, signal }) =>
      searchTavily(
        query,
        maxResults,
        await resolveApiKey("TAVILY_API_KEY", "tavilyApiKey"),
        timeRange,
        signal,
        current().tavilyBaseUrl,
      ),
    keenable: async ({ query, maxResults, timeRange, signal }) =>
      searchKeenable(query, maxResults, await resolveApiKey("KEENABLE_API_KEY", "keenableApiKey"), timeRange, signal),
    firecrawl: async ({ query, maxResults, timeRange, signal }) => {
      const key = await resolveApiKey("FIRECRAWL_API_KEY", "firecrawlApiKey");
      if (!key && isFirecrawlKeylessBlocked()) {
        throw new Error(
          "Firecrawl keyless tier is blocked from this network (VPN/proxy egress, remembered for 6h; switch proxy to retry) — configure FIRECRAWL_API_KEY or use another engine",
        );
      }
      return searchFirecrawl(query, maxResults, key, timeRange, signal);
    },
    parallel: async ({ query, maxResults, timeRange, signal }) => {
      const key = await resolveApiKey("PARALLEL_API_KEY", "parallelApiKey");
      return key ? searchParallel(query, maxResults, key, timeRange, signal) : searchParallelMCP(query, maxResults, timeRange, signal);
    },
    zhipu: async ({ query, maxResults, timeRange, signal }) =>
      searchZhipu(
        query,
        maxResults,
        await requireEngineKey("ZHIPU_API_KEY", "zhipuApiKey", "Zhipu"),
        timeRange,
        signal,
        current().zhipuSearchEngine,
      ),
    perplexity: async ({ query, maxResults, cfg, signal }) => {
      const baseUrl = String(cfg?.perplexityBaseUrl ?? "").trim();
      const key = baseUrl
        ? await resolveApiKey("PERPLEXITY_API_KEY", "perplexityApiKey")
        : await requireEngineKey("PERPLEXITY_API_KEY", "perplexityApiKey", "Perplexity");
      return searchPerplexity(query, maxResults, key, { baseUrl, model: cfg?.perplexityModel }, signal);
    },
    "deepseek-official": async ({ query, maxResults, signal }) =>
      searchDeepSeekOfficial(
        query,
        maxResults,
        await requireEngineKey("DEEPSEEK_API_KEY", "deepseekApiKey", "DeepSeek"),
        signal,
      ),
    "deepseek-tools": async ({ query, maxResults, rawTimeRange, signal }) => {
      const key =
        (await resolveApiKey("DEEPSEEK_TOOLS_API_KEY", "deepseekToolsApiKey")) ||
        (await requireEngineKey("DEEPSEEK_API_KEY", "deepseekApiKey", "DeepSeek"));
      const cfg = current();
      return searchDeepSeekTools(
        query,
        maxResults,
        key,
        rawTimeRange,
        signal,
        cfg.deepseekToolsBaseUrl,
        cfg.snippetMaxChars,
        cfg.snippetBudgetChars,
        cfg.deepseekToolsMinScore,
      );
    },
    serpbase: async ({ query, maxResults, cfg, signal }) =>
      searchSerpbase(query, maxResults, await requireEngineKey("SERPBASE_API_KEY", "serpbaseApiKey", "SerpBase"), cfg, signal),
    serper: async ({ query, maxResults, cfg, signal }) =>
      searchSerper(
        query,
        maxResults,
        await requireEngineKey("SERPER_API_KEY", "serperApiKey", "Serper", " (get one at serper.dev)"),
        { ...cfg, timeRange: cfg?.timeRange },
        signal,
      ),
    serply: async ({ query, maxResults, cfg, signal }) =>
      searchSerply(
        query,
        maxResults,
        await requireEngineKey("SERPLY_API_KEY", "serplyApiKey", "Serply", " (get one at serply.io)"),
        cfg,
        signal,
      ),
    google: async ({ query, maxResults, timeRange, signal }) => {
      const key = await requireEngineKey("GOOGLE_CSE_API_KEY", "googleCseApiKey", "Google");
      const cfg = current();
      if (!cfg.googleCseId) {
        throw new EngineSkip(
          "Google Custom Search requires a Programmable Search Engine ID (googleCseId)",
          "googleCseId is not configured",
        );
      }
      return searchGoogle(
        query,
        maxResults,
        key,
        cfg.googleCseId,
        timeRange,
        { lang: searchLanguage(configLanguage(cfg)), safeSearch: cfg.safeSearch },
        signal,
      );
    },
    metaso: async ({ query, maxResults, timeRange, signal }) => {
      const key = await requireEngineKey("METASO_API_KEY", "metasoApiKey", "Metaso", " (get one at metaso.cn/api)");
      return searchMetaso(query, maxResults, key, current().metasoScope, timeRange, signal);
    },
    yandex: async ({ query, maxResults, timeRange, signal }) => {
      const key = await requireEngineKey("YANDEX_API_KEY", "yandexApiKey", "Yandex", " (create one at aistudio.yandex.cloud)");
      const cfg = current();
      if (!cfg.yandexFolderId) {
        throw new EngineSkip("Yandex requires a folder ID (yandexFolderId)", "yandexFolderId is not configured");
      }
      return searchYandex(
        query,
        maxResults,
        key,
        cfg.yandexFolderId,
        { searchType: cfg.yandexSearchType, lang: searchLanguage(configLanguage(cfg)), safeSearch: cfg.safeSearch },
        timeRange,
        signal,
      );
    },
    yuanbao: async ({ query, maxResults, timeRange, signal }) => {
      const key = await requireEngineKey(
        "TENCENTCLOUD_WSA_APIKEY",
        "yuanbaoApiKey",
        "Yuanbao",
        " (create one at console.cloud.tencent.com/wsapi)",
      );
      const cfg = current();
      return searchYuanbao(query, maxResults, key, { mode: cfg.yuanbaoMode, site: cfg.yuanbaoSite }, timeRange, signal);
    },
    specstream: async ({ query, maxResults, signal }) =>
      searchSpecStream(
        query,
        maxResults,
        await requireEngineKey("SPECSTREAM_API_KEY", "specstreamApiKey", "SpecStream", " (get one at https://specstream.ai/signup?src=dsh-free-search)"),
        signal,
      ),
    tapline: async ({ query, maxResults, timeRange, signal }) =>
      searchTapline(
        query,
        maxResults,
        await requireEngineKey("TAPLINE_API_KEY", "taplineApiKey", "Tapline", " (get one at https://tapline.sh)"),
        timeRange,
        signal,
      ),
    searchapi: async ({ query, maxResults, cfg, timeRange, signal }) =>
      searchSearchApi(
        query,
        maxResults,
        await requireEngineKey("SEARCHAPI_API_KEY", "searchapiApiKey", "SearchApi", " (get one at https://www.searchapi.io)"),
        cfg,
        timeRange,
        signal,
      ),
    serpapi: async ({ query, maxResults, cfg, timeRange, signal }) =>
      searchSerpApi(
        query,
        maxResults,
        await requireEngineKey("SERPAPI_API_KEY", "serpapiApiKey", "SerpApi", " (get one at https://serpapi.com)"),
        cfg,
        timeRange,
        signal,
      ),
    you: async ({ query, maxResults, signal }) => searchYoucom(query, maxResults, await resolveYoucomKey(), signal),
    doubao: async ({ query, maxResults, timeRange, signal }) => {
      const key = await resolveDoubaoKey();
      if (!key) throw new EngineSkip("Doubao requires DOUBAO_SEARCH_API_KEY", "DOUBAO_SEARCH_API_KEY is not configured");
      return searchDoubao(query, maxResults, key, timeRange, signal);
    },
    zhihu_global: async ({ query, maxResults, timeRange, signal }) => {
      const key = await resolveZhihuKey();
      if (!key) throw new EngineSkip("Zhihu requires ZHIHU_API_KEY", "ZHIHU_API_KEY is not configured");
      return searchZhihuGlobal(query, maxResults, key, timeRange, signal);
    },
    zhihu_site: async ({ query, maxResults, signal }) => {
      const key = await resolveZhihuKey();
      if (!key) throw new EngineSkip("Zhihu requires ZHIHU_API_KEY", "ZHIHU_API_KEY is not configured");
      return searchZhihuSite(query, maxResults, key, signal);
    },
    agy: async ({ query, maxResults, signal }) => {
      if (!agyAvailable()) {
        throw new EngineSkip(
          "Antigravity CLI is not installed (install Antigravity or set AGY_BIN)",
          "Antigravity CLI is not installed",
        );
      }
      return searchAgy(query, maxResults, { signal });
    },
  };

  for (const id of SERP_FAMILY) {
    engineRunners[id] = ({ query, maxResults, timeRange, signal }) =>
      searchSerpEngine(id, query, { maxResults, timeRange, signal });
  }

  // ---- 扩展引擎（原独立 npm 包，现已内置） ----
  for (const engine of EXTRA_ENGINES) {
    engineRunners[engine.id] = async ({ query, maxResults, timeRange, signal }) => {
      const keys = {};
      for (const name of engine.requiresKey ?? []) {
        let value = await resolveApiKey(name, EXTRA_KEY_SETTINGS[name] ?? null);
        if (!value) {
          for (const alias of engine.keyFallbacks?.[name] ?? []) {
            value = await resolveApiKey(alias, EXTRA_KEY_SETTINGS[alias] ?? null);
            if (value) break;
          }
        }
        if (!value) throw new EngineSkip(`${engine.id} requires ${name}`, `${name} is not configured`);
        keys[name] = value;
      }
      const options = {};
      for (const [optName, descriptor] of Object.entries(engine.options ?? {})) {
        const value = current()?.[descriptor.config];
        if (value !== undefined && value !== null && String(value).trim() !== "") options[optName] = String(value).trim();
      }
      const result = await engine.search({
        query,
        maxResults,
        timeRange,
        key: Object.values(keys)[0] ?? "",
        keys,
        options,
        fetch: proxyFetch,
        signal,
      });
      const normalized = normalizeExtraEngineResult(result, Math.max(1, Number(maxResults) || 20));
      if (normalized === null) throw new Error(`${engine.id} returned an invalid result shape`);
      return normalized;
    };
  }

  // ---- keylessFirst / 访问策略（对齐上游 #210 实现） ----
  const keyedTierProbes = {
    exa: () => resolveApiKey("EXA_API_KEY", "exaApiKey", true),
    tavily: () => resolveApiKey("TAVILY_API_KEY", "tavilyApiKey", true),
    keenable: () => resolveApiKey("KEENABLE_API_KEY", "keenableApiKey", true),
    firecrawl: () => resolveApiKey("FIRECRAWL_API_KEY", "firecrawlApiKey", true),
    parallel: () => resolveApiKey("PARALLEL_API_KEY", "parallelApiKey", true),
    anysearch: () => resolveApiKey("ANYSEARCH_API_KEY", "anysearchApiKey", true),
    you: () => resolveYoucomKey(),
  };
  const KEYLESS_RETRY_WITH_KEY = new Set(["quota", "auth", "bot-wall", "transient"]);
  const KEYED_RETRY_WITH_KEYLESS = new Set(["auth", "bot-wall", "transient"]);
  const ACCESS_MODES = new Set(["keylessOnly", "keylessFirst", "authFirst", "authOnly"]);
  const DUAL_TIER_ENGINES = Object.keys(keyedTierProbes);

  const markAccessMode = (value, mode) => {
    if (value === null || typeof value !== "object") return value;
    try {
      value.accessMode = mode;
      return value;
    } catch {
      return { ...value, accessMode: mode };
    }
  };
  const runTagged = async (run, mode) => {
    try {
      return markAccessMode(await run(), mode);
    } catch (error) {
      markAccessMode(error, mode);
      throw error;
    }
  };
  const accessModeOf = (value) => {
    const mode = value?.accessMode;
    return mode === "anonymous" || mode === "authenticated" ? mode : undefined;
  };
  const normalizeAccessPolicy = (value) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
    const out = {};
    for (const [engine, mode] of Object.entries(value)) {
      if (DUAL_TIER_ENGINES.includes(engine) && ACCESS_MODES.has(mode)) out[engine] = mode;
    }
    return out;
  };
  const accessPolicyFor = (engine) => {
    const configured = normalizeAccessPolicy(current().engineAccessPolicy)[engine];
    if (configured) return configured;
    return current().keylessFirst === true ? "keylessFirst" : "keyedNoFallback";
  };

  const withKeylessFirst = async (engine, run) => {
    const probe = keyedTierProbes[engine];
    if (!probe) return run();
    const mode = accessPolicyFor(engine);
    const hasKey = await probe();
    const keylessRun = async () => {
      try {
        return markAccessMode(await keylessTier.run(true, run), "anonymous");
      } catch (error) {
        markAccessMode(error, "anonymous");
        throw error;
      }
    };

    if (mode === "keylessOnly") return keylessRun();
    if (mode === "authOnly") {
      if (!hasKey) throw new EngineSkip(`${engine} requires a key under the authOnly policy`, `${engine} has no key configured`);
      return runTagged(run, "authenticated");
    }
    if (mode === "authFirst") {
      if (!hasKey) return keylessRun();
      try {
        return await runTagged(run, "authenticated");
      } catch (error) {
        const failure = classifyFailure(error);
        if (failure.rateLimited || !KEYED_RETRY_WITH_KEYLESS.has(failure.class)) throw error;
        logger?.warn?.(
          `free-search: ${engine} keyed tier failed [${failure.class}] (${redactSecrets(failure.message, environmentSecrets())}), retrying with the keyless tier`,
        );
        return keylessRun();
      }
    }
    if (mode === "keyedNoFallback") return hasKey ? runTagged(run, "authenticated") : keylessRun();

    // keylessFirst
    if (!hasKey) return keylessRun();
    if ((keylessRestUntil.get(engine) ?? 0) > Date.now()) return runTagged(run, "authenticated");
    try {
      const result = await keylessRun();
      if (hasKey && Array.isArray(result?.sources) && result.sources.length === 0) {
        logger?.warn?.(`free-search: ${engine} keyless tier returned 0 results, retrying with the configured key`);
        return runTagged(run, "authenticated");
      }
      return result;
    } catch (error) {
      const failure = classifyFailure(error);
      const keylessBlocked = engine === "firecrawl" && isFirecrawlKeylessBlocked();
      if (!keylessBlocked && !KEYLESS_RETRY_WITH_KEY.has(failure.class)) throw error;
      const rest = Math.min(cooldownDelayFor(failure.class, failure.message) ?? SHORT_COOLDOWN_MS, DEFAULT_QUOTA_COOLDOWN_MS);
      keylessRestUntil.set(engine, Date.now() + rest);
      logger?.warn?.(
        `free-search: ${engine} keyless tier failed [${failure.class}] (${redactSecrets(failure.message, environmentSecrets())}), retrying with the configured key`,
      );
      return runTagged(run, "authenticated");
    }
  };

  for (const id of Object.keys(keyedTierProbes)) {
    const keyFirstRunner = engineRunners[id];
    engineRunners[id] = (args) => withKeylessFirst(id, () => keyFirstRunner(args));
  }

  // 测试/诊断注入点：允许调用方替换某个引擎的执行器（不影响内置引擎实现）
  if (engineOverrides && typeof engineOverrides === "object") {
    Object.assign(engineRunners, engineOverrides);
  }

  const engineConcurrency = (engine) => (SERP_FAMILY.has(engine) ? SERP_CONCURRENCY_LIMIT : ENGINE_CONCURRENCY_LIMIT);

  /** 执行单个引擎（含 key 轮换、keyless-first、收集统计）。 */
  async function runEngineOnce(engine, request) {
    const runner = engineRunners[engine];
    if (typeof runner !== "function") throw new EngineSkip(`unknown engine: ${engine}`);
    for (let i = 0; ; i += 1) {
      const startedAt = Date.now();
      try {
        const result = await engineRuntime.run(engine, engineConcurrency(engine), () => runner(request), {
          signal: request.signal,
        });
        engineRuntime.record(engine, { ms: Date.now() - startedAt, sources: result?.sources?.length ?? 0 });
        return result;
      } catch (error) {
        const failure = classifyFailure(error);
        engineRuntime.record(engine, { ms: Date.now() - startedAt, error: failure });
        const keys = keyRingLengthFor(engine);
        const keyStillUsable = coolKeysForEngine(engine, failure.class, failure.message, failure.rateLimited);
        if (!keyStillUsable) applyFailureCooldown(engine, failure.class, failure.rateLimited, failure.message);
        if (keys <= 1 || i >= keys - 1 || !isKeyRotationCandidate(error)) throw error;
        logger?.warn?.(
          `free-search: ${engine} retrying with the next API key (${redactSecrets(failure.message, environmentSecrets())})`,
        );
      }
    }
  }

  // ---- 结果缓存 ----
  function buildCacheKey(query, maxResults, timeRangeLabel, preferred, cfg) {
    const disabledKey = effectiveDisabledEngines(cfg).slice().sort().join(",");
    const orderKey = normalizeFallbackOrder(cfg.fallbackOrder).join(",");
    const blockedKey = normalizeDomainList(cfg.blockedDomains).slice().sort().join(",");
    const poolKey = `${cfg.poolPolicy}|${(cfg.zhPool || []).join(",")}|${(cfg.enPool || []).join(",")}`;
    return [
      query ?? "",
      maxResults ?? DEFAULT_RESULTS,
      timeRangeLabel ?? "",
      preferred,
      disabledKey,
      orderKey,
      blockedKey,
      poolKey,
      cfg.safeSearch ?? "off",
      cfg.lang ?? "zh",
      cfg.bingMarket ?? "",
    ].join("\u0000");
  }

  function normalizeMaxResults(value, cap = MAX_RESULTS) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_RESULTS;
    return Math.min(Math.max(Math.floor(parsed), 1), cap);
  }

  /**
   * 多引擎并发搜索结果（merges by URL + multi_policy 排序）。
   * 必须在 requestConfig ALS 上下文内调用（读取 current() 配置与活动值）。
   */
  async function runMulti({ query, maxResults, timeRange, rawTimeRange, engines, signal, cfg }) {
    const disabled = new Set(effectiveDisabledEngines(cfg));
    let chosen;
    if (Array.isArray(engines) && engines.length > 0) {
      chosen = [];
      for (const raw of engines) {
        const id = String(raw ?? "").trim().toLowerCase();
        if (!id) continue;
        if (!isKnownEngine(id)) throw new Error(`unknown engine "${id}"`);
        if (!chosen.includes(id)) chosen.push(id);
      }
      if (chosen.length === 0) throw new Error("engines must name at least one engine");
    } else {
      const pool = languagePool(query, {
        zhPool: Array.isArray(cfg.zhPool) ? cfg.zhPool : undefined,
        enPool: Array.isArray(cfg.enPool) ? cfg.enPool : undefined,
        poolPolicy: cfg.poolPolicy,
      }).filter((id) => !disabled.has(id) && !isCoolingDown(id));
      chosen = selectEngines(pool, effectiveMaxEngines(cfg.multiMaxEngines, cfg.searchProfile));
    }
    if (chosen.length === 0) throw new Error("no engines available for multi search");

    const budgetMs = effectiveSearchBudgetMs({
      searchBudgetMs: cfg.searchBudgetMs,
      searchProfile: cfg.searchProfile,
    });
    const effSignal = withDeadline(signal, budgetMs);
    const settled = await Promise.allSettled(
      chosen.map((engine) => runEngineOnce(engine, { query, maxResults, cfg, timeRange, rawTimeRange, signal: effSignal })),
    );
    const results = [];
    const errors = [];
    const used = [];
    settled.forEach((entry, index) => {
      const id = chosen[index];
      if (entry.status === "fulfilled") {
        results.push({ ...entry.value, engine: id });
        used.push(id);
      } else {
        const message = entry.reason?.preferredMessage ?? entry.reason?.message ?? String(entry.reason);
        errors.push(`${id}: ${redactSecrets(message, environmentSecrets())}`);
      }
    });

    const merged = [];
    const seen = new Map();
    for (const result of results) {
      for (const source of result.sources ?? []) {
        if (!source?.url) continue;
        const existing = seen.get(source.url);
        if (existing) {
          if (!existing.engines.includes(result.engine)) existing.engines.push(result.engine);
          existing.corroboration = (existing.corroboration || 1) + 1;
          continue;
        }
        const entry = {
          ...source,
          engines: [result.engine],
          domain: domainOf(source.url),
          order: merged.length,
          corroboration: 1,
        };
        seen.set(source.url, entry);
        merged.push(entry);
      }
    }
    const ranked = rankMergedResults(merged, { appliesFreshness: false });
    const ceiling = Math.min(Math.max(Number(cfg.multiMaxResults) || 20, 1), 100);
    const limit = Math.min(normalizeMaxResults(maxResults, ceiling), ceiling);
    const sources = ranked.slice(0, limit);
    if (sources.length === 0) {
      throw new Error(errors.length ? `all selected engines failed (${errors.join("; ")})` : "no results from selected engines");
    }
    return { query, engines: used, sources, errors };
  }

  /** 公开的多引擎搜索入口（供 extra tool 的 multi_search 与 research 使用）。 */
  async function searchMulti(request = {}, signal) {
    const query = String(request.query ?? request.q ?? "").trim();
    if (!query) throw new Error("query is required");
    const cfg = await getConfig();
    latestCfg = cfg;
    const requestCfg = { ...cfg };
    if (request.safeSearch !== undefined && request.safeSearch !== null && String(request.safeSearch).trim() !== "") {
      const safe = String(request.safeSearch).trim().toLowerCase();
      if (["off", "moderate", "strict"].includes(safe)) requestCfg.safeSearch = safe;
    }
    return requestConfig.run(requestCfg, async () => {
      setActiveBlockedDomains(requestCfg.blockedDomains);
      setActiveSearchProxy(requestCfg.searchProxy);
      setConfiguredFetchProxy(requestCfg.fetchProxy);
      setActiveAcceptLanguage(acceptLanguageFor(requestCfg));
      setActiveOutputLanguage(configLanguage(requestCfg));
      const maxResults = normalizeMaxResults(request.maxResults ?? request.max_results ?? requestCfg.multiMaxResults ?? DEFAULT_RESULTS, 100);
      const timeRange = parseTimeRange(request.timeRange ?? request.time_range);
      const rawTimeRange = request.timeRange ?? request.time_range;
      return runMulti({ query, maxResults, timeRange, rawTimeRange, engines: request.engines, signal, cfg: requestCfg });
    });
  }

  /**
   * 核心搜索入口。返回：
   * { query, engine, provider, sources, content?, truncated, attempts, fallbackChain,
   *   degraded, failureReason, quality, cache, timeRangeLabel }
   */
  async function search(request = {}, signal) {
    const query = String(request.query ?? request.q ?? "").trim();
    if (!query) throw new Error("query is required");
    const cfg = await getConfig();
    latestCfg = cfg;
    // 请求级覆盖（safeSearch 等）放进 AsyncLocalStorage，不污染并发请求
    const requestCfg = { ...cfg };
    if (request.safeSearch !== undefined && request.safeSearch !== null && String(request.safeSearch).trim() !== "") {
      const safe = String(request.safeSearch).trim().toLowerCase();
      if (["off", "moderate", "strict"].includes(safe)) requestCfg.safeSearch = safe;
    }
    return requestConfig.run(requestCfg, () => searchWithConfig(requestCfg, { ...request, query }, signal));
  }

  async function searchWithConfig(cfg, request, signal) {
    const query = request.query;
    const maxResults = normalizeMaxResults(request.maxResults ?? request.max_results ?? cfg.defaultMaxResults);
    const searchStartedAt = Date.now();

    // 请求级活动值（与上游一致：模块级活动状态，每次搜索入口写入）
    setActiveBlockedDomains(cfg.blockedDomains);
    setActiveSearchProxy(cfg.searchProxy);
    setConfiguredFetchProxy(cfg.fetchProxy);
    setActiveAcceptLanguage(acceptLanguageFor(cfg));
    setActiveOutputLanguage(configLanguage(cfg));

    const disabledEngines = effectiveDisabledEngines(cfg);
    const disabledSet = new Set(disabledEngines);
    const fallbackOnSet = new Set(normalizeFallbackOn(cfg.fallbackOn));
    const fallbackOrder = normalizeFallbackOrder(cfg.fallbackOrder);
    const customFallbackOrder = hasCustomFallbackOrder(cfg.fallbackOrder);
    const searchProfile = normalizeSearchProfile(cfg.searchProfile);
    const budgetMs = effectiveSearchBudgetMs({ searchBudgetMs: cfg.searchBudgetMs, searchProfile });

    // 显式指定引擎（工具参数）优先于设置里的 provider
    let explicitEngine = "";
    if (request.engine !== undefined && request.engine !== null && String(request.engine).trim() !== "") {
      const requested = String(request.engine).trim();
      if (isKnownEngine(requested) || requested === "auto" || requested === "multi") {
        explicitEngine = requested;
      } else {
        throw new Error(`unknown engine "${requested}". Available: ${KNOWN_ENGINE_IDS.join(", ")}`);
      }
    }
    const configuredProvider = String(cfg.provider ?? "").trim();
    const profileDrives = explicitEngine === "" && profileAppliesTo(searchProfile, configuredProvider);
    let preferred =
      explicitEngine !== ""
        ? explicitEngine
        : profileDrives
          ? profileWantsMulti(searchProfile)
            ? "multi"
            : "auto"
          : configuredProvider || "auto";

    const timeRange = parseTimeRange(request.timeRange);
    const timeRangeLabel =
      typeof request.timeRange === "string" ? request.timeRange : String(timeRange?.days ?? timeRange?.after ?? "");

    // ---- LRU 缓存 ----
    const cacheTtlMs = Math.min(Math.max(Number(cfg.cacheTtl ?? 5), 0), 5) * 60 * 1000;
    const cacheEnabled = cfg.cache !== false && cacheTtlMs > 0;
    const cacheKey = cacheEnabled ? buildCacheKey(query, maxResults, timeRangeLabel, preferred, cfg) : null;
    if (cacheKey !== null) {
      const hit = searchCache.get(cacheKey);
      if (hit && hit.expiresAt > Date.now()) {
        if (signal?.aborted) throw new Error("search aborted");
        searchCache.delete(cacheKey);
        searchCache.set(cacheKey, hit);
        const cachedResult = applyBlockedFilterToResult({ ...hit.value, sources: hit.value.sources?.slice() });
        return { ...cachedResult, _cache: "hit", cache: "hit" };
      }
      if (hit) searchCache.delete(cacheKey);
    }

    // ---- multi 模式：并发跑语言池引擎并合并；失败则回退到普通单引擎链 ----
    let multiFailure = null;
    if (preferred === "multi") {
      try {
        const multi = await runMulti({
          query,
          maxResults,
          timeRange,
          rawTimeRange: request.timeRange,
          engines: undefined,
          signal,
          cfg,
        });
        const providerSources = multi.sources;
        const quality = assessResultQuality({ query, sources: providerSources });
        const cached = {
          ...multi,
          sources: providerSources,
          provider: "multi_search",
          engine: "multi",
          truncated: false,
          timeRange: Boolean(timeRange),
        };
        attachSearchTrace(cached, {
          engineUsed: "multi_search",
          latencyMs: Date.now() - searchStartedAt,
          degraded: false,
          fallbackChain: multi.engines,
          resultCount: providerSources.length,
          quality: { level: quality.level, reasons: quality.reasons },
        });
        if (cacheKey !== null && quality.level !== "low") {
          searchCache.set(cacheKey, { value: cached, expiresAt: Date.now() + cacheTtlMs });
          if (searchCache.size > CACHE_MAX_ENTRIES) {
            const oldest = searchCache.keys().next().value;
            if (oldest !== undefined) searchCache.delete(oldest);
          }
        }
        return { ...cached, _cache: "miss", cache: "miss" };
      } catch (error) {
        multiFailure = error?.message ?? String(error);
        logger?.warn?.(`free-search: multi search failed (${multiFailure}), falling back to the single-engine chain`);
      }
    }

    // ---- 构造回退链 ----
    let chain;
    let preferredSkippedReason = null;
    if (preferred === "auto") {
      chain = routeEngines(query, {
        timeRange: Boolean(timeRange),
        disabledEngines,
        allowedEngines: cfg.allowedEngines,
        fallbackOrder,
        chainEnabled: cfg.chainEnabled,
        zhPool: Array.isArray(cfg.zhPool) ? cfg.zhPool : undefined,
        poolPolicy: cfg.poolPolicy,
        enPool: Array.isArray(cfg.enPool) ? cfg.enPool : undefined,
      });
    } else {
      const enabledOrder = enabledEngines(disabledEngines, fallbackOrder, cfg.allowedEngines, cfg.chainEnabled);
      if (disabledSet.has(preferred)) preferredSkippedReason = "disabled";
      if (timeRange) {
        const timeEngines = enabledOrder.filter((engine) => isTimeEngine(engine));
        const preferredFirst = [preferred].filter((engine) => !disabledSet.has(engine) && isTimeEngine(engine));
        const otherTime = timeEngines.filter((engine) => engine !== preferred);
        const noTime = enabledOrder.filter((engine) => !isTimeEngine(engine) && engine !== preferred);
        chain = [...preferredFirst, ...otherTime, ...noTime];
        if (!disabledSet.has(preferred) && !isTimeEngine(preferred)) preferredSkippedReason = "time-filter";
      } else {
        const preferredFirst = disabledSet.has(preferred) ? [] : [preferred];
        const others = enabledOrder.filter(
          (engine) => engine !== preferred && (customFallbackOrder || !isExplicitOnlyEngine(engine)),
        );
        chain = [...preferredFirst, ...others];
      }
    }
    const degoogReady = Array.isArray(cfg.degoogInstances) && cfg.degoogInstances.some((entry) => String(entry ?? "").trim() !== "");
    chain = [...new Set(chain)].filter((engine) => !disabledSet.has(engine) && (engine !== "degoog" || degoogReady || engine === preferred));
    if (chain.length === 0) throw new Error("all search engines are disabled");

    let lastError = null;
    let usedEngine = null;
    let blockedFailure = null;
    let preferredFailure = multiFailure;
    let preferredFailureClass = null;
    let lowQualityFallback = null;
    const attempts = [];
    const failureDetails = [];

    const noteAttempt = (engine, ok, detail = "") => {
      attempts.push({ engine, ok });
      if (!ok && detail) failureDetails.push(detail);
    };
    const appendContentNote = (result, note) => {
      const existing = typeof result.content === "string" ? result.content.trim() : "";
      result.content = existing ? `${existing} ${note}` : note;
    };
    const buildTrace = (engineUsed, result, quality) => ({
      engineUsed,
      latencyMs: Date.now() - searchStartedAt,
      degraded: Boolean(
        quality?.lowConfidence ||
          failureDetails.length > 0 ||
          (engineUsed && preferred !== "auto" && engineUsed !== preferred),
      ),
      fallbackChain: [...new Set(attempts.map((entry) => entry.engine))],
      failureReason: failureDetails.slice(0, 3).join("; ").slice(0, 260),
      resultCount: Array.isArray(result?.sources) ? result.sources.length : 0,
      quality: quality ? { level: quality.level, reasons: quality.reasons } : undefined,
    });
    const finishLowQuality = ({ engine, result, quality }) => {
      clearCooldown(engine);
      result.sources = result.sources.map((s) =>
        s.snippet ? { ...s, snippet: cleanSnippet(s.snippet, snippetCap(engine)) } : s,
      );
      appendContentNote(result, "Note: low-confidence results (" + quality.reasons.join(", ") + ").");
      const cached = { ...result, provider: engine, engine, timeRange: Boolean(timeRange) };
      attachSearchTrace(cached, buildTrace(engine, cached, quality));
      return { ...cached, _cache: "miss", cache: "miss" };
    };

    // 冷却中的引擎本轮跳过
    const cooldownNow = Date.now();
    const cooling = chain.filter((engine) => isCoolingDown(engine, cooldownNow));
    if (cooling.length > 0) {
      chain = chain.filter((engine) => !cooling.includes(engine));
      if (cooling.includes(preferred)) {
        preferredFailure = cooldowns.isSession(preferred) ? "after a terminal quota/auth failure" : "after an anti-bot block";
        preferredFailureClass = "cooldown";
      }
    }
    if (chain.length === 0) throw new Error("all search engines are unavailable (disabled or cooling down)");

    const deadline = Date.now() + budgetMs;
    const retriedEngines = new Set();

    for (let qi = 0; qi < chain.length; qi += 1) {
      const engine = chain[qi];
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        if (lowQualityFallback) return finishLowQuality(lowQualityFallback);
        throw new Error(`search timed out after ${budgetMs / 1000}s`);
      }
      const effSignal = withDeadline(signal, remaining);
      const runner = engineRunners[engine];
      if (runner === undefined) continue;
      try {
        let result = await runEngineOnce(engine, {
          query,
          maxResults,
          cfg,
          timeRange,
          rawTimeRange: request.timeRange,
          signal: effSignal,
        });

        if (Array.isArray(result?.sources) && result.sources.length > 0) {
          result = applyBlockedFilterToResult(result);
        }

        if (Array.isArray(result?.sources) && result.sources.length > 0) {
          const quality = assessResultQuality({ query, sources: result.sources });
          const canRetryQuality = quality.lowConfidence && qi + 1 < chain.length && fallbackOnSet.has("invalid-response");
          if (canRetryQuality) {
            noteAttempt(engine, false, `${engine} [low-confidence] (${quality.reasons.join(", ")})`);
            lastError = new Error(`engine "${engine}" returned low-confidence results (${quality.reasons.join(", ")})`);
            if (!lowQualityFallback || quality.score > lowQualityFallback.quality.score) {
              lowQualityFallback = { engine, result, quality };
            }
            logger?.warn?.(
              `free-search: engine "${engine}" returned low-confidence results (${quality.reasons.join(", ")}), trying next engine`,
            );
            continue;
          }
          noteAttempt(engine, true);
          usedEngine = engine;
          clearCooldown(engine);
          result.sources = result.sources.map((s) =>
            s.snippet ? { ...s, snippet: cleanSnippet(s.snippet, snippetCap(engine)) } : s,
          );
          if (engine !== preferred && preferred !== "auto") {
            if (preferredSkippedReason === "disabled") {
              result.content = `Note: ${preferred} is disabled by configuration, using ${engine}.`;
            } else if (preferredSkippedReason === "time-filter") {
              result.content = `Note: ${preferred} does not support time filtering (timeRange=${timeRangeLabel}), using ${engine}.`;
            } else if (preferredFailure) {
              const label = FAILURE_CLASS_LABELS[preferredFailureClass] ?? FAILURE_CLASS_LABELS.unknown;
              result.content = `Note: ${preferred} ${label} (${preferredFailure}), using ${engine}.`;
            } else {
              result.content = `Note: ${preferred} unavailable or failed, using ${engine}.`;
            }
          }
          if (quality.lowConfidence) {
            appendContentNote(result, "Note: low-confidence results (" + quality.reasons.join(", ") + ").");
          }
          const cached = { ...result, provider: engine, engine, timeRange: Boolean(timeRange) };
          attachSearchTrace(cached, buildTrace(engine, cached, quality));
          if (cacheKey !== null && !quality.lowConfidence) {
            const entryTtlMs = engine !== preferred ? Math.max(cacheTtlMs / 5, 1000) : cacheTtlMs;
            searchCache.set(cacheKey, { value: cached, expiresAt: Date.now() + entryTtlMs });
            if (searchCache.size > CACHE_MAX_ENTRIES) {
              const oldest = searchCache.keys().next().value;
              if (oldest !== undefined) searchCache.delete(oldest);
            }
          }
          return { ...cached, _cache: "miss", cache: "miss" };
        }

        lastError = new Error(`engine "${engine}" returned 0 results`);
        noteAttempt(engine, false, `${engine} [invalid-response] (returned 0 results)`);
        if (engine === preferred) {
          preferredFailure = "returned 0 results";
          preferredFailureClass = "invalid-response";
        }
        if (!fallbackOnSet.has("invalid-response")) {
          blockedFailure = { engine, failure: { class: "invalid-response", message: "returned 0 results" } };
          logger?.warn?.(`free-search: ${engine} returned 0 results and "invalid-response" is not in fallbackOn, stopping`);
          break;
        }
        logger?.warn?.(`free-search: ${engine} returned 0 results, trying next engine`);
      } catch (error) {
        if (error instanceof EngineSkip) {
          lastError = error;
          if (engine === preferred) preferredFailure = error.preferredMessage;
          noteAttempt(engine, false, `${engine} skipped (${error.message})`);
          logger?.warn?.(`free-search: engine "${engine}" skipped (${error.message}), trying next engine`);
          continue;
        }
        lastError = error;
        if (!signal?.aborted && Date.now() >= deadline) {
          if (lowQualityFallback) return finishLowQuality(lowQualityFallback);
          throw new Error(`search timed out after ${budgetMs / 1000}s`);
        }
        const failure = classifyFailure(error);
        const message = redactSecrets(failure.message, environmentSecrets());
        noteAttempt(engine, false, `${engine} [${failure.class}] (${message})`);
        if (engine === preferred) {
          preferredFailure = message;
          preferredFailureClass = failure.class;
        }
        const keyStillUsable = coolKeysForEngine(engine, failure.class, failure.message, failure.rateLimited);
        if (!keyStillUsable) applyFailureCooldown(engine, failure.class, failure.rateLimited, failure.message);
        if (keyStillUsable && isKeyRotationCandidate(error)) {
          logger?.warn?.(`free-search: ${engine} retrying with the next API key (${message})`);
          chain.splice(qi + 1, 0, engine);
          continue;
        }
        if (failure.class === "transient" && !failure.rateLimited && !retriedEngines.has(engine)) {
          retriedEngines.add(engine);
          logger?.warn?.(`free-search: engine "${engine}" failed [transient] (${message}), retrying once`);
          chain.splice(qi + 1, 0, engine);
          continue;
        }
        if (!fallbackOnSet.has(failure.class)) {
          blockedFailure = { engine, failure: { ...failure, message } };
          logger?.warn?.(
            `free-search: engine "${engine}" failed [${failure.class}] (${message}) and "${failure.class}" is not in fallbackOn, stopping`,
          );
          break;
        }
        logger?.warn?.(`free-search: engine "${engine}" failed [${failure.class}] (${message}), trying next engine`);
      }
    }

    if (blockedFailure) {
      throw new Error(
        `search stopped after "${blockedFailure.engine}" failed: ${blockedFailure.failure.message} — the failure class "${blockedFailure.failure.class}" is not enabled in fallbackOn, so no other engine was tried`,
      );
    }
    if (lowQualityFallback) return finishLowQuality(lowQualityFallback);
    throw sanitizeError(lastError ?? new Error("all search engines failed"));
  }

  /** 逐引擎自测工具（free_search_test）：返回各引擎 ok / 条数 / 错误。 */
  async function testEngines({ engines, query } = {}) {
    const cfg = await getConfig();
    latestCfg = cfg;
    const q = String(query ?? "hello world").trim() || "hello world";
    const requested = Array.isArray(engines) && engines.length > 0 ? engines : enabledEngines(effectiveDisabledEngines(cfg), cfg.fallbackOrder, cfg.allowedEngines, cfg.chainEnabled);
    const ids = requested.map((engine) => String(engine ?? "").trim()).filter(Boolean);

    // 引擎之间互不影响：并行探测，单个 15s 超时（诊断面板/命令不用等串行累加）
    return Promise.all(
      ids.map(async (id) => {
        if (!isKnownEngine(id)) {
          return { engine: id, status: "error", error: "unknown engine" };
        }
        try {
          const result = await runEngineOnce(id, {
            query: q,
            maxResults: 3,
            cfg,
            timeRange: undefined,
            rawTimeRange: undefined,
            signal: AbortSignal.timeout(15_000),
          });
          const count = Array.isArray(result?.sources) ? result.sources.length : 0;
          return { engine: id, status: count > 0 ? "ok" : "empty", results: count };
        } catch (error) {
          const failure = classifyFailure(error);
          return {
            engine: id,
            status: "error",
            failureClass: failure.class,
            error: redactSecrets(failure.message, environmentSecrets()).slice(0, 300),
          };
        }
      }),
    );
  }

  return {
    search,
    searchMulti,
    testEngines,
    engineRuntime,
    cooldowns,
    clearCache: () => searchCache.clear(),
    getConfig: () => latestCfg,
  };
}
