/**
 * 上游 dsh-free-search 的 10 个可选扩展引擎（独立 npm 包 → 合并进本插件内置）。
 *
 * 每个模块导出 `freeSearchEngine`（apiVersion 1）：
 *   { id, label, link, time, explicitOnly?, requiresKey, keyFallbacks?, options?, search(ctx) }
 * 这里只做汇总和 GuaDa 侧需要的元数据映射。
 */
import { freeSearchEngine as brave } from "../upstream/engines-ext/brave.js";
import { freeSearchEngine as baidu } from "../upstream/engines-ext/baidu.js";
import { freeSearchEngine as kimi } from "../upstream/engines-ext/kimi.js";
import { freeSearchEngine as aliyun } from "../upstream/engines-ext/aliyun.js";
import { freeSearchEngine as jina } from "../upstream/engines-ext/jina.js";
import { freeSearchEngine as outcrawl } from "../upstream/engines-ext/outcrawl.js";
import { freeSearchEngine as tinyfish } from "../upstream/engines-ext/tinyfish.js";
import { freeSearchEngine as openai } from "../upstream/engines-ext/openai.js";
import { freeSearchEngine as gemini } from "../upstream/engines-ext/gemini.js";
import { freeSearchEngine as claude } from "../upstream/engines-ext/claude.js";

export const EXTRA_ENGINES = [brave, baidu, kimi, aliyun, jina, outcrawl, tinyfish, openai, gemini, claude];

export const EXTRA_ENGINE_IDS = EXTRA_ENGINES.map((engine) => engine.id);

export const EXTRA_ENGINE_MAP = new Map(EXTRA_ENGINES.map((engine) => [engine.id, engine]));

/** 支持时间过滤的扩展引擎。 */
export const EXTRA_TIME_ENGINES = EXTRA_ENGINES.filter((engine) => engine.time === true).map((engine) => engine.id);

/** 按次计费的模型内置搜索：只能显式选择，不进入自动回退链 / 自动路由。 */
export const EXTRA_EXPLICIT_ONLY_ENGINES = EXTRA_ENGINES.filter((engine) => engine.explicitOnly === true).map(
  (engine) => engine.id,
);

/** 默认进入回退链/默认白名单的扩展引擎（排除显式专用）。 */
export const EXTRA_DEFAULT_CHAIN = EXTRA_ENGINE_IDS.filter((id) => !EXTRA_EXPLICIT_ONLY_ENGINES.includes(id));

/** 环境变量名 → 本插件 configSchema 字段名（与上游 legacy 字段命名一致）。 */
export const EXTRA_KEY_SETTINGS = {
  BRAVE_API_KEY: "braveApiKey",
  BAIDU_API_KEY: "baiduApiKey",
  MOONSHOT_API_KEY: "kimiApiKey",
  DASHSCOPE_API_KEY: "aliyunApiKey",
  JINA_API_KEY: "jinaApiKey",
  OUTCRAWL_API_KEY: "outcrawlApiKey",
  TINYFISH_API_KEY: "tinyfishApiKey",
  OPENAI_API_KEY: "openaiApiKey",
  GEMINI_API_KEY: "geminiApiKey",
  ANTHROPIC_API_KEY: "claudeApiKey",
};

/** 把扩展引擎返回的结果归一化成 `{ sources, truncated }`（与上游 normalizeEngineResult 等价）。 */
export function normalizeExtraEngineResult(result, cap) {
  if (result === null || typeof result !== "object") return null;
  const rows = result.sources;
  if (!Array.isArray(rows)) return null;
  const sources = [];
  for (const row of rows) {
    if (row === null || typeof row !== "object") continue;
    const url = typeof row.url === "string" ? row.url.trim() : "";
    if (!url) continue;
    const source = { url, title: String(row.title ?? ""), snippet: String(row.snippet ?? "") };
    if (typeof row.publishedAt === "string" && row.publishedAt) source.publishedAt = row.publishedAt;
    sources.push(source);
    if (sources.length >= cap) break;
  }
  return { sources, truncated: result.truncated === true };
}
