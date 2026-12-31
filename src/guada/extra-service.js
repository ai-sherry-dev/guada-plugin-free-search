/**
 * 长尾工具服务（P2）：multi / domain / scholar / platform / video / weather /
 * research / cache_search 的无头实现，从上游 MCP server（lib/mcp_server.js）的
 * 同名工具适配而来。
 *
 * 与上游差异：
 *  - 凭据来自插件配置字段（或环境变量兜底），不依赖 MCP 进程环境变量；
 *  - 页面缓存写到插件 dataDir（`ctx.storage.dataDir`），不写 ~/.cache/dsh-free-search；
 *  - research 的网页抓取复用本插件的 fetch-service（同一套 SSRF/代理引导/质量链）。
 */
import fs from "node:fs";
import path from "node:path";

import { DOMAIN_CREDENTIALS, ENGINES } from "../upstream/domain_engines.js";
import { runScholarFulltext } from "../upstream/scholar_fulltext.js";
import { runScholarCitations } from "../upstream/scholar_citations.js";
import { fetchWeather, formatWeather } from "../upstream/weather.js";
import { PLATFORMS, searchBingVideos, searchDdgVideos, searchPlatform } from "../upstream/platform_engines.js";
import { assessEvidenceQuality } from "../upstream/quality.js";
import { callParallel } from "../upstream/fetch_upstream.js";
import { assertPublicUrl } from "../upstream/ssrf.js";
import { isDomainBlocked, normalizeDomainList } from "../upstream/domain_filter.js";
import { sliceByCodePoint } from "../upstream/safe_text.js";
import { createPageCache } from "./cache-store.js";
import { formatResearch } from "./format.js";

const DOMAIN_ENGINE_IDS = Object.keys(ENGINES);
const PLATFORM_IDS = Object.keys(PLATFORMS);
const PARALLEL_MAX_TEXT = 20_000;
const DEEP_RESEARCH_MAX_SOURCE_CHARS = 14_000;

const clamp = (value, min, max, fallback) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.floor(n), min), max);
};

/** 合并外部取消信号与单次 LLM 调用超时。 */
function combineSignal(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeout;
  if (typeof AbortSignal.any === "function") return AbortSignal.any([signal, timeout]);
  return timeout;
}

/** 从模型返回文本中解析 JSON 字符串数组（容错代码块包裹与多余文字）。 */
export function parseSubQuestions(text, cap = 5) {
  const raw = String(text ?? "").trim();
  if (!raw) return [];
  const candidates = [];
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
  if (fenced) candidates.push(fenced[1].trim());
  candidates.push(raw);
  const firstBracket = raw.indexOf("[");
  const lastBracket = raw.lastIndexOf("]");
  if (firstBracket >= 0 && lastBracket > firstBracket) candidates.push(raw.slice(firstBracket, lastBracket + 1));
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (Array.isArray(parsed)) {
        const items = parsed
          .map((item) => (typeof item === "string" ? item : item && typeof item === "object" ? item.query ?? item.question ?? "" : ""))
          .map((item) => String(item ?? "").trim())
          .filter(Boolean);
        if (items.length > 0) return [...new Set(items)].slice(0, cap);
      }
    } catch {
      /* 尝试下一个候选 */
    }
  }
  return [];
}

/** 文件系统安全的片段（允许中文），与上游 deep_research.slugify 同思路。 */
function slugify(text, max = 40) {
  const cleaned = String(text ?? "")
    .normalize("NFKC")
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const sliced = cleaned.slice(0, max).trim();
  const base = (sliced || "report").replace(/[. ]+$/g, "") || "report";
  return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(base) ? `report-${base}` : base;
}

function stamp(date) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

/** 把报告写到 dataDir/reports/<timestamp>-<slug>.md（不写安装目录）。 */
function writeReportFile(dataDir, value) {
  if (!dataDir) return "";
  const dir = path.join(dataDir, "reports");
  fs.mkdirSync(dir, { recursive: true });
  const base = `${stamp(new Date())}-${slugify(value.question)}`;
  let target = path.join(dir, `${base}.md`);
  for (let i = 2; fs.existsSync(target) && i < 1000; i += 1) target = path.join(dir, `${base}-${i}.md`);
  const header = [
    `# Deep Research: ${value.question}`,
    "",
    `- date: ${new Date().toISOString()}`,
    `- model: ${value.model || "(none)"}`,
    `- synthesized: ${value.synthesized ? "yes" : "no"}`,
    `- sub-questions: ${value.subQuestions.length}`,
    `- sources: ${value.sources.length}`,
    "",
    "---",
    "",
  ].join("\n");
  const sourceList = value.sources
    .map((source, index) => `${index + 1}. [${source.title || source.url}](${source.url})`)
    .join("\n");
  fs.writeFileSync(target, `${header}${value.report}\n\n---\n\n## Sources\n\n${sourceList}\n`, "utf8");
  return target;
}

