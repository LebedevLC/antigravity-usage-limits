/**
 * Antigravity Usage & Limits — Google Apps Script Leaderboard Backend (Hardened v1.1.1)
 *
 * Защита:
 * - Запрет Formula Injection (=, +, -, @) + принудительный текстовый формат (@) в Google Sheets
 * - Белый список символов в нике + запрет URL/доменов/@-ссылок и белый список моделей
 * - Лимит размера POST-тела (2 КБ), глобальный антифлуд новых регистраций (CacheService)
 * - Хранение только SHA-256 хэша editToken + проверка правдоподобности цифр
 */

const SHEET_NAME = "Leaderboard";
const HEADERS = [
  "client_id",
  "token_hash",
  "nickname",
  "usd_7d",
  "usd_all",
  "tokens_7d",
  "tokens_all",
  "cache_hit_pct",
  "steps_7d",
  "top_model",
  "updated_at",
  "created_at",
  "flags",
];

const MAX_ROWS = 5000;
const MAX_BODY_BYTES = 2048;
const SUBMIT_COOLDOWN_MS = 60 * 1000; // 1 мин на одного участника
const NEW_REG_LIMIT_5M = 5; // не более 5 новых записей за 5 минут глобально
const NEW_REG_LIMIT_1H = 20; // не более 20 новых записей за час глобально

const MAX_USD_7D = 5000;
const MAX_USD_ALL = 50000;
const MAX_TOKENS_7D = 10000000000; // 10B
const MAX_TOKENS_ALL = 100000000000; // 100B
const MAX_USD_PER_1M_TOK = 60;

const ALLOWED_MODELS = {
  "Gemini 4 Neon": true,
  "Gemini 4 Carbon": true,
  "Gemini 4 Argon": true,
  "Gemini 4 Hydrogen": true,
  Orchestrator: true,
  "Gemini Pro (2.5 / 3.x)": true,
  "Gemini Flash (2.5 / 3.x)": true,
  "Gemini Flash Lite": true,
  "Claude Opus": true,
  "Claude Sonnet": true,
  "Claude Haiku": true,
  "GPT-OSS 120B": true,
  "OpenAI GPT / o-series": true,
  "Прочие модели": true,
  "—": true,
};

function jsonOut(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(
    ContentService.MimeType.JSON
  );
}

function getOrCreateSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(SHEET_NAME);
    sheet.appendRow(HEADERS);
    sheet.setFrozenRows(1);
  } else if (sheet.getLastRow() === 0) {
    sheet.appendRow(HEADERS);
    sheet.setFrozenRows(1);
  } else if (sheet.getLastColumn() < HEADERS.length) {
    sheet.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]);
  }
  return sheet;
}

function sha256Hex(str) {
  const raw = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256,
    String(str),
    Utilities.Charset.UTF_8
  );
  return raw
    .map(function (b) {
      const v = b < 0 ? b + 256 : b;
      return (v < 16 ? "0" : "") + v.toString(16);
    })
    .join("");
}

function sanitizeId(v) {
  const s = String(v || "").trim();
  if (!/^[a-zA-Z0-9_-]{8,80}$/.test(s)) return null;
  return s;
}

