import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { DEFAULT_PRICING } from "./pricing.mjs";

export const GAS_EXEC_URL_RE =
  /^https:\/\/script\.google\.com\/macros\/s\/[a-zA-Z0-9_-]{20,140}\/exec$/;

export const DEFAULT_SETTINGS = {
  viewMode: "simple", // "simple" | "detailed"
  pollMode: "smart", // "smart" | "fixed" | "manual"
  pollIntervalMin: 10, // 2..120
  rangeDays: 14, // 7 | 14 | 30 | 0 (all)
  quotaChartRange: "7d", // "24h" | "7d" | "30d"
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
  const s = { ...DEFAULT_SETTINGS, customPrices: {} };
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

  if (["24h", "7d", "30d"].includes(raw.quotaChartRange)) {
    s.quotaChartRange = raw.quotaChartRange;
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
    if (this.cache) return { ...this.cache, customPrices: { ...this.cache.customPrices } };
    try {
      const txt = await fs.readFile(this.filePath, "utf8");
      this.cache = sanitizeSettings(JSON.parse(txt));
    } catch {
      this.cache = sanitizeSettings(null);
    }
    return { ...this.cache, customPrices: { ...this.cache.customPrices } };
  }

  async update(patch) {
    const current = await this.load();
    const nextRaw = { ...current, ...(patch || {}) };
    if (patch?.resetPrices) {
      nextRaw.customPrices = {};
    } else if (patch?.customPrices && typeof patch.customPrices === "object") {
      nextRaw.customPrices = { ...current.customPrices, ...patch.customPrices };
    }
    const merged = sanitizeSettings(nextRaw);
    await fs.mkdir(this.dataDir, { recursive: true });
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${Date.now()}`;
    await fs.writeFile(tmpPath, JSON.stringify(merged, null, 2) + "\n", "utf8");
    await fs.rename(tmpPath, this.filePath);
    this.cache = merged;
    return { ...merged, customPrices: { ...merged.customPrices } };
  }
}
