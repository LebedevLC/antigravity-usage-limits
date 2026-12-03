import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { DEFAULT_PRICING } from "./pricing.mjs";

export const GAS_EXEC_URL_RE =
  /^https:\/\/script\.google\.com\/macros\/s\/[a-zA-Z0-9_-]{20,140}\/exec$/;

export const QUOTA_CHART_RANGES = ["12h", "24h", "3d", "7d", "30d", "all"];

// Per-chart display preferences (shared by every open view: stored server-side)
export const DEFAULT_CHART_PREFS = {
  quota: {
    size: "compact", // "compact" | "large"
    series: { g5: true, gw: true, t5: true, tw: true },
    valueMode: "remaining", // "remaining" | "used"
    yScale: "full", // "full" (0–100%) | "auto" (zoom to data)
    lineStyle: "step", // "step" (value holds until next poll) | "linear"
    showPoints: false,
    showResets: true,
    showZones: true,
    showForecast: true,
  },
  daily: {
    size: "compact", // "compact" | "large"
    stack: "pool", // "pool" (Gemini / Claude-GPT) | "total"
    showAvg: true,
    showLabels: false,
    showCumulative: false,
  },
};

function cloneChartPrefs(src = DEFAULT_CHART_PREFS) {
  return {
    quota: { ...src.quota, series: { ...src.quota.series } },
    daily: { ...src.daily },
  };
}

function pickEnum(val, allowed, fallback) {
  return allowed.includes(val) ? val : fallback;
}

function pickBool(val, fallback) {
  return typeof val === "boolean" ? val : fallback;
}

export function sanitizeChartPrefs(raw) {
  const d = DEFAULT_CHART_PREFS;
  const out = cloneChartPrefs();
  if (!raw || typeof raw !== "object") return out;

  const q = raw.quota && typeof raw.quota === "object" ? raw.quota : {};
  out.quota.size = pickEnum(q.size, ["compact", "large"], d.quota.size);
  out.quota.valueMode = pickEnum(q.valueMode, ["remaining", "used"], d.quota.valueMode);
  out.quota.yScale = pickEnum(q.yScale, ["full", "auto"], d.quota.yScale);
  out.quota.lineStyle = pickEnum(q.lineStyle, ["step", "linear"], d.quota.lineStyle);
  for (const key of ["showPoints", "showResets", "showZones", "showForecast"]) {
    out.quota[key] = pickBool(q[key], d.quota[key]);
  }
  const sr = q.series && typeof q.series === "object" ? q.series : {};
  for (const key of ["g5", "gw", "t5", "tw"]) {
    out.quota.series[key] = pickBool(sr[key], d.quota.series[key]);
  }
  // Never allow all series hidden: fall back to the two 5h lines
  if (!Object.values(out.quota.series).some(Boolean)) {
    out.quota.series.g5 = true;
    out.quota.series.t5 = true;
  }

  const dl = raw.daily && typeof raw.daily === "object" ? raw.daily : {};
  out.daily.size = pickEnum(dl.size, ["compact", "large"], d.daily.size);
  out.daily.stack = pickEnum(dl.stack, ["pool", "total"], d.daily.stack);
  for (const key of ["showAvg", "showLabels", "showCumulative"]) {
    out.daily[key] = pickBool(dl[key], d.daily[key]);
  }
  return out;
}

function mergeChartPrefs(current, patch) {
  const cur = sanitizeChartPrefs(current);
  if (!patch || typeof patch !== "object") return cur;
  const pq = patch.quota && typeof patch.quota === "object" ? patch.quota : {};
  const pd = patch.daily && typeof patch.daily === "object" ? patch.daily : {};
  return sanitizeChartPrefs({
    quota: {
      ...cur.quota,
      ...pq,
      series: { ...cur.quota.series, ...(pq.series && typeof pq.series === "object" ? pq.series : {}) },
    },
    daily: { ...cur.daily, ...pd },
  });
}

export const DEFAULT_SETTINGS = {
  viewMode: "simple", // "simple" | "detailed"
  pollMode: "smart", // "smart" | "fixed" | "manual"
  pollIntervalMin: 10, // 2..120
  rangeDays: 14, // 7 | 14 | 30 | 0 (all)
  quotaChartRange: "7d", // "12h" | "24h" | "3d" | "7d" | "30d" | "all"
  chartPrefs: DEFAULT_CHART_PREFS,
  lastTheme: "", // "" | "dark" | "light" — last host theme, used to paint the cached view without a flash
  metric: "usd", // "usd" | "tokens"
  poolFilter: "all", // "all" | "gemini" | "3p"
  activeTab: "overview", // "overview" | "charts" | "heatmap" | "breakdown" | "leaderboard" | "settings"
  leaderboardNickname: "",
  leaderboardSort: "usd7d", // "usd7d" | "usdAll" | "tokens7d" | "tokensAll"
  leaderboardUrl: "", // optional custom Google Apps Script Web App URL
  customPrices: {}, // { [priceKey]: { input, cacheRead, output } }
};