function validateAndSanitizeNickname(raw, clientId) {
  const input = String(raw || "").trim();
  if (!input) {
    const tag = String(clientId || "0000")
      .replace(/[^a-zA-Z0-9]/g, "")
      .slice(0, 4)
      .toUpperCase();
    return { ok: true, value: "Pilot #" + (tag || "0000") };
  }

  // Block formula prefixes explicitly
  if (/^[=+\-@]/.test(input)) {
    return { ok: false, error: "Ник не может начинаться со знаков =, +, -, @" };
  }

  // Block links, domains, Telegram handles, and spam patterns
  if (
    /(https?:|www\.|t\.me\b|@[a-zA-Z0-9_]{2,}|\.(ru|com|org|net|io|gg|me|xyz|dev|app|site|info|su|tv|cc)\b)/i.test(
      input
    )
  ) {
    return { ok: false, error: "Ссылки, домены и @-упоминания в нике запрещены" };
  }

  // Strict allowlist: Latin, Cyrillic, digits, spaces, _ . # -
  let clean = input
    .replace(/[^a-zA-Z0-9\u0400-\u04FF _.#-]/g, "")
    .replace(/\s+/g, " ")
    .replace(/^[=+\-@.]+/, "")
    .trim();

  if (clean.length > 24) clean = clean.slice(0, 24).trim();
  if (!clean) {
    const tag = String(clientId || "0000")
      .replace(/[^a-zA-Z0-9]/g, "")
      .slice(0, 4)
      .toUpperCase();
    return { ok: true, value: "Pilot #" + (tag || "0000") };
  }
  return { ok: true, value: clean };
}

function sanitizeModel(raw) {
  const s = String(raw || "").trim();
  if (ALLOWED_MODELS[s]) return s;
  return "Прочие модели";
}

function clampNum(v, min, max, decimals) {
  const n = Number(v);
  if (!isFinite(n)) return min;
  const clamped = Math.max(min, Math.min(max, n));
  if (typeof decimals === "number") {
    const p = Math.pow(10, decimals);
    return Math.round(clamped * p) / p;
  }
  return Math.round(clamped);
}

function checkGlobalNewRegistrationRateLimit() {
  const cache = CacheService.getScriptCache();
  const c5 = parseInt(cache.get("new_reg_5m") || "0", 10) || 0;
  const c1h = parseInt(cache.get("new_reg_1h") || "0", 10) || 0;
  if (c5 >= NEW_REG_LIMIT_5M || c1h >= NEW_REG_LIMIT_1H) {
    return false;
  }
  cache.put("new_reg_5m", String(c5 + 1), 300);
  cache.put("new_reg_1h", String(c1h + 1), 3600);
  return true;
}

function readAllRows(sheet) {
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  const cols = Math.min(HEADERS.length, sheet.getLastColumn());
  const values = sheet.getRange(2, 1, lastRow - 1, cols).getValues();
  const rows = [];
  for (let i = 0; i < values.length; i++) {
    const r = values[i];
    if (!r[0]) continue;
    rows.push({
      rowIndex: i + 2,
      clientId: String(r[0]),
      tokenHash: String(r[1] || ""),
      nickname: String(r[2] || "Pilot"),
      usd7d: Number(r[3]) || 0,
      usdAll: Number(r[4]) || 0,
      tokens7d: Number(r[5]) || 0,
      tokensAll: Number(r[6]) || 0,
      cacheHitPct: Number(r[7]) || 0,
      steps7d: Number(r[8]) || 0,
      topModel: String(r[9] || "—"),
      updatedAt: String(r[10] || ""),
      createdAt: String(r[11] || ""),
      flags: String(r[12] || "ok"),
    });
  }
  return rows;
}

function sortRows(rows, sortKey) {
  const key =
    sortKey === "usdAll" || sortKey === "tokens7d" || sortKey === "tokensAll"
      ? sortKey
      : "usd7d";
  return rows.slice().sort(function (a, b) {
    if (b[key] !== a[key]) return b[key] - a[key];
    if (b.usdAll !== a.usdAll) return b.usdAll - a.usdAll;
    return b.tokensAll - a.tokensAll;
  });
}

function toPublicEntry(row, rank, viewerClientId) {
  return {
    rank: rank,
    nickname: row.nickname,
    usd7d: row.usd7d,
    usdAll: row.usdAll,
    tokens7d: row.tokens7d,
    tokensAll: row.tokensAll,
    cacheHitPct: row.cacheHitPct,
    steps7d: row.steps7d,
    topModel: row.topModel,
    updatedAt: row.updatedAt,
    isMe: Boolean(viewerClientId && row.clientId === viewerClientId),
  };
}

function writeRowSafe(sheet, rowIndex, rowValues) {
  const range = sheet.getRange(rowIndex, 1, 1, HEADERS.length);
  // Force Plain Text on string columns (1,2,3,10,11,12,13) to prevent Formula Injection
  sheet.getRange(rowIndex, 1, 1, 3).setNumberFormat("@");
  sheet.getRange(rowIndex, 10, 1, 4).setNumberFormat("@");
  range.setValues([rowValues]);
}

function doGet(e) {
  try {
    const params = (e && e.parameter) || {};
    const sort = String(params.sort || "usd7d");
    const limit = clampNum(params.limit || 20, 1, 100, null);
    const viewerId = sanitizeId(params.clientId) || "";

    const sheet = getOrCreateSheet();
    const rows = readAllRows(sheet);
    const sorted = sortRows(rows, sort);

    const items = [];
    let me = null;
    for (let i = 0; i < sorted.length; i++) {
      const entry = toPublicEntry(sorted[i], i + 1, viewerId);
      if (i < limit) items.push(entry);
      if (entry.isMe) me = entry;
    }

    return jsonOut({
      ok: true,
      sort: sort === "usdAll" || sort === "tokens7d" || sort === "tokensAll" ? sort : "usd7d",
      totalParticipants: sorted.length,
      generatedAt: new Date().toISOString(),
      items: items,
      me: me,
    });
  } catch (err) {
    return jsonOut({
      ok: false,
      error: String(err && err.message ? err.message : err),
    });
  }
}

function doPost(e) {
  const rawBody = e && e.postData && e.postData.contents ? String(e.postData.contents) : "";
  if (!rawBody) return jsonOut({ ok: false, error: "Пустой запрос" });
  if (rawBody.length > MAX_BODY_BYTES) {
    return jsonOut({ ok: false, error: "Слишком большой запрос" });
  }

  let body;
  try {
    body = JSON.parse(rawBody);
  } catch (_parseErr) {
    return jsonOut({ ok: false, error: "Некорректный JSON" });
  }

  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(10000);
  } catch (_err) {
    return jsonOut({ ok: false, error: "Сервер занят, повторите через пару секунд" });
  }

  try {
    const action = String(body.action || "submit");
    const clientId = sanitizeId(body.clientId);
    const editToken = sanitizeId(body.editToken);

    if (!clientId || !editToken) {
      return jsonOut({ ok: false, error: "Некорректный clientId или editToken" });
    }

    const tokenHash = sha256Hex(editToken);
    const sheet = getOrCreateSheet();
    const rows = readAllRows(sheet);
    const existing = rows.find(function (r) {
      return r.clientId === clientId;
    });

    if (action === "delete") {
      if (!existing) {
        return jsonOut({ ok: true, deleted: false });
      }
      if (existing.tokenHash && existing.tokenHash !== tokenHash) {
        return jsonOut({ ok: false, error: "Неверный editToken для удаления записи" });
      }
      sheet.deleteRow(existing.rowIndex);
      return jsonOut({ ok: true, deleted: true });
    }

    if (action !== "submit") {
      return jsonOut({ ok: false, error: "Неизвестное действие" });
    }

    if (existing) {
      if (existing.tokenHash && existing.tokenHash !== tokenHash) {
        return jsonOut({ ok: false, error: "Неверный editToken для обновления записи" });
      }
      const prevMs = Date.parse(existing.updatedAt);
      if (isFinite(prevMs) && Date.now() - prevMs < SUBMIT_COOLDOWN_MS) {
        const waitSec = Math.ceil((SUBMIT_COOLDOWN_MS - (Date.now() - prevMs)) / 1000);
        return jsonOut({
          ok: false,
          throttled: true,
          cooldownSec: waitSec,
          error: "Слишком частая отправка, подожди " + waitSec + "с",
        });
      }
    } else {
      if (rows.length >= MAX_ROWS) {
        return jsonOut({ ok: false, error: "Достигнут лимит записей таблицы" });
      }
      if (!checkGlobalNewRegistrationRateLimit()) {
        return jsonOut({
          ok: false,
          throttled: true,
          error: "Слишком много новых регистраций подряд — попробуй через пару минут",
        });
      }
    }

    const nickCheck = validateAndSanitizeNickname(body.nickname, clientId);
    if (!nickCheck.ok) {
      return jsonOut({ ok: false, error: nickCheck.error });
    }

    // Strict plausibility validation
    const usd7d = clampNum(body.usd7d, 0, MAX_USD_7D, 2);
    const usdAll = Math.max(usd7d, clampNum(body.usdAll, 0, MAX_USD_ALL, 2));
    const tokens7d = clampNum(body.tokens7d, 0, MAX_TOKENS_7D, null);
    const tokensAll = Math.max(tokens7d, clampNum(body.tokensAll, 0, MAX_TOKENS_ALL, null));
    const cacheHitPct = clampNum(body.cacheHitPct, 0, 99.9, 1);
    const steps7d = clampNum(body.steps7d, 0, 500000, null);
    const topModel = sanitizeModel(body.topModel);

    if (tokensAll === 0 && usdAll > 0) {
      return jsonOut({ ok: false, error: "Нельзя отправить ненулевой USD при 0 токенов" });
    }
    if (tokens7d > 0 && usd7d / (tokens7d / 1000000) > MAX_USD_PER_1M_TOK) {
      return jsonOut({ ok: false, error: "Аномальное соотношение USD и токенов (7д)" });
    }
    if (tokensAll > 0 && usdAll / (tokensAll / 1000000) > MAX_USD_PER_1M_TOK) {
      return jsonOut({ ok: false, error: "Аномальное соотношение USD и токенов (всего)" });
    }
    if (tokens7d > 0 && steps7d > 0) {
      const tokPerStep = tokens7d / steps7d;
      if (tokPerStep < 50 || tokPerStep > 5000000) {
        return jsonOut({ ok: false, error: "Аномальное соотношение токенов и шагов" });
      }
    }

    let flags = "ok";
    if (existing && existing.tokensAll > 0 && tokensAll < existing.tokensAll * 0.9) {
      flags = "rollback_check";
    }

    const nowIso = new Date().toISOString();
    const rowValues = [
      clientId,
      tokenHash,
      nickCheck.value,
      usd7d,
      usdAll,
      tokens7d,
      tokensAll,
      cacheHitPct,
      steps7d,
      topModel,
      nowIso,
      existing ? existing.createdAt || nowIso : nowIso,
      flags,
    ];

    const targetRow = existing ? existing.rowIndex : sheet.getLastRow() + 1;
    writeRowSafe(sheet, targetRow, rowValues);

    const updatedRows = readAllRows(sheet);
    const sortKey = String(body.sort || "usd7d");
    const sorted = sortRows(updatedRows, sortKey);
    let me = null;
    for (let i = 0; i < sorted.length; i++) {
      if (sorted[i].clientId === clientId) {
        me = toPublicEntry(sorted[i], i + 1, clientId);
        break;
      }
    }

    return jsonOut({
      ok: true,
      saved: true,
      totalParticipants: sorted.length,
      me: me,
    });
  } catch (err) {
    return jsonOut({
      ok: false,
      error: String(err && err.message ? err.message : err),
    });
  } finally {
    lock.releaseLock();
  }
}
