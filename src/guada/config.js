/**
 * GuaDa 插件配置 → 上游 free-search 风格的配置对象。
 *
 * 宿主把 manifest.configSchema 表单的值按 key 存在 `plugin:<id>` 设置分组里，
 * 由 `ctx.storage.getData()` 读取（PluginApi v6）。这里负责把表单里的 textarea（逗号/换行分隔的列表）
 * 与缺省值归一化成搜索服务认识的形状；未在表单里暴露的键原样透传，便于高级用户
 * 直接改设置文件或沿用手写 JSON 配置。
 */

const text = (value, fallback = "") =>
  value === undefined || value === null ? fallback : String(value).trim();

const bool = (value, fallback) => {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const lowered = value.trim().toLowerCase();
    if (lowered === "true" || lowered === "1") return true;
    if (lowered === "false" || lowered === "0") return false;
  }
  return fallback;
};

const number = (value, fallback) => {
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

/** 列表字段：接受数组或逗号/分号/空白分隔的字符串。 */
export const listOf = (value) => {
  if (Array.isArray(value)) {
    return [...new Set(value.map((entry) => String(entry ?? "").trim()).filter(Boolean))];
  }
  if (typeof value !== "string") return [];
  return [...new Set(value.split(/[\s,;，；]+/).map((entry) => entry.trim()).filter(Boolean))];
};

/** 上游 Config schema 中与搜索/抓取相关的缺省值（与 lib/index.js:1899 对齐）。 */
export const DEFAULT_CONFIG = Object.freeze({
  provider: "auto",
  lang: "zh",
  promptLanguage: "en",
  safeSearch: "off",
  bingMarket: "zh-CN",
  region: "",
  searchProfile: "off",
  searchBudgetMs: 0,
  cache: true,
  cacheTtl: 5,
  keylessFirst: true,
  blockedDomains: [],
  disabledEngines: [],
  allowedEngines: [],
  fallbackOrder: [],
  chainEnabled: [],
  fallbackOn: undefined,
  zhPool: [],
  enPool: [],
  poolPolicy: "off",
  multiMaxEngines: 0,
  multiMaxResults: 20,
  multiMinSources: 1,
  searxngInstances: [],
  degoogInstances: [],
  searchProxy: "",
  fetchProxy: "",
  fetchUsesSearchProxy: false,
  browserFetch: true,
  browserPath: "",
  browserProxy: "system",
  extract: "off",
  fetchPrefer: "exa",
  parallelFetch: "off",
  allowFakeIpCidrs: [],
  engineAccessPolicy: {},
  searxngBearerToken: "",
  degoogApiKey: "",
  metasoScope: "webpage",
  zhipuSearchEngine: "search_std",
  yandexFolderId: "",
  yandexSearchType: "auto",
  yuanbaoMode: 0,
  yuanbaoSite: "",
  googleCseId: "",
  perplexityBaseUrl: "",
  perplexityModel: "",
  deepseekToolsBaseUrl: "",
  deepseekFetchBaseUrl: "",
  snippetMaxChars: 600,
  snippetBudgetChars: 0,
  deepseekToolsMinScore: undefined,
  tavilyBaseUrl: "",
});

const LIST_KEYS = new Set([
  "blockedDomains",
  "disabledEngines",
  "allowedEngines",
  "fallbackOrder",
  "chainEnabled",
  "zhPool",
  "enPool",
  "searxngInstances",
  "degoogInstances",
  "allowFakeIpCidrs",
]);

/** 归一化 GuaDa 侧原始配置。保持纯函数，方便单测。 */
export function normalizeConfig(raw = {}) {
  const source = raw && typeof raw === "object" ? raw : {};
  const cfg = { ...DEFAULT_CONFIG, ...source };

  cfg.provider = text(cfg.provider, DEFAULT_CONFIG.provider) || "auto";
  cfg.lang = text(cfg.lang, DEFAULT_CONFIG.lang).toLowerCase() || "zh";
  cfg.promptLanguage = text(cfg.promptLanguage, DEFAULT_CONFIG.promptLanguage).toLowerCase() || "en";
  cfg.safeSearch = text(cfg.safeSearch, DEFAULT_CONFIG.safeSearch).toLowerCase() || "off";
  cfg.bingMarket = text(cfg.bingMarket, "");
  cfg.region = text(cfg.region, "");
  cfg.searchProfile = text(cfg.searchProfile, "off").toLowerCase() || "off";
  cfg.searchBudgetMs = Math.max(0, number(cfg.searchBudgetMs, 0));
  cfg.multiMaxEngines = Math.max(0, number(cfg.multiMaxEngines, 0));
  cfg.multiMaxResults = Math.min(Math.max(number(cfg.multiMaxResults, 20), 1), 100);
  cfg.multiMinSources = Math.max(1, number(cfg.multiMinSources, 1));
  cfg.cache = bool(cfg.cache, true);
  cfg.cacheTtl = Math.min(Math.max(number(cfg.cacheTtl, 5), 0), 5);
  cfg.keylessFirst = bool(cfg.keylessFirst, true);
  cfg.fallbackOn = cfg.fallbackOn === undefined || cfg.fallbackOn === null || cfg.fallbackOn === ""
    ? undefined
    : listOf(cfg.fallbackOn);
  cfg.searchProxy = text(cfg.searchProxy, "");
  cfg.fetchProxy = text(cfg.fetchProxy, "");
  cfg.fetchUsesSearchProxy = bool(cfg.fetchUsesSearchProxy, false);
  cfg.browserFetch = bool(cfg.browserFetch, true);
  cfg.browserPath = text(cfg.browserPath, "");
  cfg.browserProxy = text(cfg.browserProxy, "system") || "system";
  cfg.extract = text(cfg.extract, "off") || "off";
  cfg.fetchPrefer = text(cfg.fetchPrefer, "exa") === "firecrawl" ? "firecrawl" : "exa";
  cfg.parallelFetch = text(cfg.parallelFetch, "off").toLowerCase() || "off";
  cfg.engineAccessPolicy =
    cfg.engineAccessPolicy && typeof cfg.engineAccessPolicy === "object" && !Array.isArray(cfg.engineAccessPolicy)
      ? cfg.engineAccessPolicy
      : {};
  cfg.snippetMaxChars = Math.max(0, number(cfg.snippetMaxChars, 600));
  cfg.snippetBudgetChars = Math.max(0, number(cfg.snippetBudgetChars, 0));

  for (const key of LIST_KEYS) {
    cfg[key] = listOf(cfg[key]);
  }
  // fallbackOn 空/未配置 = 所有失败类别都允许回退（undefined 让 normalizeFallbackOn 走默认集）
  const fallbackOnList = source.fallbackOn === undefined || source.fallbackOn === null || source.fallbackOn === ""
    ? []
    : listOf(source.fallbackOn);
  cfg.fallbackOn = fallbackOnList.length > 0 ? fallbackOnList : undefined;
  return cfg;
}

/** 配置读取封装：每次调用重新读宿主设置（ctx.storage.getData），做到「改完保存即生效」。 */
export function createConfigReader(storage, logger) {
  return async () => {
    let raw = {};
    try {
      raw = (await storage?.getData()) || {};
    } catch (error) {
      logger?.warn?.(`read plugin config failed: ${error?.message ?? error}`);
    }
    return normalizeConfig(raw);
  };
}
