import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { DEFAULT_PRICING, calcStepCost } from "./pricing.mjs";
import { GAS_EXEC_URL_RE } from "./settings.mjs";

// Общая таблица рейтинга (Google Apps Script Web App)
export const DEFAULT_LEADERBOARD_URL =
  "https://script.google.com/macros/s/AKfycbwvC425ZqwX7HwymUKWzIoA920kWBHbWzzrym_M6FG5HNnGA15g8kj9WudazQG6BFVQfg/exec";
export const LEADERBOARD_WEB_URL = "https://lebedevlc.github.io/antigravity-usage-limits/";

const FETCH_TIMEOUT_MS = 12_000;
const MAX_RESPONSE_BYTES = 256 * 1024; // 256 KiB hard response cap
const DAY_MS = 86_400_000;

export function validateNicknameClient(raw) {
  const input = String(raw || "").trim();
  if (!input) return { ok: true, value: "" };
  if (/^[=+\-@]/.test(input)) {
    return { ok: false, error: "Ник не может начинаться со знаков =, +, -, @" };
  }
  if (
    /(https?:|www\.|t\.me\b|@[a-zA-Z0-9_]{2,}|\.(ru|com|org|net|io|gg|me|xyz|dev|app|site|info|su|tv|cc)\b)/i.test(
      input
    )
  ) {
    return { ok: false, error: "Ссылки, домены и @-упоминания в нике запрещены" };
  }
  const clean = input
    .replace(/[^a-zA-Z0-9\u0400-\u04FF _.#-]/g, "")
    .replace(/\s+/g, " ")
    .replace(/^[=+\-@.]+/, "")
    .trim()
    .slice(0, 24);
  return { ok: true, value: clean };
}

async function readJsonBounded(res, maxBytes = MAX_RESPONSE_BYTES) {
  const buf = await res.arrayBuffer();
  if (buf.byteLength > maxBytes) {
    throw new Error("Слишком большой ответ сервера");
  }
  const text = new TextDecoder("utf-8").decode(buf);
  return JSON.parse(text);
}

function deriveScopedToken(baseToken, apiUrl) {
  return crypto
    .createHash("sha256")
    .update(`${baseToken}:${apiUrl}`)
    .digest("hex")
    .slice(0, 48);
}

function startOfLocalDayMs(ms) {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function roundUsd(n) {
  return Number((Number(n) || 0).toFixed(2));
}

function roundPct(n) {
  return Number((Number(n) || 0).toFixed(1));
}

/**
 * Computes standardized metrics strictly using DEFAULT_PRICING (ignoring custom user prices)
 * so leaderboard numbers are fair and comparable across all users.
 * Never includes project names, chat titles, or file paths.
 */
export function computeStandardizedStats(transcripts, nowMs = Date.now()) {
  const todayStart = startOfLocalDayMs(nowMs);
  const cutoff7d = todayStart - 6 * DAY_MS;

  let usd7d = 0;
  let usdAll = 0;
  let tokens7d = 0;
  let tokensAll = 0;
  let in7d = 0;
  let cache7d = 0;
  let steps7d = 0;
  let stepsAll = 0;
  const modelUsd7d = new Map();
  const modelUsdAll = new Map();

  for (const tr of transcripts || []) {
    for (const ev of tr.events || []) {
      const defPrice = DEFAULT_PRICING[ev.priceKey] || DEFAULT_PRICING.unknown;
      const cost = calcStepCost(ev.inTok, ev.cacheTok, ev.outTok, defPrice);
      const totalTok = ev.inTok + ev.cacheTok + ev.outTok;

      usdAll += cost.actualUsd;
      tokensAll += totalTok;
      stepsAll += 1;
      modelUsdAll.set(ev.priceKey, (modelUsdAll.get(ev.priceKey) || 0) + cost.actualUsd);

      if (ev.tsMs >= cutoff7d) {
        usd7d += cost.actualUsd;
        tokens7d += totalTok;
        in7d += ev.inTok;
        cache7d += ev.cacheTok;
        steps7d += 1;
        modelUsd7d.set(ev.priceKey, (modelUsd7d.get(ev.priceKey) || 0) + cost.actualUsd);
      }
    }
  }

  const pickTopModel = (map) => {
    let bestKey = null;
    let bestVal = -1;
    for (const [k, v] of map.entries()) {
      if (v > bestVal) {
        bestVal = v;
        bestKey = k;
      }
    }
    if (!bestKey) return "—";
    return DEFAULT_PRICING[bestKey]?.label || bestKey;
  };

  const totalIn7d = in7d + cache7d;
  const cacheHitPct = totalIn7d > 0 ? roundPct((cache7d / totalIn7d) * 100) : 0;
  const topModel = modelUsd7d.size > 0 ? pickTopModel(modelUsd7d) : pickTopModel(modelUsdAll);

  return {
    usd7d: roundUsd(usd7d),
    usdAll: roundUsd(usdAll),
    tokens7d,
    tokensAll,
    cacheHitPct,
    steps7d,
    stepsAll,
    topModel,
  };
}

export class LeaderboardClient {
  constructor({ dataDir }) {
    this.dataDir = dataDir;
    this.authPath = path.join(dataDir, "leaderboard-auth.json");
    this.authCache = null;
    this.lastBoard = null;
    this.lastSubmittedAt = null;
  }

  async getOrCreateAuth() {
    if (this.authCache) return this.authCache;
    try {
      const raw = await fsp.readFile(this.authPath, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed?.clientId && parsed?.editToken) {
        this.authCache = {
          clientId: String(parsed.clientId),
          editToken: String(parsed.editToken),
          submitted: Boolean(parsed.submitted),
          lastSubmittedAt: parsed.lastSubmittedAt || null,
        };
        this.lastSubmittedAt = this.authCache.lastSubmittedAt;
        return this.authCache;
      }
    } catch {
      // create fresh identity below
    }

    const fresh = {
      clientId: crypto.randomUUID(),
      editToken: crypto.randomBytes(24).toString("hex"),
      submitted: false,
      lastSubmittedAt: null,
    };
    await fsp.mkdir(this.dataDir, { recursive: true });
    await fsp.writeFile(this.authPath, JSON.stringify(fresh, null, 2) + "\n", {
      encoding: "utf8",
      mode: 0o600,
    });
    this.authCache = fresh;
    return fresh;
  }

  async markSubmitted(submitted) {
    const auth = await this.getOrCreateAuth();
    auth.submitted = Boolean(submitted);
    auth.lastSubmittedAt = submitted ? new Date().toISOString() : null;
    this.lastSubmittedAt = auth.lastSubmittedAt;
    await fsp.mkdir(this.dataDir, { recursive: true });
    await fsp.writeFile(this.authPath, JSON.stringify(auth, null, 2) + "\n", {
      encoding: "utf8",
      mode: 0o600,
    });
  }

  resolveApiUrl(settings) {
    const override = String(settings?.leaderboardUrl || "").trim();
    if (override && GAS_EXEC_URL_RE.test(override)) return override;
    if (process.env.USAGE_LIMITS_LEADERBOARD_URL) {
      const envUrl = process.env.USAGE_LIMITS_LEADERBOARD_URL.trim();
      if (GAS_EXEC_URL_RE.test(envUrl) || process.env.USAGE_LIMITS_MOCK_LEADERBOARD_GET) {
        return envUrl;
      }
    }
    return DEFAULT_LEADERBOARD_URL;
  }

  getDefaultNicknameHint(clientId) {
    const tag = String(clientId || "0000").replace(/[^a-zA-Z0-9]/g, "").slice(0, 4).toUpperCase();
    return `Pilot #${tag}`;
  }

  async fetchTop({ settings, transcripts, sort = "usd7d", limit = 20 }) {
    const auth = await this.getOrCreateAuth();
    const myPreview = computeStandardizedStats(transcripts);
    const apiUrl = this.resolveApiUrl(settings);
    const webUrl =
      apiUrl && apiUrl !== DEFAULT_LEADERBOARD_URL
        ? `${LEADERBOARD_WEB_URL}?api=${encodeURIComponent(apiUrl)}`
        : LEADERBOARD_WEB_URL;

    const baseMeta = {
      configured: Boolean(apiUrl),
      apiUrl: apiUrl || null,
      webUrl,
      defaultNickname: this.getDefaultNicknameHint(auth.clientId),
      submitted: Boolean(auth.submitted),
      lastSubmittedAt: auth.lastSubmittedAt || null,
      myPreview,
    };

    if (!apiUrl) {
      return {
        ...baseMeta,
        ok: false,
        status: "not_configured",
        error: "URL таблицы рейтинга ещё не подключён (можно указать свой Apps Script URL в Настройках).",
        sort,
        totalParticipants: 0,
        items: [],
        me: null,
      };
    }

    try {
      let data;
      if (process.env.USAGE_LIMITS_MOCK_LEADERBOARD_GET) {
        data = JSON.parse(process.env.USAGE_LIMITS_MOCK_LEADERBOARD_GET);
      } else {
        const sep = apiUrl.includes("?") ? "&" : "?";
        const url = `${apiUrl}${sep}action=top&sort=${encodeURIComponent(sort)}&limit=${encodeURIComponent(
          String(limit)
        )}&clientId=${encodeURIComponent(auth.clientId)}`;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
        try {
          const res = await fetch(url, {
            redirect: "follow",
            referrerPolicy: "no-referrer",
            signal: controller.signal,
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          data = await readJsonBounded(res);
        } finally {
          clearTimeout(timer);
        }
      }

      if (!data?.ok) {
        throw new Error(data?.error || "Сервер рейтинга вернул ошибку");
      }

      const result = {
        ...baseMeta,
        ok: true,
        status: "ok",
        error: null,
        sort: data.sort || sort,
        totalParticipants: Number(data.totalParticipants) || 0,
        generatedAt: data.generatedAt || new Date().toISOString(),
        items: Array.isArray(data.items) ? data.items : [],
        me: data.me || null,
      };
      this.lastBoard = result;
      return result;
    } catch (err) {
      const msg = String(err?.message || err || "Ошибка сети");
      const offline = err?.name === "AbortError" || /fetch failed|enotfound|econn|network|timeout/i.test(msg);
      return {
        ...(this.lastBoard || {}),
        ...baseMeta,
        ok: false,
        status: offline ? "offline" : "error",
        error: offline ? "Нет связи с таблицей рейтинга (офлайн или таймаут)" : msg.slice(0, 160),
        sort,
        totalParticipants: this.lastBoard?.totalParticipants || 0,
        items: this.lastBoard?.items || [],
        me: this.lastBoard?.me || null,
      };
    }
  }

  async submit({ settings, transcripts, nickname = "", sort = "usd7d" }) {
    const auth = await this.getOrCreateAuth();
    const apiUrl = this.resolveApiUrl(settings);
    const stats = computeStandardizedStats(transcripts);

    if (!apiUrl) {
      return {
        ok: false,
        error: "Сначала укажи URL Google Apps Script в Настройках или дождись подключения общей таблицы.",
      };
    }

    if (stats.tokensAll === 0 && stats.usdAll === 0) {
      return {
        ok: false,
        error: "Пока нет данных о расходе токенов для отправки.",
      };
    }

    const nickCheck = validateNicknameClient(nickname);
    if (!nickCheck.ok) {
      return { ok: false, error: nickCheck.error };
    }

    const payload = {
      action: "submit",
      clientId: auth.clientId,
      editToken: deriveScopedToken(auth.editToken, apiUrl),
      nickname: nickCheck.value,
      sort,
      ...stats,
    };

    try {
      let data;
      if (process.env.USAGE_LIMITS_MOCK_LEADERBOARD_POST) {
        data = JSON.parse(process.env.USAGE_LIMITS_MOCK_LEADERBOARD_POST);
      } else {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
        try {
          const res = await fetch(apiUrl, {
            method: "POST",
            headers: { "Content-Type": "text/plain;charset=utf-8" },
            body: JSON.stringify(payload),
            redirect: "follow",
            referrerPolicy: "no-referrer",
            signal: controller.signal,
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          data = await readJsonBounded(res);
        } finally {
          clearTimeout(timer);
        }
      }

      if (!data?.ok) {
        return {
          ok: false,
          throttled: Boolean(data?.throttled),
          error: data?.error || "Не удалось отправить результат",
        };
      }

      await this.markSubmitted(true);
      const board = await this.fetchTop({ settings, transcripts, sort });
      return {
        ok: true,
        me: data.me || board.me || null,
        board,
      };
    } catch (err) {
      const msg = String(err?.message || err || "Ошибка сети");
      return {
        ok: false,
        error: err?.name === "AbortError" ? "Таймаут отправки в рейтинг" : msg.slice(0, 160),
      };
    }
  }

  async deleteMine({ settings, transcripts, sort = "usd7d" }) {
    const auth = await this.getOrCreateAuth();
    const apiUrl = this.resolveApiUrl(settings);
    if (!apiUrl) return { ok: false, error: "URL рейтинга не настроен" };

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
      let data;
      try {
        const res = await fetch(apiUrl, {
          method: "POST",
          headers: { "Content-Type": "text/plain;charset=utf-8" },
          body: JSON.stringify({
            action: "delete",
            clientId: auth.clientId,
            editToken: deriveScopedToken(auth.editToken, apiUrl),
          }),
          redirect: "follow",
          referrerPolicy: "no-referrer",
          signal: controller.signal,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        data = await readJsonBounded(res);
      } finally {
        clearTimeout(timer);
      }

      if (!data?.ok) {
        return { ok: false, error: data?.error || "Не удалось удалить запись" };
      }

      await this.markSubmitted(false);
      const board = await this.fetchTop({ settings, transcripts, sort });
      return { ok: true, deleted: Boolean(data.deleted), board };
    } catch (err) {
      return { ok: false, error: String(err?.message || err).slice(0, 160) };
    }
  }
}
