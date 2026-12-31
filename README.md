# 免费网络搜索（free-search）— GuaDa 插件

## 移植上游

- **上游项目地址**：<https://github.com/DDDMUC/dsh-free-search>
- **上游版本 / 基线 commit**：`v1.3.7` · `4ee8d77f89857ea644b8cc182f658ba4aa51c7b2`
- **许可**：MIT + NO CLAUDE License（MITNC-1.0），全文见 [LICENSE](./LICENSE)，修改说明见 [NOTICE](./NOTICE)
- **本插件仓库**：<https://github.com/ai-sherry-dev/guada-plugin-free-search>

免 API Key 的多引擎网页搜索与网页抓取插件，移植自
[DDDMUC/dsh-free-search](https://github.com/DDDMUC/dsh-free-search)（v1.3.7）。
上游是为 DeepSeek Harness（DSH）写的；本仓库把其搜索引擎层接到 **GuaDa 外部插件契约**，
不再依赖 DSH/Cordis 运行时。

> 许可证：**MIT + NO CLAUDE License（MITNC-1.0）**，详见 [LICENSE](./LICENSE) 与 [NOTICE](./NOTICE)。
> 衍生作品必须保留原始版权声明、许可全文与 Section 2（NO CLAUDE）条款。

---

## 能力（v0.3.0）

| 工具 / 入口 | 说明 |
|---|---|
| `free_web_search` | 免 Key 多引擎搜索：`query` / `max_results`(1–20) / `engine` / `time_range`(day/week/month/year) / `safe_search`。默认 `auto`（语言池 + 意图重排 + 回退链）；也支持 `engine=multi` 或 `provider=multi` 并发合并。失败按类别分类后自动回退；支持 keyless-first、多 key 轮换、引擎/key 冷却、LRU 缓存、低置信度回退、总预算超时。 |
| `free_web_fetch` | 抓取单个 http(s) URL 并返回可读正文：直连 → 无头浏览器（Chrome/Edge）→ 可选 Exa/Firecrawl → Crawl4AI → 可选 Parallel / DeepSeek 兼容抓取端点；内置 SSRF 防护与域名黑名单。 |
| `free_search_test` | 逐引擎连通性/凭据诊断（并行探测，`ok (n results)` / `empty` / 失败类别）。 |
| `free_search_extra` | 高级模式统一入口（`mode` + 公共字段），11 种模式：<br>· `multi_search`：多引擎并发查询、按 URL 合并去重并按 `multi_policy` 排序（`query` / `engines` / `max_results` / `time_range`）<br>· `domain_search`：垂直领域源直查（`engine` 必填：`pypi` `crates` `github_releases` `arxiv` `crossref` `openalex` `s2` `scholar` `pubmed` `nvd` `osv` `coingecko` `wikidata` `googlenews` 等 40+；`scholar` 支持 `sources`/`sort`/`year_from`/`year_to`）<br>· `scholar_fulltext`：OA 全文提取（`doi` / `url` / `query` / `max_chars`）<br>· `scholar_citations`：参考文献与被引关系（`doi` / `query` / `direction` / `limit`）<br>· `platform_search`：站内搜索（`github` `v2ex` `bilibili` `reddit` `hn` `stackoverflow` `wikipedia` `npm` `youtube` `vimeo` `juejin` `douban` `qiita` `x`）<br>· `video_search`：视频搜索（`bing` / `ddg`）<br>· `weather`：天气与预报（`location` / `days` 1–7）<br>· `research`：搜索 + 抓取多篇正文返回证据包（`query` / `depth` 1–5）<br>· `deep_research`：多子问题检索 + 宿主 LLM 综合成带引用的 Markdown 报告并落盘（`query` / `depth` 1–5；需宿主已配置文本模型，否则自动退回证据包）<br>· `cache_search`：对已抓取页面做全文检索（`query` / `limit`）<br>· `parallel_fetch`：经用户明确同意后把 URL 发给第三方 Parallel 读取全文（`url`，不接受带查询串/凭据的 URL） |
| `/free-search-engine` | 本地斜杠命令：查看当前默认引擎 / 回退链；`/free-search-engine <auto\|multi\|引擎id>` 切换并持久化（`provider`）。 |
| `/free-search-test` | 本地斜杠命令：`/free-search-test [engine ...]` 并行测试引擎连通性（缺省测当前回退链上已就绪引擎，最多 8 个）。 |
| 设置 / 诊断页 | 设置 → 插件 → 免费网络搜索（`settings` slot，`frontend/dist/SettingsPage.js`）：查看引擎状态/Key 配置/冷却/调用统计，逐引擎或批量测试，切换默认引擎（RPC `set_provider`），清空内存缓存（RPC `clear_cache`），预览当前注入提示词。 |

提示词段 `free-search.usage` 按当前配置动态渲染模式与可用引擎，提醒模型结果属于不可信外部内容。

### 引擎

- **内置 40+ 引擎**（`src/upstream/engine_meta.js`）：`bing`、`ddg`、`ddg-lite`、`anysearch`、`searxng`、`degoog`、`exa`、`tavily`、`keenable`、`firecrawl`、`parallel`、`you`、`baidu-html`、`so360`、`sogou`、`wechat`、`toutiao`、`zhipu`、`metaso`、`perplexity`、`deepseek-official`、`deepseek-tools`、`serpbase`、`serper`、`serply`、`google`、`yandex`、`yuanbao`、`doubao`、`zhihu_global`、`zhihu_site`、`specstream`、`tapline`、`searchapi`、`serpapi`、`agy` 等。
- **10 个扩展引擎已合并内置**（上游独立 npm 包 → `src/upstream/engines-ext/`）：
  `brave`、`baidu`（千帆）、`kimi`（Moonshot）、`aliyun`（百炼）、`jina`、`outcrawl`、`tinyfish`、`openai`、`gemini`、`claude`。
  其中 `openai` / `gemini` / `claude` 为**按次计费模型内置搜索**，标记 explicit-only：不进默认回退链、Auto 路由与语言池，必须在 `engine` 参数或 `provider` 中显式选择。
- 扩展引擎配置 key 后自动进入默认链/白名单；`disabledEngines`/`fallbackOrder` 同样适用。

---

## 配置

配置由 `manifest.configSchema` 自动生成插件设置表单（设置 → 插件 → 免费网络搜索），保存后**下一次工具调用立即生效**（无需重载插件）。设置页另提供上面的诊断面板（`settings` slot）。

常用项：

- **默认搜索引擎** `provider`：`auto`（默认）/ `multi` / `bing` / `ddg` / … / `serper` / `brave` / `baidu` / `kimi` / `aliyun` / `openai` / `gemini` / `claude` 等。
- **搜索语言** `lang`、**提示词语言** `promptLanguage`、**安全搜索** `safeSearch`、**Bing 市场** `bingMarket`（默认 `zh-CN`；海外出口 IP 若空结果可留空）。
- **搜索强度** `searchProfile`（`off` / `fast` 8s / `balanced` 15s / `deep` 多引擎合并）与 **搜索总预算** `searchBudgetMs`（0 = 自动，范围 1000–120000）。
- **multi 上限** `multiMaxEngines`（0 = 自动）、`multiMaxResults`（1–100，默认 20）。
- **禁用引擎** `disabledEngines`、**回退顺序** `fallbackOrder`、**屏蔽域名** `blockedDomains`：逗号/换行分隔。
- **缓存** `cache` / `cacheTtl`（0–5 分钟；memory LRU；research/cache_search 用 dataDir 下 sqlite 页面缓存）。
- **免 Key 档优先** `keylessFirst`（对同时有匿名档与 Key 档的引擎先走匿名档，失败再改用 Key）。
- **代理** `searchProxy` / `fetchProxy`；**无头浏览器** `browserFetch` / `browserPath`；**抓取链** `fetchPrefer` / `parallelFetch` / `extract`。
- **扩展引擎 key**（可选，password 字段）：`braveApiKey`、`baiduApiKey`、`kimiApiKey`、`aliyunApiKey`、`jinaApiKey`、`outcrawlApiKey`、`tinyfishApiKey`、`openaiApiKey`、`geminiApiKey`、`claudeApiKey`；模型/端点可选字段 `openaiModel/openaiBaseUrl`、`geminiModel/geminiBaseUrl`、`claudeModel/claudeBaseUrl`。
- **学术源 key**（可选）：`openalexApiKey`、`semanticScholarApiKey`。
- 原有引擎 key：`tavilyApiKey`、`exaApiKey`、`firecrawlApiKey`、`keenableApiKey`、`parallelApiKey`、`anysearchApiKey`、`zhipuApiKey`、`deepseekApiKey`、`deepseekToolsApiKey`、`metasoApiKey`、`serperApiKey`、`serpapiApiKey`、`googleCseApiKey` + `googleCseId`。

> 同一 key 字段支持放多把 key（逗号/分号/换行分隔）做轮换；环境变量（如 `TAVILY_API_KEY`、`BRAVE_API_KEY`）作为兜底。
> 未在表单里暴露的高级键（`searxngInstances`、`degoogInstances`、`zhPool`、`enPool`、`engineAccessPolicy`、`fetchUsesSearchProxy`、`allowFakeIpCidrs` 等）可写入插件设置文件或后续扩展字段。
> `deep_research` 通过宿主 `api.complete()` 调用「模型服务」里第一个可用的文本模型；未配置模型时会自动降级为证据包（`synthesized: no`）。

---

## 目录结构

```
guada-plugin-free-search/
├─ manifest.json          # GuaDa 插件契约 + configSchema + entries.frontend
├─ index.js               # 后端构建产物（CJS 单文件，提交入库；由 src/ 打包）
├─ frontend/
│  ├─ src/settings-page.js   # 设置/诊断页组件源码（IIFE，render function + 共享 Vue）
│  └─ dist/SettingsPage.js   # 前端产物（构建生成，提交入库）
├─ src/
│  ├─ package.json        # {"type":"module"}（上游源码为 ESM）
│  ├─ upstream/           # 上游 dsh-free-search lib/ 的引擎层（未改动或最小改动，MITNC-1.0）
│  │  ├─ engines/         # 40+ 内置搜索引擎实现
│  │  ├─ engines-ext/     # 合并进来的 10 个扩展引擎（brave/baidu/kimi/aliyun/jina/outcrawl/tinyfish/openai/gemini/claude）
│  │  ├─ engine_meta.js   # 引擎能力/默认链/回退清单
│  │  ├─ cooldown.js      # 引擎/key 冷却存储
│  │  ├─ fetch_provider.js / fetch_upstream.js / ssrf.js / proxy*.js / browser_guard.js / html_extract.js
│  │  ├─ domain_engines*.js / scholar_*.js / platform_engines.js / weather.js / quality.js
│  │  └─ result_quality.js / multi_policy.js / serp_engines.js / ...
│  └─ guada/              # GuaDa 适配层
│     ├─ entry.js         # 插件入口：工具包 / 提示词段 / 本地命令 / RPC / settings slot
│     ├─ config.js        # ctx.storage.getData() → 上游风格配置
│     ├─ chains.js        # 白名单 / 回退链 / 语言池路由（含扩展引擎）
│     ├─ extra-engines.js # 扩展引擎汇总/结果归一化
│     ├─ failure.js       # 失败分类（quota/auth/bot-wall/transient/invalid-response）
│     ├─ search-service.js# 无头搜索编排（单引擎回退链 + multi 合并 + testEngines）
│     ├─ fetch-service.js # 抓取质量链接线（fetchPage / fetchRaw）
│     ├─ extra-service.js # 长尾工具（domain/scholar/platform/video/weather/research/deep_research/cache/parallel_fetch）
│     ├─ cache-store.js   # 页面缓存（node:sqlite，写 dataDir，不可用则 no-op）
│     ├─ commands.js      # 本地命令处理（/free-search-engine、/free-search-test）
│     ├─ status.js        # 引擎状态/诊断数据、密钥脱敏、动态提示词文案
│     └─ format.js        # 各工具结果 → Markdown
├─ scripts/build.mjs      # esbuild：src/guada/entry.js → index.js (CJS, external: zod)；同时产出 SettingsPage.js
├─ test/                  # node:test 单测（42 例，全部离线、不依赖宿主）
├─ assets/icon.svg
├─ LICENSE / NOTICE
└─ package.json           # 仅 devDependencies（esbuild、zod 供测试）；运行期零第三方依赖
```

宿主 `zod` 由插件加载器的 `node_modules` 回退解析提供；生产运行不依赖本仓库的 `node_modules`。

---

## 开发

```bash
npm install          # 安装 devDependencies（esbuild、zod）
npm run build        # 生成 index.js（CJS bundle）+ frontend/dist/SettingsPage.js
npm test             # node --test test/*.test.mjs（42 例离线单测）
```

本地联调（dev 模式）：

```bash
# 在 ai_chat/plugins/ 下建 junction / 软链指向本目录，例如 Windows：
cmd //c mklink /J D:\AI\ai_chat\plugins\free-search D:\AI\guada_plugins\guada-plugin-free-search
# 然后让运行中的开发宿主重新扫描（不需要重启 dev）：
curl -X POST http://127.0.0.1:3000/api/v1/plugins/rescan
# 首次安装后插件默认关闭（category=user），在插件页启用或：
curl -X PUT http://127.0.0.1:3000/api/v1/plugins/global -H "Content-Type: application/json" -d '{"pluginId":"free-search","enabled":true}'
```

或走安装协议：`local:D:\AI\guada_plugins\guada-plugin-free-search`。

> 修改 `src/` 或 `frontend/` 后务必先 `npm run build` 再 rescan：宿主加载的是打包后的 `index.js` / `frontend/dist/SettingsPage.js`，
> 热重载按 `manifest + 入口文件 mtime/size` 判断是否重新加载。

---

## 与上游的差异 / 当前范围

已迁移（v0.3.0）：

- 引擎层（`src/upstream/`）：40+ 内置搜索引擎 + 10 个合并的扩展引擎、失败分类/冷却、key 轮换、keyless-first、质量评估、结果缓存、SSRF 防护、抓取质量链、代理。
- 搜索模式：`auto` 单引擎回退链、`multi` 并发合并（`provider=multi` / `searchProfile=deep` / `engine=multi` / `free_search_extra mode=multi_search`）。
- 工具：`free_web_search`、`free_web_fetch`、`free_search_test`、`free_search_extra`（11 种模式）。
- 本地命令：`/free-search-engine`（查看/切换默认引擎）、`/free-search-test`（连通性诊断）。
- 设置 / 诊断 UI：`settings` slot 诊断面板（Vue render-function 组件，共享 `window.__GuaDaShared__`，RPC 后端 `get_status`/`test_engines`/`set_provider`/`clear_cache`）。
- `deep_research`：GuaDa 原生实现 —— 宿主 LLM（`api.complete`）拆解子问题 → 多子问题 `research`（检索 + 抓取）→ 合并来源 → LLM 综合 Markdown 报告 → 保存到 `dataDir/reports/`；LLM 不可用/失败自动退回证据包。上游依赖 DSH 外部研究扩展包 + `research_host` 子代理会话桥，GuaDa 无对应宿主机制，故改为本实现。
- `parallel_fetch`：仅当模型显式调用时把 URL 发给 Parallel（用户确认由对话完成；不支持上游 DSH 的 `tools/post-execute` 审批钩子与 `parallelFetch:"ask"` 状态机）。
- 数据：冷却状态与页面缓存写 `ctx.storage.dataDir`（`cooldowns.json` / `fetch-cooldowns.json` / `research.db` / `reports/`），不写安装目录或 home 下其他产品目录。
- 最小修补（见 NOTICE）：`src/upstream/engines/shared.js` 的 `fetchHtml/fetchHtmlWithRetry` 在传入的 signal 已 abort 时立即失败，不再把已取消请求重试 3 次（否则总预算超时后仍会挂 30s+）。

未迁移（依赖 DSH 宿主机制，无对应物）：

- 上游 Web 设置页（React，复杂表单/提示词分页/扩展在线安装/升级迁移）—— 由 GuaDa `configSchema` 表单 + 本设置诊断面板替代。
- 上游活动面板 / `sessionProjections` 搜索动态记录。
- 上游扩展引擎在线安装（`pnpm add` 到 DSH profile）—— 扩展引擎已改为内置。
- 上游基于外部研究扩展 + DSH 子代理的 `deep_research` 编排（本插件用上述 GuaDa 原生实现替代）。

已知边界：

- 扩展引擎的 `openai` / `gemini` / `claude` 按次计费，只有显式指定 `engine`/`provider` 才会运行。
- 密码字段由宿主明文保存于本机插件设置，请勿在共享机器上使用（设置页 RPC 不返回明文 key）。
- 无头浏览器抓取依赖本机 Chrome/Edge（Windows 自动探测常见安装路径），如需指定路径用 `browserPath`。
- `node:sqlite` 不可用的运行时（部分 Electron 构建）页面缓存自动降级为 no-op，`cache_search` 返回空并附提示，其他功能不受影响。
- `parallel_fetch` 不会发送带查询串的 URL（避免泄露签名/令牌）；拒绝私网/loopback/凭据 URL 与黑名单域名。
