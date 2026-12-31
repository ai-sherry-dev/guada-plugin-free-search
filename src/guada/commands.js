/**
 * 动作型本地斜杠命令（PluginApi v6 `ctx.commands.registerLocal`）：
 *  - /free-search-engine [auto|multi|<engine-id>]  查看 / 切换默认搜索引擎
 *  - /free-search-test [engine ...]                 测试引擎连通性（诊断）
 *
 * 命令不进 LLM 上下文、不落用户消息；结果文本通过 LocalCommandResult.text 返回。
 * 写设置走 `ctx.storage.setValue`（由入口把 storage 传进来）。
 */
import { formatEngineTests } from "./format.js";
import { effectiveAllowedEngines, isKnownEngine, normalizeChainEnabled } from "./chains.js";
import { defaultTestableEngines, ENGINE_LABELS, providerOptions } from "./status.js";

const MAX_TEST_ENGINES = 8;

export function createLocalCommands({ storage, getConfig, searchService }) {
  const options = providerOptions();

  return [
    {
      name: "free-search-engine",
      description: "查看或切换免费网络搜索的默认引擎：/free-search-engine [auto|multi|<engine-id>]",
      handler: async (ctx) => {
        const arg = String(ctx?.args ?? "").trim().toLowerCase();
        const cfg = (await getConfig()) || {};
        const current = String(cfg.provider ?? "auto") || "auto";

        if (!arg) {
          const allowed = new Set(effectiveAllowedEngines(cfg));
          const chain = normalizeChainEnabled(cfg.chainEnabled).filter((id) => allowed.has(id));
          return {
            text: [
              `free-search 当前引擎：${current}`,
              `回退链引擎：${chain.join(", ") || "（无）"}`,
              "切换用法：/free-search-engine <auto|multi|引擎id>（例如 /free-search-engine bing）",
              `可选值：${options.join(", ")}`,
            ].join("\n"),
            data: { provider: current, chain },
          };
        }

        if (!options.includes(arg)) {
          return {
            text: `未知引擎 "${arg}"。可选值：${options.join(", ")}`,
            data: { ok: false, error: "unknown-engine", arg },
          };
        }
        if (arg !== "auto" && arg !== "multi" && !isKnownEngine(arg)) {
          return { text: `未知引擎 "${arg}"`, data: { ok: false, error: "unknown-engine", arg } };
        }
        await storage.setValue("provider", arg);
        return {
          text: `free-search 默认引擎已切换为：${arg}（${ENGINE_LABELS[arg] ?? arg}），下一次搜索生效。`,
          data: { ok: true, provider: arg, previous: current },
        };
      },
    },
    {
      name: "free-search-test",
      description: "测试免费网络搜索各引擎连通性：/free-search-test [engine ...]",
      handler: async (ctx) => {
        const arg = String(ctx?.args ?? "").trim().toLowerCase();
        const cfg = (await getConfig()) || {};
        const query = "hello world";
        let engines;
        if (arg) {
          engines = [...new Set(arg.split(/[\s,，]+/).map((entry) => entry.trim()).filter(Boolean))];
          for (const id of engines) {
            if (id === "auto" || !isKnownEngine(id)) {
              return { text: `未知引擎 "${id}"。请填写引擎 id（如 bing、ddg、brave）。`, data: { ok: false, error: "unknown-engine", arg: id } };
            }
          }
          if (engines.length > MAX_TEST_ENGINES) engines = engines.slice(0, MAX_TEST_ENGINES);
        } else {
          engines = defaultTestableEngines(cfg, MAX_TEST_ENGINES);
          if (engines.length === 0) {
            return { text: "当前没有可测试的引擎（回退链为空或引擎都缺少 API Key）。", data: { ok: true, rows: [] } };
          }
        }
        const rows = await searchService.testEngines({ engines, query });
        return { text: formatEngineTests(rows, { query }), data: { ok: true, rows } };
      },
    },
  ];
}
