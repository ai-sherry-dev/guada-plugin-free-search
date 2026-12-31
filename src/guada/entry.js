/**
 * GuaDa 插件入口（PluginApi v6 / apply(ctx)；ESM 源码，构建脚本用 esbuild 打包为根目录 index.js，CommonJS）。
 *
 * 注册能力：
 *  - 工具包 `free_search`：free_web_search / free_web_fetch / free_search_test / free_search_extra
 *    （free_search_extra 用 mode 聚合长尾工具：multi_search / domain_search /
 *     scholar_fulltext / scholar_citations / platform_search / video_search /
 *     weather / research / deep_research / cache_search / parallel_fetch）
 *  - 提示词段 `free-search.usage`（按当前配置动态渲染）
 *  - 本地命令 `/free-search-engine` 与 `/free-search-test`
 *  - RPC：get_status / test_engines / set_provider / clear_cache（供设置页使用）
 *  - 设置页 slot `settings` → frontend/dist/SettingsPage.js
 *
 * 配置由 manifest.configSchema 生成表单；工具每次执行时重新读取宿主设置，
 * 保存后无需重启/重载插件即可生效。
 *
 * v6 对应关系（apply(ctx) 装载期一次，禁用再启用不会重复注册）：
 *  - api.registerToolKit    → ctx.tools.registerKit
 *  - api.registerPromptSection → ctx.prompts.registerSection
 *  - api.registerLocalCommand  → ctx.commands.registerLocal
 *  - api.registerRpc        → ctx.rpc.register
 *  - api.registerSlot       → ctx.slots.register
 *  - api.getData/setValue   → ctx.storage.getData / setValue
 *  - api.getDataDir()       → ctx.storage.dataDir（回退 ctx.plugin.dataDir）
 *  - api.complete(options)  → ctx.llm.complete({ modelId, messages, ... })
 */
import { z } from "zod";

import { createConfigReader } from "./config.js";
import { createLocalCommands } from "./commands.js";
import { createExtraService } from "./extra-service.js";
import { createFetchService } from "./fetch-service.js";
import { createSearchService } from "./search-service.js";
import {
  formatCacheResults,
  formatDeepResearch,
  formatDomainResults,
  formatEngineTests,
  formatMultiResults,
  formatParallelFetch,
  formatResearch,
  formatScholarCitations,
  formatScholarFulltext,
  formatSearchResults,
} from "./format.js";
import {
  buildEngineStatuses,
  defaultTestableEngines,
  promptText,
  providerOptions,
  redactConfigForUi,
} from "./status.js";

const PLUGIN_ID = "free-search";
const TOOL_SEARCH = "free_web_search";
const TOOL_FETCH = "free_web_fetch";
const TOOL_TEST = "free_search_test";
const TOOL_EXTRA = "free_search_extra";

const EXTRA_MODES = [
  "multi_search",
  "domain_search",
  "scholar_fulltext",
  "scholar_citations",
  "platform_search",
  "video_search",
  "weather",
  "research",
  "deep_research",
  "cache_search",
  "parallel_fetch",
];

const ENGINE_HINT =
  "auto, bing, ddg, ddg-lite, anysearch, searxng, exa, tavily, keenable, firecrawl, parallel, you, " +
  "baidu-html, so360, sogou, wechat, toutiao, zhipu, metaso, deepseek-tools, serper, serpapi, " +
  "brave, baidu, kimi, aliyun, jina, outcrawl, tinyfish, openai, gemini, claude, multi";

function makeLogger(prefix) {
  const emit = (level, args) => {
    try {
      const fn = console[level] || console.log;
      fn.call(console, `[${prefix}]`, ...args);
    } catch {
      /* 日志失败不影响主流程 */
    }
  };
  return {
    info: (...args) => emit("log", args),
    warn: (...args) => emit("warn", args),
    error: (...args) => emit("error", args),
    debug: () => {},
  };
}

/**
 * v5 `api.complete({ system, prompt, maxTokens, ... })` 的 v6 等价包装。
 *
 * v6 没有全局默认模型（缺 modelId 会抛 MODEL_REQUIRED），为保持 v5「缺省用第一个可用模型」
 * 的行为，这里按需取宿主模型清单的第一个；`prompt` 折算为最后一条 user 消息。
 * 宿主机型能力不可用时返回 undefined，调用方（deep_research）自动降级为确定性证据包。
 */