/** 环境变量名 → 配置字段（与上游 DOMAIN_CREDENTIALS.settings 对齐）。 */
const ENV_SETTINGS = {
  OPENALEX_API_KEY: "openalexApiKey",
  SEMANTIC_SCHOLAR_API_KEY: "semanticScholarApiKey",
};

export function createExtraService({
  getConfig,
  logger = console,
  dataDir,
  searchService,
  fetchService,
  complete,
  parallelCall = callParallel,
  validateUrl = assertPublicUrl,
} = {}) {
  const cache = createPageCache(dataDir);
  let latestCfg = null;

  async function currentConfig() {
    const cfg = (await getConfig()) || {};
    latestCfg = cfg;
    return cfg;
  }

  async function resolveEnv(envName) {
    const cfg = latestCfg || (await getConfig()) || {};
    const settingsKey = ENV_SETTINGS[envName];
    const fromCfg = settingsKey ? String(cfg[settingsKey] ?? "").trim() : "";
    return fromCfg || String(process.env[envName] ?? "").trim();
  }

  // ---------- multi_search ----------
  async function multiSearch(args = {}, signal) {
    return searchService.searchMulti(
      {
        query: args.query,
        engines: args.engines,
        maxResults: args.maxResults ?? args.max_results,
        timeRange: args.timeRange ?? args.time_range,
      },
      signal,
    );
  }

  // ---------- domain_search ----------
  async function domainSearch(args = {}) {
    const query = String(args.query ?? "").trim();
    if (!query) throw new Error("query is required");
    const engine = String(args.engine ?? "").trim();
    if (!engine) {
      throw new Error(`engine is required (one of: ${DOMAIN_ENGINE_IDS.join(", ")})`);
    }
    if (!Object.hasOwn(ENGINES, engine)) {
      throw new Error(`unknown domain engine "${engine}" (use one of: ${DOMAIN_ENGINE_IDS.join(", ")})`);
    }
    const ref = DOMAIN_CREDENTIALS[engine];
    const apiKey = ref ? await resolveEnv(ref.env) : "";
    const credential = async (id) => {
      const sourceRef = DOMAIN_CREDENTIALS[id];
      return sourceRef ? resolveEnv(sourceRef.env) : "";
    };
    const options = { credential };
    if (apiKey) options.apiKey = apiKey;
    if (args.sources !== undefined) options.sources = args.sources;
    if (args.sort !== undefined) options.sort = args.sort;
    if (args.yearFrom !== undefined) options.yearFrom = args.yearFrom;
    if (args.yearTo !== undefined) options.yearTo = args.yearTo;
    if (args.maxResults !== undefined) options.maxResults = args.maxResults;
    if (typeof ENGINES[engine].runDetailed === "function") {
      const detail = await ENGINES[engine].runDetailed(query, options);
      return { engine, query, sources: detail.sources, coverage: detail.coverage };
    }
    const sources = await ENGINES[engine].run(query, options);
    return { engine, query, sources: Array.isArray(sources) ? sources : [] };
  }

  // ---------- scholar_fulltext ----------
  async function scholarFulltext(args = {}, signal) {
    const openAlexApiKey = await resolveEnv("OPENALEX_API_KEY");
    return runScholarFulltext(
      {
        doi: args.doi,
        url: args.url,
        query: args.query,
        maxChars: args.maxChars ?? args.max_chars,
      },
      {
        openAlexApiKey,
        fetchText: async (url) => {
          const fetched = await fetchService.fetchRaw(url, signal);
          return { text: fetched.content, url: fetched.url, statusCode: fetched.statusCode };
        },
      },
    );
  }

  // ---------- scholar_citations ----------
  async function scholarCitations(args = {}) {
    const s2ApiKey = await resolveEnv("SEMANTIC_SCHOLAR_API_KEY");
    return runScholarCitations(
      {
        doi: args.doi,
        query: args.query,
        direction: args.direction,
        limit: args.limit,
      },
      { s2ApiKey },
    );
  }

  // ---------- weather ----------
  async function weather(args = {}, signal) {
    const location = String(args.location ?? "").trim();
    if (!location) throw new Error("location is required");
    const days = clamp(args.days ?? 3, 1, 7, 3);
    const cfg = latestCfg || (await currentConfig());
    const lang = String(args.lang ?? cfg.lang ?? "zh").trim().toLowerCase() || "zh";
    const value = await fetchWeather(location, days, lang, signal);
    return formatWeather(value, lang);
  }

  // ---------- platform_search ----------
  async function platformSearch(args = {}, signal) {
    const query = String(args.query ?? "").trim();
    if (!query) throw new Error("query is required");
    const platform = String(args.platform ?? "").trim().toLowerCase();
    if (!platform) throw new Error(`platform is required (one of: ${PLATFORM_IDS.join(", ")})`);
    if (!Object.hasOwn(PLATFORMS, platform)) {
      throw new Error(`unknown platform "${platform}" (use one of: ${PLATFORM_IDS.join(", ")})`);
    }
    const maxResults = clamp(args.maxResults ?? args.max_results ?? 5, 1, 10, 5);
    const cfg = latestCfg || (await currentConfig());
    const lang = String(args.lang ?? cfg.lang ?? "zh").trim().toLowerCase() || "zh";
    const result = await searchPlatform(platform, query, maxResults, signal, lang);
    return { platform, query, sources: Array.isArray(result?.sources) ? result.sources : [] };
  }

  // ---------- video_search ----------
  async function videoSearch(args = {}, signal) {
    const query = String(args.query ?? "").trim();
    if (!query) throw new Error("query is required");
    const limit = clamp(args.maxResults ?? args.max_results ?? 5, 1, 10, 5);
    const requested = String(args.source ?? "").trim().toLowerCase();
    const order = requested === "bing" || requested === "ddg" ? [requested] : ["bing", "ddg"];
    const cfg = latestCfg || (await currentConfig());
    const lang = String(cfg.lang ?? "zh").trim().toLowerCase() || "zh";
    const collected = [];
    const used = [];
    const errors = [];
    for (const source of order) {
      try {
        const result =
          source === "bing"
            ? await searchBingVideos(query, limit, { lang }, signal)
            : await searchDdgVideos(query, limit, signal);
        if ((result?.sources ?? []).length > 0) used.push(source);
        collected.push(...(result?.sources ?? []));
        if (collected.length >= limit) break;
      } catch (error) {
        errors.push(`${source}: ${error?.message ?? String(error)}`);
      }
    }
    const sources = [];
    const seen = new Set();
    for (const source of collected) {
      if (!source?.url || seen.has(source.url)) continue;
      seen.add(source.url);
      sources.push(source);
      if (sources.length >= limit) break;
    }
    if (sources.length === 0) throw new Error(`video search failed: ${errors.join("; ") || "no results"}`);
    return { provider: used.join("+") || "video", query, sources };
  }

  // ---------- research ----------
  async function research(args = {}, signal) {
    const question = String(args.query ?? args.question ?? "").trim();
    if (!question) throw new Error("query is required");
    const depth = clamp(args.depth ?? 3, 1, 5, 3);
    const search = await searchService.searchMulti(
      { query: question, maxResults: Math.min(12, 3 + depth * 2) },
      signal,
    );
    const notes = [...(search.errors ?? [])];
    const maxDocuments = Math.min(8, 1 + depth);
    const candidates = search.sources.slice(0, maxDocuments);
    const perDocumentChars = Math.min(8000, 900 + depth * 1200);
    const settled = await Promise.allSettled(
      candidates.map(async (source) => {
        const fetched = await fetchService.fetchRaw(source.url, signal);
        if (!fetched.content) throw new Error(`no readable text (HTTP ${fetched.statusCode || "?"})`);
        try {
          cache.put(fetched.url, source.title || "", fetched.content);
        } catch {
          /* 缓存失败不影响研究结果 */
        }
        return {
          url: fetched.url,
          title: source.title || "",
          status: fetched.statusCode,
          truncated: fetched.content.length > perDocumentChars,
          content: fetched.content.slice(0, perDocumentChars),
        };
      }),
    );
    const documents = [];
    settled.forEach((entry, index) => {
      if (entry.status === "fulfilled") {
        documents.push(entry.value);
      } else {
        notes.push(`fetch failed for ${candidates[index].url}: ${entry.reason?.message ?? String(entry.reason)}`);
      }
    });
    const estimatedTokens = Math.ceil(documents.reduce((total, doc) => total + doc.content.length, 0) / 4);
    return {
      question,
      engines: search.engines.join(", "),
      sources: search.sources,
      documents,
      notes,
      estimatedTokens,
      quality: assessEvidenceQuality({ sources: search.sources, documents, notes }),
    };
  }

  // ---------- cache_search ----------
  async function cacheSearch(args = {}) {
    const query = String(args.query ?? "").trim();
    if (!query) throw new Error("query is required");
    const limit = clamp(args.limit ?? 8, 1, 20, 8);
    if (!cache.available()) {
      return { query, hits: [], note: "page cache is unavailable (node:sqlite not available in this runtime)" };
    }
    return { query, hits: cache.search(query, limit) };
  }

  // ---------- deep_research（GuaDa 原生：多子问题检索 + 宿主 LLM 综合报告） ----------
  async function deepResearch(args = {}, signal) {
    const query = String(args.query ?? "").trim();
    if (!query) throw new Error("query is required");
    const depth = clamp(args.depth ?? 2, 1, 5, 2);
    const cfg = latestCfg || (await currentConfig());
    const zh = String(cfg.lang ?? "zh").toLowerCase() === "zh";
    const notes = [];
    const canUseLlm = typeof complete === "function";
    if (!canUseLlm) notes.push("LLM unavailable: host did not expose a text model (using evidence-pack report)");

    // 1) 规划子问题（LLM 不可用/失败时回退为原始问题）
    let subQuestions = [query];
    let model = "";
    if (canUseLlm) {
      const plannerSystem = zh
        ? "你是一名严谨的研究规划助手。只输出一个 JSON 字符串数组，不要输出解释或 Markdown。"
        : "You are a rigorous research planner. Output only a JSON array of strings, no prose or markdown.";
      const plannerPrompt = zh
        ? `请把下面的研究问题拆解为 ${Math.min(5, 1 + depth)} 个互补的、适合搜索引擎检索的子查询（保留原问题的关键实体与限定词）。\n\n研究问题：${query}`
        : `Break the research question below into ${Math.min(5, 1 + depth)} complementary, search-engine-friendly sub-queries (keep key entities and constraints).\n\nQuestion: ${query}`;
      try {
        const plan = await complete({
          system: plannerSystem,
          prompt: plannerPrompt,
          maxTokens: 400,
          temperature: 0.2,
          signal: combineSignal(signal, 45_000),
          purpose: "free-search:deep-research-plan",
        });
        model = String(plan?.model ?? "");
        const parsed = parseSubQuestions(plan?.text, 5);
        if (parsed.length > 0) subQuestions = parsed;
      } catch (error) {
        notes.push(`planner unavailable: ${error?.message ?? String(error)}`);
      }
    }

    // 2) 每个子问题跑一次 research（检索 + 抓取正文），并发 2 组
    const packs = [];
    for (let i = 0; i < subQuestions.length; i += 2) {
      const batch = subQuestions.slice(i, i + 2);
      const settled = await Promise.allSettled(batch.map((sub) => research({ query: sub, depth: 1 }, signal)));
      settled.forEach((entry, index) => {
        if (entry.status === "fulfilled") packs.push(entry.value);
        else notes.push(`sub-query "${batch[index]}" failed: ${entry.reason?.message ?? String(entry.reason)}`);
      });
    }

    // 3) 合并来源 / 文档（按 URL 去重）
    const sourceMap = new Map();
    const documentMap = new Map();
    for (const pack of packs) {
      for (const source of pack.sources ?? []) {
        if (source?.url && !sourceMap.has(source.url)) sourceMap.set(source.url, source);
      }
      for (const doc of pack.documents ?? []) {
        if (doc?.url && !documentMap.has(doc.url)) documentMap.set(doc.url, doc);
      }
    }
    const sources = [...sourceMap.values()];
    const documents = [...documentMap.values()];
    const quality = assessEvidenceQuality({ sources, documents, notes });

    // 4) 模型综合报告（失败/无模型时退回确定性证据包）
    let report = "";
    let synthesized = false;
    if (canUseLlm && documents.length > 0) {
      const cappedDocs = documents.slice(0, 10);
      let budget = DEEP_RESEARCH_MAX_SOURCE_CHARS;
      const docBlocks = [];
      for (const doc of cappedDocs) {
        if (budget <= 0) break;
        const content = doc.content.slice(0, Math.min(doc.content.length, budget));
        budget -= content.length;
        docBlocks.push(`### ${doc.title || doc.url}\n${doc.url}\n${content}`);
      }
      const sourceLines = sources
        .slice(0, 25)
        .map((source, index) => `[${index + 1}] ${source.title || source.url} - ${source.url}${source.publishedAt ? ` (${source.publishedAt})` : ""}`)
        .join("\n");
      const synthSystem = zh
        ? "你是一名严谨的研究分析员。基于给定的网页来源与文档撰写中文 Markdown 研究报告：先给结论摘要，再分点论述，用 [n] 标注来源编号，不确定或来源冲突之处要明确说明，不要编造来源之外的事实。"
        : "You are a rigorous research analyst. Write a Markdown research report based on the given sources and documents: start with a summary, then structured findings, cite sources as [n], flag uncertainty or conflicts, and never invent facts beyond the provided material.";
      const synthPrompt = zh
        ? `研究问题：${query}\n\n子问题：\n${subQuestions.map((q, i) => `${i + 1}. ${q}`).join("\n")}\n\n来源列表：\n${sourceLines}\n\n文档正文：\n${docBlocks.join("\n\n")}`
        : `Research question: ${query}\n\nSub-questions:\n${subQuestions.map((q, i) => `${i + 1}. ${q}`).join("\n")}\n\nSources:\n${sourceLines}\n\nDocuments:\n${docBlocks.join("\n\n")}`;
      try {
        const synthesis = await complete({
          system: synthSystem,
          prompt: synthPrompt,
          maxTokens: 2500,
          temperature: 0.2,
          signal: combineSignal(signal, 90_000),
          purpose: "free-search:deep-research-synthesize",
        });
        const text = String(synthesis?.text ?? "").trim();
        if (text) {
          report = text;
          synthesized = true;
          model = String(synthesis?.model ?? model);
        }
      } catch (error) {
        notes.push(`synthesis unavailable: ${error?.message ?? String(error)}`);
      }
    }
    if (!report) {
      const engines = packs.map((pack) => pack.engines).filter(Boolean).join(", ");
      report = formatResearch({
        question: query,
        engines,
        sources,
        documents,
        notes,
        estimatedTokens: Math.ceil(documents.reduce((total, doc) => total + doc.content.length, 0) / 4),
        quality,
      });
    }

    // 5) 落盘（dataDir/reports）
    let savedPath = "";
    try {
      savedPath = writeReportFile(dataDir, { question: query, report, sources, model, synthesized, subQuestions });
    } catch (error) {
      notes.push(`save failed: ${error?.message ?? String(error)}`);
    }

    return {
      question: query,
      subQuestions,
      report,
      sources,
      documents,
      notes,
      quality,
      synthesized,
      model,
      savedPath,
    };
  }

  // ---------- parallel_fetch（显式调用才发送 URL 给 Parallel） ----------
  async function parallelFetch(args = {}, signal) {
    const raw = String(args.url ?? "").trim();
    if (!raw) throw new Error("url is required");
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      throw new Error("invalid URL");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("only http(s) URLs are supported");
    }
    if (parsed.username || parsed.password) {
      throw new Error("URLs with credentials are not sent to Parallel");
    }
    // 与上游一致：带查询串的 URL 可能含签名/令牌，不发送给第三方
    if (parsed.search) {
      throw new Error("URLs with query strings are not sent to Parallel");
    }
    parsed.hash = "";
    const href = parsed.href;

    const cfg = latestCfg || (await currentConfig());
    if (isDomainBlocked(href, normalizeDomainList(cfg.blockedDomains))) {
      throw new Error("blocked domain");
    }
    await validateUrl(href, { allowedCidrs: cfg.allowFakeIpCidrs ?? [] });

    const key =
      String(cfg.parallelApiKey ?? "").trim() || String(process.env.PARALLEL_API_KEY ?? "").trim();
    let text = "";
    try {
      text = String((await parallelCall(href, key, signal)) ?? "");
    } catch (error) {
      throw new Error(`Parallel fetch failed: ${error?.message ?? String(error)}`);
    }
    if (!text.trim()) throw new Error("Parallel returned no text");
    const sliced = sliceByCodePoint(text, PARALLEL_MAX_TEXT);
    return { url: href, text: sliced, truncated: sliced.length < text.length, keyed: key !== "" };
  }

  return {
    multiSearch,
    domainSearch,
    scholarFulltext,
    scholarCitations,
    weather,
    platformSearch,
    videoSearch,
    research,
    cacheSearch,
    deepResearch,
    parallelFetch,
    cache,
  };
}
