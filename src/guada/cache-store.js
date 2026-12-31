/**
 * 已抓取页面缓存（research 文档缓存 + cache_search 数据源）。
 *
 * 上游用 ~/.cache/dsh-free-search/research.db；本插件改为写插件 dataDir
 * （`ctx.storage.dataDir`），不碰宿主安装目录/用户 home 下的其他产品目录。
 * node:sqlite 不可用时整体降级为 no-op（与上游一致）。
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const STALE_MS = 7 * 24 * 3600 * 1000;

export function createPageCache(dataDir) {
  let db = null;
  try {
    if (!dataDir) throw new Error("no data dir");
    fs.mkdirSync(dataDir, { recursive: true });
    const req = createRequire(path.join(dataDir, "noop.js"));
    const { DatabaseSync } = req("node:sqlite");
    db = new DatabaseSync(path.join(dataDir, "research.db"));
    db.exec(
      "CREATE TABLE IF NOT EXISTS pages(url TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', content TEXT NOT NULL, fetched_at INTEGER NOT NULL)",
    );
  } catch {
    db = null;
  }

  function put(url, title, content) {
    if (!db) return;
    db.prepare("DELETE FROM pages WHERE url = ?").run(url);
    db.prepare("INSERT INTO pages(url, title, content, fetched_at) VALUES (?, ?, ?, ?)").run(url, title || "", content, Date.now());
  }

  function getFresh(url, maxAgeMs) {
    if (!db) return null;
    const row = db.prepare("SELECT title, content, fetched_at FROM pages WHERE url = ?").get(url);
    if (!row || Date.now() - row.fetched_at > maxAgeMs) return null;
    return row;
  }

  function search(query, limit = 8) {
    if (!db) return [];
    db.prepare("DELETE FROM pages WHERE fetched_at < ?").run(Date.now() - STALE_MS);
    const like = `%${String(query).replace(/[%_]/g, " ")}%`;
    const rows = db
      .prepare(
        "SELECT url, title, content, fetched_at FROM pages WHERE (title LIKE ? OR content LIKE ?) AND fetched_at > ? ORDER BY fetched_at DESC LIMIT ?",
      )
      .all(like, like, Date.now() - STALE_MS, limit);
    return rows.map((row) => {
      const index = row.content.toLowerCase().indexOf(String(query).toLowerCase());
      const start = Math.max(0, index - 40);
      return {
        url: row.url,
        title: row.title,
        excerpt: (start > 0 ? "…" : "") + row.content.slice(start, start + 160).replace(/\s+/g, " "),
        fetched_at: new Date(row.fetched_at).toISOString(),
      };
    });
  }

  return { available: () => Boolean(db), put, getFresh, search };
}