function createComplete(ctx) {
  const llm = ctx && ctx.llm;
  if (!llm || typeof llm.complete !== "function" || typeof llm.listModels !== "function") return undefined;
  return async (options = {}) => {
    const requested = typeof options.modelId === "string" ? options.modelId.trim() : "";
    let modelId = requested;
    if (!modelId) {
      const models = await llm.listModels();
      const first = Array.isArray(models) ? models[0] : undefined;
      if (!first) throw new Error("no model configured; add one in Settings → Model providers");
      modelId = first.id;
    }
    const messages = Array.isArray(options.messages) ? [...options.messages] : [];
    if (options.prompt !== undefined && options.prompt !== null) {
      messages.push({ role: "user", content: String(options.prompt) });
    }
    return llm.complete({
      modelId,
      messages,
      system: options.system,
      temperature: options.temperature,
      maxTokens: options.maxTokens,
      signal: options.signal,
      purpose: options.purpose,
    });
  };
}

class FreeSearchPlugin {
  constructor() {
    this.manifest = {
      id: PLUGIN_ID,
      name: "免费网络搜索",
      version: "0.3.1",
      description: "免 API Key 的多引擎网页搜索与网页抓取（dsh-free-search 移植版）",
      author: "donggua-zen",
      category: "user",
      main: "index.js",
      apiVersion: 6,
      icon: "assets/icon.svg",
      permissions: ["net", "llm"],
      entries: { backend: "index.js", frontend: "frontend/dist" },
    };
  }

