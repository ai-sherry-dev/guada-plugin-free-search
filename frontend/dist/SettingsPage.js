/* Built from frontend/src/settings-page.js by scripts/build.mjs — do not edit directly. */
/* 免费网络搜索（free-search）— 设置 / 诊断页（render-function 组件）
 *
 * 产物契约：IIFE，执行时调用 window.__GuaDaModuleLoader__.register('free-search:SettingsPage', { default })。
 * Vue 与 pluginApi 从 window.__GuaDaShared__ 读取，不打包。
 */
(function () {
  "use strict";

  var shared = window.__GuaDaShared__;
  if (!shared || !shared.vue || !shared.pluginApi) {
    console.error("[free-search] shared runtime is missing");
    return;
  }

  var h = shared.vue.h;
  var ref = shared.vue.ref;
  var onMounted = shared.vue.onMounted;

  var PLUGIN_ID = "free-search";

  var S = {
    root: { padding: "16px 20px", fontSize: "13px", lineHeight: "1.65", color: "var(--gd-color-text)", maxWidth: "960px" },
    title: { fontSize: "16px", fontWeight: 600, margin: "0 0 4px" },
    desc: { margin: "0 0 14px", opacity: 0.7 },
    card: { border: "1px solid var(--gd-color-border, rgba(127,127,127,.25))", borderRadius: "10px", padding: "12px 14px", marginBottom: "12px" },
    cardTitle: { fontWeight: 600, marginBottom: "8px", fontSize: "14px" },
    hint: { opacity: 0.65, fontSize: "12px", margin: "4px 0 8px" },
    row: { display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap", marginTop: "8px" },
    select: { padding: "5px 8px", borderRadius: "8px", border: "1px solid var(--gd-color-border, rgba(127,127,127,.35))", background: "var(--gd-color-secondary-surface, transparent)", color: "inherit", fontSize: "13px", minWidth: "220px" },
    btn: { padding: "5px 12px", borderRadius: "8px", border: "1px solid var(--gd-color-border, rgba(127,127,127,.35))", background: "var(--gd-color-secondary-surface, transparent)", color: "inherit", cursor: "pointer", fontSize: "13px" },
    btnSmall: { padding: "2px 8px", borderRadius: "6px", border: "1px solid var(--gd-color-border, rgba(127,127,127,.35))", background: "transparent", color: "inherit", cursor: "pointer", fontSize: "12px" },
    btnPrimary: { padding: "5px 12px", borderRadius: "8px", border: "1px solid transparent", background: "var(--gd-color-primary, #2563eb)", color: "#fff", cursor: "pointer", fontSize: "13px" },
    badge: { display: "inline-block", padding: "0 6px", borderRadius: "999px", fontSize: "11px", lineHeight: "18px", border: "1px solid var(--gd-color-border, rgba(127,127,127,.35))", marginRight: "4px", whiteSpace: "nowrap" },
    ok: { color: "#16a34a", fontWeight: 600 },
    bad: { color: "#dc2626", fontWeight: 600 },
    muted: { opacity: 0.6 },
    err: { color: "var(--gd-color-danger, #dc2626)", marginBottom: "10px" },
    msg: { fontSize: "12px", marginLeft: "6px", opacity: 0.8 },
    list: { maxHeight: "420px", overflowY: "auto", marginTop: "8px", border: "1px solid var(--gd-color-border, rgba(127,127,127,.18))", borderRadius: "8px" },
    engineRow: { display: "flex", alignItems: "center", gap: "8px", padding: "5px 10px", borderBottom: "1px dashed var(--gd-color-border, rgba(127,127,127,.18))", flexWrap: "wrap" },
    engineName: { minWidth: "180px", fontWeight: 600 },
    engineMeta: { flex: 1, minWidth: "220px", fontSize: "12px", opacity: 0.8 },
    testRow: { padding: "3px 8px", fontSize: "12px", borderBottom: "1px dashed var(--gd-color-border, rgba(127,127,127,.15))" },
    pre: { whiteSpace: "pre-wrap", wordBreak: "break-word", background: "var(--gd-color-secondary-surface, rgba(127,127,127,.08))", padding: "10px", borderRadius: "8px", fontSize: "12px", lineHeight: "1.55", margin: 0 },
  };

  function badge(text, color) {
    var style = Object.assign({}, S.badge);
    if (color) style.color = color;
    return h("span", { style: style }, text);
  }

  var SettingsPage = {
    name: "FreeSearchSettingsPage",
    setup: function () {
      var loading = ref(true);
      var error = ref("");
      var status = ref(null);
      var selectedProvider = ref("auto");
      var saving = ref(false);
      var saveMsg = ref("");
      var testing = ref(false);
      var testRows = ref(null);
      var testMsg = ref("");
      var testTarget = ref("");
      var clearing = ref(false);
      var cacheMsg = ref("");

      function call(method, args) {
        return shared.pluginApi.call(PLUGIN_ID, method, args);
      }

      function refresh() {
        loading.value = true;
        error.value = "";
        return call("get_status")
          .then(function (data) {
            status.value = data;
            var cfg = (data && data.config) || {};
            selectedProvider.value = cfg.provider || "auto";
          })
          .catch(function (e) {
            error.value = String((e && e.message) || e);
          })
          .then(function () {
            loading.value = false;
          });
      }

      function saveProvider() {
        saving.value = true;
        saveMsg.value = "";
        error.value = "";
        call("set_provider", { provider: selectedProvider.value })
          .then(function () {
            saveMsg.value = "已保存：默认引擎 = " + selectedProvider.value;
            return refresh();
          })
          .catch(function (e) {
            error.value = String((e && e.message) || e);
          })
          .then(function () {
            saving.value = false;
          });
      }

      function runTest(engines, label) {
        if (!Array.isArray(engines) || engines.length === 0) {
          testMsg.value = "没有可测试的引擎";
          return;
        }
        testing.value = true;
        testRows.value = null;
        testMsg.value = "";
        testTarget.value = label || engines.join(", ");
        call("test_engines", { engines: engines })
          .then(function (res) {
            testRows.value = (res && res.rows) || [];
          })
          .catch(function (e) {
            testMsg.value = "测试失败：" + String((e && e.message) || e);
          })
          .then(function () {
            testing.value = false;
          });
      }

      function clearCache() {
        clearing.value = true;
        cacheMsg.value = "";
        call("clear_cache")
          .then(function () {
            cacheMsg.value = "搜索缓存已清空";
          })
          .catch(function (e) {
            cacheMsg.value = "清空失败：" + String((e && e.message) || e);
          })
          .then(function () {
            clearing.value = false;
          });
      }

      onMounted(function () {
        void refresh();
      });

      function engineLabel(id) {
        var list = (status.value && status.value.engines) || [];
        for (var i = 0; i < list.length; i++) {
          if (list[i].id === id) return list[i].label || id;
        }
        return id;
      }

      function providerSelect() {
        var providers = (status.value && status.value.providers) || ["auto", "multi"];
        var options = providers.map(function (id) {
          var label = engineLabel(id);
          return h("option", { value: id, selected: selectedProvider.value === id }, id === label ? id : id + " — " + label);
        });
        return h(
          "select",
          {
            style: S.select,
            value: selectedProvider.value,
            onChange: function (e) {
              selectedProvider.value = e.target.value;
            },
          },
          options,
        );
      }

      function renderEngineRow(engine) {
        var badges = [];
        if (engine.group === "extension") badges.push(badge("扩展", "#7c3aed"));
        if (engine.keyless) badges.push(badge("免 Key", "#16a34a"));
        else if (engine.keyKind === "optional") badges.push(badge("可选 Key", "#0ea5e9"));
        else badges.push(badge("需 Key", engine.configured ? "#16a34a" : "#dc2626"));
        if (engine.explicitOnly) badges.push(badge("显式/按次", "#d97706"));
        if (!engine.allowed) badges.push(badge("已禁用", "#9ca3af"));
        else if (!engine.onChain) badges.push(badge("不在自动链", "#9ca3af"));
        if (engine.cooling) {
          var remain = engine.cooling.session ? "会话内" : Math.ceil(engine.cooling.remainingMs / 1000) + "s";
          badges.push(badge("冷却 " + remain, "#dc2626"));
        }
        var stats = engine.stats;
        var statsText = stats ? "调用 " + stats.calls + " · 成功 " + stats.ok + " · 空 " + stats.empty + " · 失败 " + stats.fail : "未调用";
        var configuredText = engine.keyless ? "无需 Key" : engine.configured ? "Key 已配置" : "Key 未配置";
        return h("div", { style: S.engineRow, key: engine.id }, [
          h("span", { style: S.engineName }, engine.id + " · " + engine.label),
          h("span", { style: { minWidth: "150px" } }, badges),
          h("span", { style: S.engineMeta }, configuredText + " · " + statsText),
          h(
            "button",
            {
              style: S.btnSmall,
              disabled: testing.value,
              onClick: function () {
                runTest([engine.id], engine.id);
              },
            },
            "测试",
          ),
        ]);
      }

      function renderTestRows() {
        if (testMsg.value) return h("div", { style: Object.assign({}, S.hint, S.bad) }, testMsg.value);
        var rows = testRows.value;
        if (!rows) return null;
        if (rows.length === 0) return h("div", { style: S.hint }, "没有测试结果");
        return h("div", { style: { marginTop: "8px" } }, [
          h("div", { style: S.hint }, "测试目标：" + testTarget.value),
          h(
            "div",
            null,
            rows.map(function (row) {
              var color = row.status === "ok" ? S.ok : row.status === "empty" ? S.muted : S.bad;
              var text =
                row.engine +
                "：" +
                (row.status === "ok"
                  ? "可用（" + row.results + " 条结果）"
                  : row.status === "empty"
                    ? "无结果"
                    : (row.failureClass || "error") + " — " + (row.error || "失败"));
              return h("div", { style: Object.assign({}, S.testRow, color), key: "test-" + row.engine }, text);
            }),
          ),
        ]);
      }

      function renderStatusBar() {
        var engines = (status.value && status.value.engines) || [];
        var ready = 0;
        var allowed = 0;
        var cooling = 0;
        engines.forEach(function (engine) {
          if (engine.allowed) allowed += 1;
          if (engine.onChain && !engine.explicitOnly && engine.configured) ready += 1;
          if (engine.cooling) cooling += 1;
        });
        var chain = engines
          .filter(function (engine) {
            return engine.onChain && !engine.explicitOnly;
          })
          .map(function (engine) {
            return engine.id;
          })
          .join(", ");
        return h("div", { style: S.hint }, "共 " + engines.length + " 个引擎 · 已启用 " + allowed + " · 自动链就绪 " + ready + " · 冷却中 " + cooling + "；自动回退链：" + (chain || "（无）"));
      }

      function renderPanel() {
        if (loading.value && !status.value) return h("div", { style: S.hint }, "加载中…");
        if (!status.value) return null;
        var defaultTests = (status.value && status.value.defaultTestEngines) || [];
        var engines = (status.value && status.value.engines) || [];
        return h("div", null, [
          h("div", { style: S.card }, [
            h("div", { style: S.cardTitle }, "默认搜索引擎"),
            h("div", { style: S.row }, [
              providerSelect(),
              h("button", { style: S.btnPrimary, disabled: saving.value, onClick: saveProvider }, saving.value ? "保存中…" : "保存"),
              saveMsg.value ? h("span", { style: Object.assign({}, S.msg, S.ok) }, saveMsg.value) : null,
            ]),
            renderStatusBar(),
            h("div", { style: S.hint }, "其余配置（语言、安全搜索、超时预算、代理、各引擎 API Key 等）请在「插件 → 免费网络搜索」配置表单中修改；保存后下一次工具调用立即生效。"),
          ]),
          h("div", { style: S.card }, [
            h("div", { style: S.cardTitle }, "引擎状态与诊断"),
            h("div", { style: S.row }, [
              h(
                "button",
                {
                  style: S.btn,
                  disabled: testing.value || defaultTests.length === 0,
                  onClick: function () {
                    runTest(defaultTests, "当前回退链已就绪引擎");
                  },
                },
                testing.value ? "测试中…" : "测试当前可测引擎",
              ),
              h("span", { style: S.hint }, defaultTests.length ? "目标：" + defaultTests.join(", ") : "当前没有可测试引擎"),
            ]),
            renderTestRows(),
            h(
              "div",
              { style: S.list },
              engines.map(function (engine) {
                return renderEngineRow(engine);
              }),
            ),
          ]),
          h("div", { style: S.card }, [
            h("div", { style: S.cardTitle }, "搜索缓存"),
            h("div", { style: S.row }, [
              h("button", { style: S.btn, disabled: clearing.value, onClick: clearCache }, clearing.value ? "清空中…" : "清空内存搜索缓存"),
              cacheMsg.value ? h("span", { style: S.msg }, cacheMsg.value) : null,
            ]),
            h("div", { style: S.hint }, "页面缓存（research / cache_search）保存在插件数据目录，可在数据目录中清理。" ),
          ]),
          h("div", { style: S.card }, [
            h("div", { style: S.cardTitle }, "提示词预览（当前配置下注入模型的内容）"),
            h("pre", { style: S.pre }, (status.value && status.value.prompt) || ""),
          ]),
        ]);
      }

      return function render() {
        return h("div", { style: S.root }, [
          h("div", { style: S.title }, "免费网络搜索（free-search）" + (status.value && status.value.version ? " v" + status.value.version : "")),
          h("div", { style: S.desc }, "免 API Key 的多引擎网页搜索与抓取插件：查看当前引擎、测试连通性、切换默认引擎与查看注入提示词。" ),
          error.value ? h("div", { style: S.err }, error.value) : null,
          renderPanel(),
        ]);
      };
    },
  };

  if (!window.__GuaDaModuleLoader__) {
    console.error("[free-search] __GuaDaModuleLoader__ is missing");
    return;
  }
  window.__GuaDaModuleLoader__.register("free-search:SettingsPage", { default: SettingsPage });
})();
