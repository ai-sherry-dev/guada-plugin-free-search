/**
 * 引擎白名单 / 回退链 / 语言池路由的等价实现。
 *
 * 与上游 lib/index.js 中的同名逻辑保持一致（扣除 DSH 外部扩展引擎部分），
 * 这样默认链、白名单、语言分池与 auto 路由的行为和上游一致。
 */
import {
  ALL_ENGINES,
  DEFAULT_CHAIN_ENABLED,
  EXPLICIT_ONLY_ENGINES,
  FALLBACK_CATALOG,
  TIME_ENGINES,
} from "../upstream/engine_meta.js";
import { classifyIntent, preferForIntent } from "../upstream/intent.js";
import {
  EXTRA_DEFAULT_CHAIN,
  EXTRA_ENGINE_IDS,
  EXTRA_EXPLICIT_ONLY_ENGINES,
  EXTRA_TIME_ENGINES,
} from "./extra-engines.js";

export const SEARCH_MODES = ["auto", "multi"];

/** 全部已知引擎 = 上游内置 + 合并进来的 10 个扩展引擎。 */
export const KNOWN_ENGINE_IDS = [...ALL_ENGINES, ...EXTRA_ENGINE_IDS];

/** 完整回退优先级清单（内置 + 扩展）。 */
const FALLBACK_CATALOG_ALL = [...FALLBACK_CATALOG, ...EXTRA_ENGINE_IDS.filter((id) => !FALLBACK_CATALOG.includes(id))];

export const isKnownEngine = (id) => typeof id === "string" && KNOWN_ENGINE_IDS.includes(id);
export const isTimeEngine = (id) => TIME_ENGINES.includes(id) || EXTRA_TIME_ENGINES.includes(id);
export const isExplicitOnlyEngine = (id) =>
  EXPLICIT_ONLY_ENGINES.includes(id) || EXTRA_EXPLICIT_ONLY_ENGINES.includes(id);

export const FAILURE_CLASSES = ["quota", "auth", "bot-wall", "transient", "invalid-response", "unknown"];
export const DEFAULT_FALLBACK_ON = [...FAILURE_CLASSES];

export const normalizeFallbackOn = (value) => {
  if (!Array.isArray(value)) return [...DEFAULT_FALLBACK_ON];
  return [...new Set(value.filter((cls) => FAILURE_CLASSES.includes(cls)))];
};

export const DEFAULT_ALLOWED_ENGINES = [
  "ddg",
  "ddg-lite",
  "bing",
  "anysearch",
  "searxng",
  "exa",
  "tavily",
  "keenable",
  "firecrawl",
  "parallel",
  "you",
  "baidu-html",
  "so360",
  "sogou",
  "wechat",
  "toutiao",
];

const normalizeDisabledEngines = (value) => {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter(isKnownEngine))];
};

const normalizeAllowedEngines = (value) => {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter(isKnownEngine))];
};

const normalizeLanguageList = (value) => {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter(isKnownEngine))];
};

/**
 * 首装（allowedEngines / disabledEngines 都为空）用 DEFAULT_ALLOWED_ENGINES；
 * 只写了 disabledEngines 的旧配置按黑名单反推；显式白名单直接生效。
 */
export function effectiveAllowedEngines(config) {
  const raw = config?.allowedEngines;
  const allowed = normalizeAllowedEngines(raw);
  if (allowed.length > 0) return allowed;
  const disabled = new Set(normalizeDisabledEngines(config?.disabledEngines));
  if (disabled.size > 0) return KNOWN_ENGINE_IDS.filter((engine) => !disabled.has(engine));
  if (Array.isArray(raw) && raw.length > 0) return KNOWN_ENGINE_IDS.slice();
  const seeded = [...DEFAULT_ALLOWED_ENGINES, ...EXTRA_DEFAULT_CHAIN].filter((engine) => isKnownEngine(engine));
  return [...new Set(seeded)].length > 0 ? [...new Set(seeded)] : KNOWN_ENGINE_IDS.slice();
}

export function effectiveDisabledEngines(config) {
  const allowed = new Set(effectiveAllowedEngines(config));
  return KNOWN_ENGINE_IDS.filter((engine) => !allowed.has(engine));
}

export function normalizeFallbackOrder(value) {
  const configured = Array.isArray(value) ? value.filter(isKnownEngine) : [];
  const unique = [...new Set(configured)];
  if (unique.length === 0) return FALLBACK_CATALOG_ALL.slice();
  const seen = new Set(unique);
  return [...unique, ...FALLBACK_CATALOG_ALL.filter((id) => !seen.has(id))];
}

