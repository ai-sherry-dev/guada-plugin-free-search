/**
 * 失败分类（quota / auth / bot-wall / transient / invalid-response / unknown）
 * 与冷却时长判定，与上游 lib/index.js 的 classifyFailure 保持一致。
 */

export const classifyFailure = (error) => {
  const message = error instanceof Error ? error.message : String(error);
  const m = message.toLowerCase();
  const rateLimited = /\b429\b|rate limit|too many requests|overloaded|slow down/.test(m);
  if (/requests?per[_ ]?second|per second|\brps\b|rate quota limit/.test(m)) {
    return { class: "transient", message, rateLimited: true };
  }
  if (
    /no_more_credits|quota\/billing|quota exceeded|out of quota|free quota exhausted|daily free quota|quota[^.\n]{0,64}exceed|insufficient (credits|balance|quota)|\bbudget\b|\b402\b|payment required|\b432\b|exceeds? (?:your |the )?plan(?:'s)?(?:\s+set)?\s+usage limit|plan usage limit|usage limit (?:exceeded|reached)/.test(
      m,
    )
  ) {
    return { class: "quota", message };
  }
  if (
    /api key is invalid|invalid api key|key is invalid|invalid.*key.*\(http (401|403)\)|unauthorized|\b401\b|\b403\b|not configured|requires [a-z0-9_]+_api_key/.test(
      m,
    )
  ) {
    return { class: "auth", message };
  }
  if (/anti-bot|captcha|unusual traffic|robot check|rate-limited right now|bot wall|bot-wall/.test(m)) {
    return { class: "bot-wall", message };
  }
  if (rateLimited || /http 5\d\d|timeout|timed out|aborted|abort|fetch failed|econn|network|socket/.test(m)) {
    return { class: "transient", message, rateLimited };
  }
  if (/invalid json|unexpected|parse|empty response|returned 0 results|schema|missing .*field|malformed/.test(m)) {
    return { class: "invalid-response", message };
  }
  return { class: "unknown", message };
};

export const isKeyRotationCandidate = (error) => {
  const failure = classifyFailure(error);
  return failure.class === "auth" || failure.class === "quota" || Boolean(failure.rateLimited);
};

export const FAILURE_CLASS_LABELS = {
  quota: "is out of quota",
  auth: "is misconfigured (API key rejected)",
  "bot-wall": "is rate-limited (anti-bot)",
  transient: "failed (transient)",
  "invalid-response": "returned an invalid response",
  cooldown: "is cooling down",
  unknown: "unavailable or failed",
};