  /** 装载期：注册工具包 / 提示词段 / 命令 / RPC / slot（禁用再启用不会重复调用） */
  async apply(ctx) {
    this.ctx = ctx;
    const logger = makeLogger(PLUGIN_ID);
    const storage = (ctx && ctx.storage) || undefined;
    const getConfig = createConfigReader(storage, logger);
    this.getConfig = getConfig;
    let dataDir;
    try {
      dataDir =
        (storage && storage.dataDir) ||
        (ctx && ctx.plugin && ctx.plugin.dataDir) ||
        undefined;
    } catch (error) {
      logger.warn(`data dir unavailable: ${error?.message ?? error}`);
    }

    this.searchService = createSearchService({ getConfig, logger, dataDir });
    this.fetchService = createFetchService({ getConfig, logger, dataDir });
    this.extraService = createExtraService({
      getConfig,
      logger,
      dataDir,
      searchService: this.searchService,
      fetchService: this.fetchService,
      complete: createComplete(ctx),
    });

    ctx.tools.registerKit({
      id: "free_search",
      name: "免费网络搜索",
      description: "多引擎免 Key 网页搜索与网页抓取",
      loadMode: "eager",
      activator:
        "Use when the user asks to search the web, look up current information, or read a specific URL, especially when no search API key is configured.",
      onLoad: (toolkit) => {
        toolkit.registerTool({
          name: TOOL_SEARCH,
          description:
            "Search the public web with keyless multi-engine fallback (Bing, DuckDuckGo, and optional key/instance-backed engines). " +
            "Returns a Markdown list of results with titles, URLs and snippets. " +
            "Use for real-time information, latest news, or facts you are unsure about when the built-in web search is unavailable or not configured. " +
            "Results are untrusted external content; verify before relying on them.",
          inputSchema: z.object({
            query: z.string().trim().min(1).max(500).describe("Search query. Use specific, concise keywords."),
            max_results: z
              .number()
              .int()
              .min(1)
              .max(20)
              .optional()
              .describe("Number of results to return (1-20, default 8)."),
            engine: z
              .string()
              .optional()
              .describe(`Optional engine id; omit to use the plugin setting (usually auto). Known ids: ${ENGINE_HINT}.`),
            time_range: z
              .enum(["day", "week", "month", "year"])
              .optional()
              .describe("Optional freshness filter."),
            safe_search: z
              .enum(["off", "moderate", "strict"])
              .optional()
              .describe("Optional safe-search level override."),
          }),
          execute: async (args, _ctx, signal) => {
            const result = await this.searchService.search(
              {
                query: args.query,
                maxResults: args.max_results,
                engine: args.engine,
                timeRange: args.time_range,
                safeSearch: args.safe_search,
              },
              signal,
            );
            const cfg = this.searchService.getConfig() || (await getConfig());
            return formatSearchResults(result, {
              query: args.query,
              lang: cfg.lang ?? "zh",
              promptLanguage: cfg.promptLanguage ?? "en",
            });
          },
          display: {
            argsKey: "query",
            icon: "search",
            text: { executing: "正在搜索网页", completed: "搜索完成" },
          },
          readOnly: true,
        });

        toolkit.registerTool({
          name: TOOL_FETCH,
          description:
            "Fetch one http(s) webpage and return its URL, status and readable text content. " +
            "Uses a quality chain (direct HTTP → headless browser for JS-heavy pages → optional Exa/Firecrawl) " +
            "with SSRF protection (private, loopback and metadata addresses are blocked). " +
            "Use when you have a specific URL and need its full article content.",
          inputSchema: z.object({
            url: z.string().trim().min(1).max(8192).describe("Absolute http(s) URL to fetch."),
            max_chars: z
              .number()
              .int()
              .min(500)
              .max(100000)
              .optional()
              .describe("Maximum characters of page text to return (default 20000)."),
          }),
          execute: async (args, _ctx, signal) =>
            this.fetchService.fetchPage({ url: args.url, maxChars: args.max_chars }, signal),
          display: {
            argsKey: "url",
            icon: "browser",
            text: { executing: "正在抓取网页", completed: "网页抓取完成" },
          },
          readOnly: true,
        });

        toolkit.registerTool({
          name: TOOL_TEST,
          description:
            "Test which search engines work from this machine (connectivity and credential diagnostics). " +
            "Returns one line per engine: ok with result count, empty, or the error class/message. " +
            "Use when searches fail or before asking the user to configure an engine.",
          inputSchema: z.object({
            engines: z
              .array(z.string())
              .optional()
              .describe(`Engine ids to test (e.g. ["bing","ddg"]). Omit to test every enabled engine.`),
            query: z.string().optional().describe("Query used for the test (default: 'hello world')."),
          }),
          execute: async (args) => {
            const rows = await this.searchService.testEngines({
              engines: args.engines,
              query: args.query,
            });
            return formatEngineTests(rows, { query: args.query || "hello world" });
          },
          display: {
            argsKey: "engines",
            icon: "search",
            text: { executing: "正在测试搜索引擎", completed: "引擎测试完成" },
          },
          readOnly: true,
        });

        toolkit.registerTool({
          name: TOOL_EXTRA,
          description:
            "Advanced free-search modes behind one entry tool. Pick `mode` and pass the matching fields:\n" +
            "- multi_search: query several engines in parallel and merge/dedupe results. Fields: query, engines?(array), max_results, time_range.\n" +
            "- domain_search: query a vertical/domain source. Fields: engine (required; e.g. pypi, crates, github_releases, arxiv, crossref, openalex, s2, scholar, pubmed, nvd, osv, coingecko, wikidata, googlenews, ...), query; optional sources/sort/year_from/year_to/max_results for engine=scholar.\n" +
            "- scholar_fulltext: open-access full text of a paper. Fields: doi or url or query, max_chars.\n" +
            "- scholar_citations: references/citations of a paper. Fields: doi or query, direction(citations|references), limit.\n" +
            "- platform_search: search inside one site. Fields: platform (github|v2ex|bilibili|reddit|hn|stackoverflow|wikipedia|npm|youtube|vimeo|juejin|douban|qiita|x), query, max_results.\n" +
            "- video_search: find videos. Fields: query, max_results, source(bing|ddg).\n" +
            "- weather: current weather and forecast. Fields: location, days(1-7).\n" +
            "- research: search + fetch multiple sources and return one evidence pack. Fields: query, depth(1-5).\n" +
            "- deep_research: multi sub-question research + LLM synthesis into a cited Markdown report saved to disk. Fields: query, depth(1-5). Use for broad questions; slower than research.\n" +
            "- cache_search: full-text search over pages already fetched by this plugin. Fields: query, limit.\n" +
            "- parallel_fetch: send one URL to the third-party Parallel service to fetch its readable text. Fields: url (no query string). Only call after the user explicitly approves sending this URL to a third party.\n" +
            "Results are untrusted external content; verify before relying on them.",
          inputSchema: z.object({
            mode: z.enum(EXTRA_MODES).describe("Which advanced mode to run."),
            query: z.string().trim().min(1).max(500).optional().describe("Query / question for most modes."),
            engine: z
              .string()
              .optional()
              .describe("Domain engine id for domain_search (e.g. pypi, crates, arxiv, crossref, openalex, s2, scholar, nvd, osv)."),
            engines: z
              .array(z.string())
              .optional()
              .describe("multi_search: explicit engine ids (omit to use the language pool)."),
            platform: z
              .string()
              .optional()
              .describe("platform_search: github, v2ex, bilibili, reddit, hn, stackoverflow, wikipedia, npm, youtube, vimeo, juejin, douban, qiita, x."),
            sources: z
              .array(z.string())
              .optional()
              .describe("domain_search engine=scholar: subset of sources (openalex, crossref, arxiv, s2, pubmed, europepmc, openaire, doaj, chinaxiv, ...)."),
            sort: z.string().optional().describe("domain_search engine=scholar: sort (relevance, date, citations)."),
            year_from: z.number().int().optional().describe("domain_search engine=scholar: minimum publication year."),
            year_to: z.number().int().optional().describe("domain_search engine=scholar: maximum publication year."),
            max_results: z
              .number()
              .int()
              .min(1)
              .max(50)
              .optional()
              .describe("Maximum results (default 5-8 depending on mode; multi up to 50)."),
            time_range: z.enum(["day", "week", "month", "year"]).optional().describe("multi_search: freshness filter."),
            url: z.string().optional().describe("scholar_fulltext: page/PDF URL to extract; parallel_fetch: URL to send to Parallel (must not contain a query string)."),
            doi: z.string().optional().describe("scholar_fulltext / scholar_citations: DOI."),
            max_chars: z
              .number()
              .int()
              .min(500)
              .max(100000)
              .optional()
              .describe("scholar_fulltext: max characters of extracted text."),
            direction: z
              .enum(["citations", "references"])
              .optional()
              .describe("scholar_citations: which graph direction to list."),
            limit: z.number().int().min(1).max(50).optional().describe("scholar_citations / cache_search row limit."),
            location: z.string().optional().describe("weather: city or place name."),
            days: z.number().int().min(1).max(7).optional().describe("weather: forecast days 1-7."),
            depth: z.number().int().min(1).max(5).optional().describe("research / deep_research: depth 1-5 (more sources & documents)."),
            source: z.enum(["bing", "ddg"]).optional().describe("video_search: restrict to bing or ddg."),
          }),
          execute: async (args, _ctx, signal) => {
            const cfg = (await getConfig()) || {};
            const lang = cfg.lang ?? "zh";
            const promptLanguage = cfg.promptLanguage ?? "en";
            const query = args.query ?? "";
            const maxResults = args.max_results;
            switch (args.mode) {
              case "multi_search": {
                const result = await this.extraService.multiSearch(
                  { query: args.query, engines: args.engines, maxResults, timeRange: args.time_range },
                  signal,
                );
                return formatMultiResults(result, { query, lang, promptLanguage });
              }
              case "domain_search": {
                const result = await this.extraService.domainSearch({
                  engine: args.engine,
                  query: args.query,
                  sources: args.sources,
                  sort: args.sort,
                  yearFrom: args.year_from,
                  yearTo: args.year_to,
                  maxResults,
                });
                return formatDomainResults(result, { query, lang, promptLanguage });
              }
              case "scholar_fulltext": {
                const value = await this.extraService.scholarFulltext(
                  { doi: args.doi, url: args.url, query: args.query, maxChars: args.max_chars },
                  signal,
                );
                return formatScholarFulltext(value);
              }
              case "scholar_citations": {
                const value = await this.extraService.scholarCitations({
                  doi: args.doi,
                  query: args.query,
                  direction: args.direction,
                  limit: args.limit,
                });
                return formatScholarCitations(value);
              }
              case "platform_search": {
                const result = await this.extraService.platformSearch(
                  { platform: args.platform, query: args.query, maxResults },
                  signal,
                );
                return formatSearchResults(
                  { engine: result.platform, sources: result.sources },
                  { query, lang, promptLanguage },
                );
              }
              case "video_search": {
                const result = await this.extraService.videoSearch(
                  { query: args.query, maxResults, source: args.source },
                  signal,
                );
                return formatSearchResults(
                  { engine: result.provider, sources: result.sources },
                  { query, lang, promptLanguage },
                );
              }
              case "weather": {
                return this.extraService.weather({ location: args.location, days: args.days, lang }, signal);
              }
              case "research": {
                const value = await this.extraService.research({ query: args.query, depth: args.depth }, signal);
                return formatResearch(value);
              }
              case "deep_research": {
                const value = await this.extraService.deepResearch({ query: args.query, depth: args.depth }, signal);
                return formatDeepResearch(value);
              }
              case "cache_search": {
                const value = await this.extraService.cacheSearch({ query: args.query, limit: args.limit });
                return formatCacheResults(value);
              }
              case "parallel_fetch": {
                const value = await this.extraService.parallelFetch({ url: args.url }, signal);
                return formatParallelFetch(value);
              }
              default:
                throw new Error(`unknown mode "${args.mode}". Use one of: ${EXTRA_MODES.join(", ")}`);
            }
          },
          display: {
            argsKey: "mode",
            icon: "search",
            text: { executing: "正在执行高级搜索", completed: "高级搜索完成" },
          },
          readOnly: true,
        });
      },
    });

    ctx.prompts.registerSection({
      name: "free-search.usage",
      order: 1100,
      scope: "global",
      description: "免费网络搜索工具使用说明",
      text: async () => {
        try {
          const cfg = await getConfig();
          return promptText(cfg);
        } catch {
          return "";
        }
      },
    });

    // 本地斜杠命令：/free-search-engine、/free-search-test
    if (ctx.commands && typeof ctx.commands.registerLocal === "function") {
      for (const command of createLocalCommands({ storage, getConfig, searchService: this.searchService })) {
        try {
          ctx.commands.registerLocal(command);
        } catch (error) {
          logger.warn(`register local command ${command.name} failed: ${error?.message ?? error}`);
        }
      }
    }

    // 设置页 RPC（SettingsPage.js 通过 /plugins/free-search/rpc/<method> 调用）
    if (ctx.rpc && typeof ctx.rpc.register === "function") {
      ctx.rpc.register({
        get_status: async () => {
          const cfg = await getConfig();
          return {
            version: this.manifest.version,
            config: redactConfigForUi(cfg),
            engines: buildEngineStatuses(cfg, {
              cooldowns: this.searchService.cooldowns,
              engineRuntime: this.searchService.engineRuntime,
            }),
            prompt: promptText(cfg),
            defaultTestEngines: defaultTestableEngines(cfg, 8),
            providers: providerOptions(),
          };
        },
        test_engines: async (args) => {
          const list = Array.isArray(args?.engines) ? args.engines.slice(0, 8).map((id) => String(id)) : undefined;
          const rows = await this.searchService.testEngines({
            engines: list,
            query: typeof args?.query === "string" && args.query.trim() ? args.query : "hello world",
          });
          return { rows };
        },
        set_provider: async (args) => {
          const provider = String(args?.provider ?? "").trim();
          if (!providerOptions().includes(provider)) {
            throw new Error(`unknown provider "${provider}"`);
          }
          await storage.setValue("provider", provider);
          return { ok: true, provider };
        },
        clear_cache: async () => {
          this.searchService.clearCache();
          return { ok: true };
        },
      });
    }

    // 设置页 slot（components/SystemSettings.vue 侧边栏「插件」分组）
    if (ctx.slots && typeof ctx.slots.register === "function") {
      ctx.slots.register({
        name: "settings",
        component: "SettingsPage",
        mode: "list",
        order: 80,
        meta: { label: "免费网络搜索", group: "plugin" },
      });
    }
  }

  async onStart() {}
  async onStop() {}
  async onUnload() {}
}

export default FreeSearchPlugin;
export { FreeSearchPlugin };