export function normalizeChainEnabled(value) {
  if (!Array.isArray(value) || value.length === 0) return [...new Set([...DEFAULT_CHAIN_ENABLED, ...EXTRA_DEFAULT_CHAIN])];
  const unique = [...new Set(value.filter(isKnownEngine))];
  // 与上游一致：已保存的链配置里没有新加入的扩展引擎时补进去（显式专用除外）
  for (const id of EXTRA_DEFAULT_CHAIN) {
    if (!unique.includes(id)) unique.push(id);
  }
  return unique;
}

export function hasCustomFallbackOrder(value) {
  if (!Array.isArray(value) || value.length === 0) return false;
  const normalized = normalizeFallbackOrder(value);
  return normalized.some((engine, index) => engine !== FALLBACK_CATALOG_ALL[index]);
}

export function enabledEngines(disabledEngines, fallbackOrder = [], allowedEngines = [], chainEnabled = []) {
  const disabled = new Set(normalizeDisabledEngines(disabledEngines));
  const allowed = normalizeAllowedEngines(allowedEngines);
  const order = normalizeFallbackOrder(fallbackOrder);
  const onChain = new Set(normalizeChainEnabled(chainEnabled));
  return order.filter(
    (engine) => onChain.has(engine) && !disabled.has(engine) && (allowed.length === 0 || allowed.includes(engine)),
  );
}

// ---- 语言分池（与上游一致） ----
const DEFAULT_ZH_POOL = ["bing", "anysearch", "exa", "tavily"];
const DEFAULT_EN_POOL = ["bing", "exa", "tavily"];
const isCjkQuery = (query) => /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(String(query ?? ""));
const POOL_POLICIES = ["off", "auto", "multi"];

export function normalizePoolPolicy(value) {
  const id = String(value ?? "").trim().toLowerCase();
  return POOL_POLICIES.includes(id) ? id : "off";
}

export function normalizeLanguagePool(value, fallback, poolPolicy = "off") {
  const allowBilled = normalizePoolPolicy(poolPolicy) !== "off";
  const configured = normalizeLanguageList(value).filter(
    (engine) => allowBilled || !isExplicitOnlyEngine(engine),
  );
  return configured.length > 0 ? configured : [...fallback];
}

export function languagePool(query, { zhPool, enPool, poolPolicy } = {}) {
  return isCjkQuery(query)
    ? normalizeLanguagePool(zhPool, DEFAULT_ZH_POOL, poolPolicy)
    : normalizeLanguagePool(enPool, DEFAULT_EN_POOL, poolPolicy);
}

/**
 * provider=auto 的智能路由：语言池作路由头 → 意图重排 → 时间过滤前置 →
 * 链上其余引擎按回退顺序补齐。
 */
export function routeEngines(
  query,
  { timeRange, disabledEngines = [], fallbackOrder = [], allowedEngines = [], chainEnabled = [], zhPool, enPool, poolPolicy } = {},
) {
  const enabled = enabledEngines(disabledEngines, fallbackOrder, allowedEngines, chainEnabled);
  const enabledSet = new Set(enabled);
  const hasCustomOrder = hasCustomFallbackOrder(fallbackOrder);

  const routeHead = languagePool(query, { zhPool, enPool, poolPolicy }).filter((engine) => enabledSet.has(engine));
  const head = routeHead.slice();
  const routerHead = hasCustomOrder ? head : preferForIntent(head, classifyIntent(query));

  let ordered;
  if (timeRange) {
    const timeHead = routerHead.filter((engine) => isTimeEngine(engine));
    const timeOthers = enabled.filter((engine) => isTimeEngine(engine) && !routerHead.includes(engine));
    const nonTimeHead = routerHead.filter((engine) => !isTimeEngine(engine));
    ordered = [...timeHead, ...timeOthers, ...nonTimeHead];
  } else {
    ordered = [...routerHead];
  }
  const remaining = enabled.filter((engine) => !ordered.includes(engine));
  return [...ordered, ...remaining];
}

/** provider=auto 场景下实际可用（在链上且未禁用）的引擎列表（提示词展示用）。 */
export function enabledEnginesForConfig(cfg) {
  const disabled = effectiveDisabledEngines(cfg);
  const enabled = enabledEngines(disabled, cfg.fallbackOrder, cfg.allowedEngines, cfg.chainEnabled);
  return enabled.filter((engine) => !isExplicitOnlyEngine(engine));
}