export function resolveDataDir(cliDataDir) {
  if (cliDataDir && cliDataDir.trim()) {
    return cliDataDir.trim();
  }
  if (process.env.PLUGIN_DATA && process.env.PLUGIN_DATA.trim()) {
    return process.env.PLUGIN_DATA.trim();
  }
  return path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", "usage-limits");
}

function sanitizeCustomPrices(raw) {
  const out = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [key, val] of Object.entries(raw)) {
    if (!Object.prototype.hasOwnProperty.call(DEFAULT_PRICING, key)) continue;
    if (!val || typeof val !== "object") continue;
    const entry = {};
    for (const field of ["input", "cacheRead", "output"]) {
      const n = Number(val[field]);
      if (Number.isFinite(n) && n >= 0 && n <= 1000) {
        entry[field] = Number(n.toFixed(4));
      }
    }
    if (Object.keys(entry).length > 0) {
      out[key] = entry;
    }
  }
  return out;
}

function sanitizeSettings(raw) {
  const s = { ...DEFAULT_SETTINGS, customPrices: {}, chartPrefs: cloneChartPrefs() };
  if (!raw || typeof raw !== "object") return s;

  if (raw.viewMode === "simple" || raw.viewMode === "detailed") {
    s.viewMode = raw.viewMode;
  }

  if (["smart", "fixed", "manual"].includes(raw.pollMode)) {
    s.pollMode = raw.pollMode;
  }

  const interval = Number(raw.pollIntervalMin);
  if (Number.isFinite(interval)) {
    s.pollIntervalMin = Math.max(2, Math.min(120, Math.round(interval)));
  }

  const range = Number(raw.rangeDays);
  if ([0, 7, 14, 30, 90].includes(range)) {
    s.rangeDays = range;
  }

  if (QUOTA_CHART_RANGES.includes(raw.quotaChartRange)) {
    s.quotaChartRange = raw.quotaChartRange;
  }

  s.chartPrefs = sanitizeChartPrefs(raw.chartPrefs);

  if (raw.lastTheme === "dark" || raw.lastTheme === "light") {
    s.lastTheme = raw.lastTheme;
  }

  if (["usd", "tokens"].includes(raw.metric)) {
    s.metric = raw.metric;
  }

  if (["all", "gemini", "3p"].includes(raw.poolFilter)) {
    s.poolFilter = raw.poolFilter;
  }

  if (["overview", "charts", "heatmap", "breakdown", "leaderboard", "settings"].includes(raw.activeTab)) {
    s.activeTab = raw.activeTab;
  }

  if (typeof raw.leaderboardNickname === "string") {
    s.leaderboardNickname = raw.leaderboardNickname
      .replace(/[^a-zA-Z0-9\u0400-\u04FF _.#-]/g, "")
      .replace(/^[=+\-@.]+/, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 24);
  }

  if (["usd7d", "usdAll", "tokens7d", "tokensAll"].includes(raw.leaderboardSort)) {
    s.leaderboardSort = raw.leaderboardSort;
  }

  if (typeof raw.leaderboardUrl === "string") {
    const trimmed = raw.leaderboardUrl.trim();
    if (trimmed === "" || GAS_EXEC_URL_RE.test(trimmed)) {
      s.leaderboardUrl = trimmed;
    }
  }

  s.customPrices = sanitizeCustomPrices(raw.customPrices);
  return s;
}

export class SettingsStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.filePath = path.join(dataDir, "settings.json");
    this.cache = null;
  }

  async load() {
    if (this.cache) return this.#copy(this.cache);
    try {
      const txt = await fs.readFile(this.filePath, "utf8");
      this.cache = sanitizeSettings(JSON.parse(txt));
    } catch {
      this.cache = sanitizeSettings(null);
    }
    return this.#copy(this.cache);
  }

  #copy(s) {
    return { ...s, customPrices: { ...s.customPrices }, chartPrefs: cloneChartPrefs(s.chartPrefs) };
  }

  /** Bumps on every successful save: lets the snapshot memo detect settings changes cheaply. */
  get version() {
    return this.saveCount || 0;
  }

  async update(patch) {
    const current = await this.load();
    const nextRaw = { ...current, ...(patch || {}) };
    if (patch?.resetPrices) {
      nextRaw.customPrices = {};
    } else if (patch?.customPrices && typeof patch.customPrices === "object") {
      nextRaw.customPrices = { ...current.customPrices, ...patch.customPrices };
    }
    nextRaw.chartPrefs = mergeChartPrefs(current.chartPrefs, patch?.chartPrefs);
    const merged = sanitizeSettings(nextRaw);
    await fs.mkdir(this.dataDir, { recursive: true });
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${Date.now()}`;
    await fs.writeFile(tmpPath, JSON.stringify(merged, null, 2) + "\n", "utf8");
    await fs.rename(tmpPath, this.filePath);
    this.cache = merged;
    this.saveCount = (this.saveCount || 0) + 1;
    return this.#copy(merged);
  }
}
