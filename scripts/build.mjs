// 构建脚本：把 src/guada/entry.js + src/upstream 打包成根目录 index.js（CommonJS）。
// 宿主外置插件加载器用 require(entryPath) 加载入口，且无 TS/ESM loader，因此产物必须是 CJS。
// 运行：node scripts/build.mjs
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

async function loadEsbuild() {
  const candidates = [
    "esbuild",
    path.resolve(root, "node_modules/esbuild/lib/main.js"),
    path.resolve(root, "../../ai_chat/node_modules/esbuild/lib/main.js"),
  ];
  for (const candidate of candidates) {
    try {
      const mod = await import(candidate.startsWith(".") || path.isAbsolute(candidate) ? `file://${candidate.replace(/\\/g, "/")}` : candidate);
      const api = mod?.build ? mod : mod?.default;
      if (api?.build) return api;
    } catch {
      /* 尝试下一个候选 */
    }
  }
  throw new Error("esbuild not found. Run `npm install` in the plugin repo (devDependency: esbuild), or install it next to ai_chat.");
}

const esbuild = await loadEsbuild();

await esbuild.build({
  entryPoints: [path.join(root, "src/guada/entry.js")],
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  outfile: path.join(root, "index.js"),
  external: ["zod"],
  legalComments: "none",
  banner: {
    js: "/* Built from src/ by scripts/build.mjs — do not edit directly. Derived from dsh-free-search (MITNC-1.0, see LICENSE/NOTICE). */",
  },
  logLevel: "info",
});

console.log("Built", path.join(root, "index.js"));

// 前端产物：frontend/src/settings-page.js → frontend/dist/SettingsPage.js（IIFE，无需打包，直接从共享运行时取 Vue）
const fs = await import("node:fs");
const frontendSrc = path.join(root, "frontend", "src", "settings-page.js");
const frontendDistDir = path.join(root, "frontend", "dist");
const frontendOut = path.join(frontendDistDir, "SettingsPage.js");
fs.mkdirSync(frontendDistDir, { recursive: true });
const frontendBody = fs.readFileSync(frontendSrc, "utf8");
fs.writeFileSync(
  frontendOut,
  `/* Built from frontend/src/settings-page.js by scripts/build.mjs — do not edit directly. */\n${frontendBody}`,
  "utf8",
);
console.log("Built", frontendOut, `(${frontendBody.length} bytes)`);
