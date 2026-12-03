#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  registerAppTool,
  registerAppResource,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";

import { SettingsStore, resolveDataDir } from "./settings.mjs";
import { UsageTranscriptScanner } from "./transcripts.mjs";
import { QuotaPoller } from "./quota-poller.mjs";
import { buildUsageSnapshot } from "./analytics.mjs";
import { UpdateChecker } from "./updater.mjs";
import { LeaderboardClient, validateNicknameClient } from "./leaderboard.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");
const APP_URI = "ui://usage-limits/app.html";

function parseCliArgs(argv) {
  let dataDir = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--data_dir=")) {
      dataDir = arg.slice("--data_dir=".length);
    } else if (arg === "--data_dir" && argv[i + 1]) {
      dataDir = argv[++i];
    }
  }
  return { dataDir };
}

const cli = parseCliArgs(process.argv.slice(2));
const dataDir = resolveDataDir(cli.dataDir);
const settingsStore = new SettingsStore(dataDir);
const transcriptScanner = new UsageTranscriptScanner();
const quotaPoller = new QuotaPoller({
  dataDir,
  settingsStore,
  transcriptScanner,
});
const updateChecker = new UpdateChecker({
  pluginRoot: PLUGIN_ROOT,
  dataDir,
});
const leaderboardClient = new LeaderboardClient({
  dataDir,
});

function fmtUsd(v) {
  const n = Number(v) || 0;
  if (n >= 100) return `$${n.toFixed(1)}`;
  if (n >= 1) return `$${n.toFixed(2)}`;
  return `$${n.toFixed(3)}`;
}

function fmtTokensShort(n) {
  const v = Number(n) || 0;
  if (v >= 1_000_000_000) return `${(v / 1_000_000_000).toFixed(2)}B`;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
  return String(v);
}

// ---------- Snapshot memo (one computation shared by every open view) ----------
// Every chat that opens the pane talks to this single MCP server process. Without a memo,
// N open panes polling every 30s would recompute analytics N times; with it, concurrent and
// near-simultaneous requests share one result (single-flight + short TTL).
const SNAPSHOT_TTL_MS = 8_000;
const snapshotMemo = new Map(); // key -> { at, value, promise }
let lastDefaultSnapshot = null; // last snapshot computed with no overrides (for the instant-open boot payload)
let bootCacheWriteAt = 0;
const BOOT_CACHE_FILE = path.join(dataDir, "snapshot-cache.json");

function memoKey(overrides, settings) {
  const history = quotaPoller.getHistory();
  const last = history.length > 0 ? history[history.length - 1].tsMs : 0;
  const upd = updateChecker.getInfo() || {};
  return JSON.stringify([
    overrides.rangeDays ?? null,
    overrides.poolFilter ?? null,
    overrides.quotaChartRange ?? null,
    settingsStore.version,
    settings.quotaChartRange,
    history.length,
    last,
    upd.checkedAt || null,
    upd.latestVersion || null,
  ]);
}

async function computeSnapshot(overrides = {}) {
  const settings = await settingsStore.load();
  await Promise.all([quotaPoller.ensureLoaded(), updateChecker.ensureLoaded()]);
  const key = memoKey(overrides, settings);
  const now = Date.now();
  const hit = snapshotMemo.get(key);
  if (hit?.promise) return hit.promise;
  if (hit?.value && now - hit.at < SNAPSHOT_TTL_MS) return hit.value;

  const promise = computeSnapshotUncached(overrides, settings)
    .then((value) => {
      snapshotMemo.set(key, { at: Date.now(), value, promise: null });
      // Keep the memo tiny: drop stale keys
      for (const [k, v] of snapshotMemo) {
        if (k !== key && Date.now() - v.at > SNAPSHOT_TTL_MS * 4) snapshotMemo.delete(k);
      }
      const isDefault =
        overrides.rangeDays === undefined &&
        overrides.poolFilter === undefined &&
        overrides.quotaChartRange === undefined;
      if (isDefault) {
        lastDefaultSnapshot = value;
        persistBootCache(value);
      }
      return value;
    })
    .catch((err) => {
      snapshotMemo.delete(key);
      throw err;
    });
  snapshotMemo.set(key, { at: now, value: hit?.value || null, promise });
  return promise;
}

function invalidateSnapshotMemo() {
  snapshotMemo.clear();
}

function persistBootCache(snapshot) {
  // At most once a minute: the file only matters right after a server restart
  const now = Date.now();
  if (now - bootCacheWriteAt < 60_000) return;
  bootCacheWriteAt = now;
  const tmp = `${BOOT_CACHE_FILE}.tmp.${process.pid}`;
  fs.mkdir(dataDir, { recursive: true })
    .then(() => fs.writeFile(tmp, JSON.stringify(snapshot), "utf8"))
    .then(() => fs.rename(tmp, BOOT_CACHE_FILE))
    .catch(() => {});
}

async function readBootCache() {
  try {
    const txt = await fs.readFile(BOOT_CACHE_FILE, "utf8");
    if (txt.length > 2_000_000) return null;
    const snap = JSON.parse(txt);
    return snap && typeof snap === "object" && snap.kpis ? snap : null;
  } catch {
    return null;
  }
}

/** Best snapshot available within ~350ms: fresh if cheap, otherwise memory/disk cache. */
async function getBootSnapshot() {
  const fresh = computeSnapshot({}).catch(() => null);
  const timeout = new Promise((resolve) => setTimeout(() => resolve(null), 350));
  const snap = await Promise.race([fresh, timeout]);
  if (snap) return snap;
  return lastDefaultSnapshot || (await readBootCache());
}

async function computeSnapshotUncached(overrides, settings) {
  const [transcripts] = await Promise.all([transcriptScanner.scanAll()]);

  const effectiveSettings = {
    ...settings,
    ...(overrides.rangeDays !== undefined ? { rangeDays: overrides.rangeDays } : {}),
    ...(overrides.poolFilter !== undefined ? { poolFilter: overrides.poolFilter } : {}),
    ...(overrides.quotaChartRange !== undefined ? { quotaChartRange: overrides.quotaChartRange } : {}),
  };

  const base = buildUsageSnapshot({
    transcripts,
    quotaHistory: quotaPoller.getHistory(),
    pollMeta: quotaPoller.getStatusMeta(effectiveSettings),
    settings: effectiveSettings,
  });

  return {
    ...base,
    updateInfo: updateChecker.getInfo(),
  };
}

function buildModelSummaryText(snap) {
  const parts = [];
  if (snap.quota?.hasData) {
    const qLines = [];
    for (const g of snap.quota.groups || []) {
      const bStr = (g.buckets || [])
        .map((b) => `${b.window}: ${b.remainingPct}%`)
        .join(", ");
      qLines.push(`${g.name} (${bStr})`);
    }
    parts.push(`Лимиты: ${qLines.join(" | ")}.`);
  } else {
    parts.push("Лимиты CLI: пока нет снимка (идёт загрузка или офлайн).");
  }

  parts.push(
    `API-эквивалент: 5ч=${fmtUsd(snap.kpis.last5h.usd)} (${fmtTokensShort(snap.kpis.last5h.totalTokens)}), ` +
      `сегодня=${fmtUsd(snap.kpis.today.usd)}, ` +
      `7д=${fmtUsd(snap.kpis.last7d.usd)} (экономия кэша ${fmtUsd(snap.kpis.last7d.cacheSavingsUsd)}).`
  );

  if (snap.highlights?.peakDay || snap.highlights?.peakHour) {
    const hBits = [];
    if (snap.highlights.peakDay) {
      hBits.push(`пик день: ${snap.highlights.peakDay.label} (${fmtUsd(snap.highlights.peakDay.usd)})`);
    }
    if (snap.highlights.peakHour) {
      hBits.push(`пик час: ${snap.highlights.peakHour.label}`);
    }
    parts.push(hBits.join(", ") + ".");
  }

  return parts.join(" ");
}

let appHtmlCache = { path: null, mtimeMs: 0, text: "" };

async function loadAppHtml() {
  const overridePath = process.env.USAGE_LIMITS_APP_HTML;
  const htmlPath =
    overridePath && overridePath.trim()
      ? overridePath.trim()
      : path.join(PLUGIN_ROOT, "dist", "app.html");
  // Cheap stat per open; re-read only after a rebuild (keeps "reopen picks up new UI" behaviour)
  const st = await fs.stat(htmlPath);
  if (appHtmlCache.path !== htmlPath || appHtmlCache.mtimeMs !== st.mtimeMs) {
    appHtmlCache = { path: htmlPath, mtimeMs: st.mtimeMs, text: await fs.readFile(htmlPath, "utf8") };
  }
  return appHtmlCache.text;
}

/** JSON safe to embed inside <script type="application/json"> (no tag breakout). */
function jsonForScriptTag(value) {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/**
 * Instant open: the view gets the last snapshot baked into its HTML, so it paints the real
 * dashboard immediately (no spinner / blank frame) and then refreshes in the background.
 */
async function buildAppHtmlWithBoot() {
  const [html, settings] = await Promise.all([loadAppHtml(), settingsStore.load()]);
  let out = html;
  if (settings.lastTheme === "light" || settings.lastTheme === "dark") {
    out = out.replace('<html lang="ru"', `<html lang="ru" data-theme="${settings.lastTheme}"`);
  }
  let snap = null;
  try {
    snap = await getBootSnapshot();
  } catch {
    snap = null;
  }
  if (snap) {
    const payload = jsonForScriptTag({ cachedAtMs: Date.now(), snapshot: snap });
    out = out.replace(
      "<!-- __BOOT_DATA__ -->",
      () => `<script id="boot-data" type="application/json">${payload}</script>`
    );
  }
  return out;
}

const server = new McpServer(
  {
    name: "usage-limits-tracker",
    version: "1.0.0",
  },
  {
    capabilities: {
      resources: {},
      tools: {},
    },
  }
);

// 1. Self-contained single HTML UI resource
registerAppResource(
  server,
  "Лимиты и расходы UI",
  APP_URI,
  {
    description:
      "Интерактивный дашборд реальных лимитов Antigravity (через agy CLI), истории квот, пересчёта в API USD и анализа активности по часам, дням и неделям.",
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
  async () => {
    const html = await buildAppHtmlWithBoot();
    return {
      contents: [
        {
          uri: APP_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: html,
          _meta: {
            ui: {
              prefersBorder: false,
            },
          },
        },
      ],
    };
  }
);

// 2. Primary model-visible + sidebar/aux_pane entrypoint tool
registerAppTool(
  server,
  "open_usage_limits",
  {
    title: "Лимиты и расходы",
    description:
      "Открывает интерактивный дашборд лимитов Antigravity (реальные 5h и недельные квоты из agy CLI, кривая квот, пересчёт токенов в API USD, тепловые карты по дням/часам и разбивка по моделям/проектам).",
    inputSchema: {
      rangeDays: z
        .number()
        .optional()
        .describe("Период аналитики в днях: 7, 14, 30 или 0 (всё время)."),
      poolFilter: z
        .enum(["all", "gemini", "3p"])
        .optional()
        .describe("Фильтр пула моделей: all, gemini или 3p (Claude/GPT)."),
      refreshQuota: z
        .boolean()
        .optional()
        .describe("Если true — предварительно выполнить свежий запрос к agy /usage."),
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
      },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "Лимиты и расходы" },
          { type: "global", title: "Лимиты и расходы" },
        ],
      },
    },
  },
  async (args) => {
    await quotaPoller.ensureLoaded();
    if (args?.refreshQuota) {
      await quotaPoller.pollNow({ reason: "manual" });
    } else if (!quotaPoller.getLatest() && process.env.AGY_DISABLE_AUTO_POLL !== "1") {
      // Kick off non-blocking background fetch if no cached quota yet so UI opens immediately
      quotaPoller.evaluateTick({ isStartup: true }).catch(() => {});
    }

    const snapshot = await computeSnapshot({
      rangeDays: args?.rangeDays,
      poolFilter: args?.poolFilter,
    });

    return {
      content: [{ type: "text", text: buildModelSummaryText(snapshot) }],
      structuredContent: snapshot,
    };
  }
);

// 3. App-only: fetch fresh snapshot (local transcripts + cached quota history)
registerAppTool(
  server,
  "get_usage_snapshot",
  {
    title: "Обновить снимок аналитики",
    description: "App-only: возвращает актуальную аналитику из транскриптов и историю квот.",
    inputSchema: {
      rangeDays: z.number().optional(),
      poolFilter: z.enum(["all", "gemini", "3p"]).optional(),
      quotaChartRange: z.enum(["12h", "24h", "3d", "7d", "30d", "all"]).optional(),
    },
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
  async (args) => {
    const snapshot = await computeSnapshot({
      rangeDays: args?.rangeDays,
      poolFilter: args?.poolFilter,
      quotaChartRange: args?.quotaChartRange,
    });
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: snapshot,
    };
  }
);

// 4. App-only: explicit manual refresh via `agy -p /usage --output-format json`
registerAppTool(
  server,
  "refresh_quota_now",
  {
    title: "Запросить лимиты из agy CLI",
    description: "App-only: выполняет разовый запрос agy -p /usage --output-format json (с защитой кулдауном).",
    inputSchema: {
      force: z.boolean().optional(),
    },
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
  async (args) => {
    const result = await quotaPoller.pollNow({
      reason: "manual",
      force: Boolean(args?.force),
    });
    // Poll status (ok / throttled / error) must be visible right away, not after the memo TTL
    invalidateSnapshotMemo();
    const snapshot = await computeSnapshot({});
    return {
      content: [{ type: "text", text: result.ok ? "refreshed" : result.throttled ? "throttled" : "error" }],
      structuredContent: {
        refreshResult: {
          ok: Boolean(result.ok),
          throttled: Boolean(result.throttled),
          cooldownRemainingSec: result.cooldownRemainingSec || 0,
          error: result.error || null,
          errorKind: result.errorKind || null,
        },
        snapshot,
      },
    };
  }
);

// 5. App-only: save user settings & custom API prices in ${PLUGIN_DATA}/settings.json
registerAppTool(
  server,
  "update_usage_settings",
  {
    title: "Сохранить настройки лимитов и тарифов",
    description: "App-only: сохраняет настройки опроса, фильтры и таблицу тарифов USD в PLUGIN_DATA.",
    inputSchema: {
      viewMode: z.enum(["simple", "detailed"]).optional(),
      pollMode: z.enum(["smart", "fixed", "manual"]).optional(),
      pollIntervalMin: z.number().optional(),
      rangeDays: z.number().optional(),
      quotaChartRange: z.enum(["12h", "24h", "3d", "7d", "30d", "all"]).optional(),
      metric: z.enum(["usd", "tokens"]).optional(),
      poolFilter: z.enum(["all", "gemini", "3p"]).optional(),
      activeTab: z.enum(["overview", "charts", "heatmap", "breakdown", "leaderboard", "settings"]).optional(),
      lastTheme: z.enum(["dark", "light"]).optional(),
      chartPrefs: z
        .object({
          quota: z
            .object({
              size: z.enum(["compact", "large"]).optional(),
              series: z
                .object({
                  g5: z.boolean().optional(),
                  gw: z.boolean().optional(),
                  t5: z.boolean().optional(),
                  tw: z.boolean().optional(),
                })
                .optional(),
              valueMode: z.enum(["remaining", "used"]).optional(),
              yScale: z.enum(["full", "auto"]).optional(),
              lineStyle: z.enum(["step", "linear"]).optional(),
              showPoints: z.boolean().optional(),
              showResets: z.boolean().optional(),
              showZones: z.boolean().optional(),
              showForecast: z.boolean().optional(),
            })
            .optional(),
          daily: z
            .object({
              size: z.enum(["compact", "large"]).optional(),
              stack: z.enum(["pool", "total"]).optional(),
              showAvg: z.boolean().optional(),
              showLabels: z.boolean().optional(),
              showCumulative: z.boolean().optional(),
            })
            .optional(),
        })
        .optional(),
      leaderboardNickname: z.string().optional(),
      leaderboardSort: z.enum(["usd7d", "usdAll", "tokens7d", "tokensAll"]).optional(),
      leaderboardUrl: z.string().optional(),
      customPrices: z
        .record(
          z.object({
            input: z.number().optional(),
            cacheRead: z.number().optional(),
            output: z.number().optional(),
          })
        )
        .optional(),
      resetPrices: z.boolean().optional(),
    },
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
  async (patch) => {
    const saved = await settingsStore.update(patch);
    const snapshot = await computeSnapshot({});
    return {
      content: [{ type: "text", text: "saved" }],
      structuredContent: {
        settings: saved,
        snapshot,
      },
    };
  }
);

// 6. App-only: check GitHub for plugin updates
registerAppTool(
  server,
  "check_plugin_updates",
  {
    title: "Проверить обновления плагина",
    description: "App-only: сравнивает локальную версию plugin.json с актуальной версией на GitHub.",
    inputSchema: {
      force: z.boolean().optional(),
    },
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
  async (args) => {
    const updateInfo = await updateChecker.checkNow({ force: args?.force !== false });
    return {
      content: [{ type: "text", text: updateInfo.updateAvailable ? "update_available" : "up_to_date" }],
      structuredContent: { updateInfo },
    };
  }
);

// 7. App-only: fetch Top-20 leaderboard + local standardized preview
registerAppTool(
  server,
  "get_leaderboard",
  {
    title: "Загрузить таблицу рейтинга",
    description: "App-only: запрашивает Топ-20 рейтинга и формирует превью стандартных цифр пользователя.",
    inputSchema: {
      sort: z.enum(["usd7d", "usdAll", "tokens7d", "tokensAll"]).optional(),
      limit: z.number().optional(),
    },
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
  async (args) => {
    const [settings, transcripts] = await Promise.all([
      settingsStore.load(),
      transcriptScanner.scanAll(),
    ]);
    const sort = args?.sort || settings.leaderboardSort || "usd7d";
    const limit = Math.max(5, Math.min(50, Number(args?.limit) || 20));
    const board = await leaderboardClient.fetchTop({ settings, transcripts, sort, limit });
    return {
      content: [{ type: "text", text: board.ok ? "ok" : board.status || "error" }],
      structuredContent: { leaderboard: board },
    };
  }
);

// 8. App-only: submit user's standardized stats to leaderboard (manual opt-in only)
registerAppTool(
  server,
  "submit_leaderboard",
  {
    title: "Отправить результат в рейтинг",
    description: "App-only: добровольно отправляет агрегированные цифры расхода по стандартным тарифам.",
    inputSchema: {
      nickname: z.string().optional(),
      sort: z.enum(["usd7d", "usdAll", "tokens7d", "tokensAll"]).optional(),
    },
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
  async (args) => {
    const rawNick = typeof args?.nickname === "string" ? args.nickname : null;
    if (rawNick !== null) {
      const check = validateNicknameClient(rawNick);
      if (!check.ok) {
        return {
          content: [{ type: "text", text: "error" }],
          structuredContent: { ok: false, error: check.error },
        };
      }
    }
    const patch = {};
    if (rawNick !== null) patch.leaderboardNickname = rawNick;
    if (args?.sort) patch.leaderboardSort = args.sort;
    const settings = Object.keys(patch).length > 0
      ? await settingsStore.update(patch)
      : await settingsStore.load();
    const transcripts = await transcriptScanner.scanAll();
    const sort = args?.sort || settings.leaderboardSort || "usd7d";
    const res = await leaderboardClient.submit({
      settings,
      transcripts,
      nickname: rawNick !== null ? rawNick : settings.leaderboardNickname,
      sort,
    });
    return {
      content: [{ type: "text", text: res.ok ? "submitted" : "error" }],
      structuredContent: res,
    };
  }
);

// 9. App-only: remove user's own entry from leaderboard
registerAppTool(
  server,
  "delete_leaderboard_entry",
  {
    title: "Удалить мою запись из рейтинга",
    description: "App-only: удаляет запись текущего пользователя по локальному editToken.",
    inputSchema: {
      sort: z.enum(["usd7d", "usdAll", "tokens7d", "tokensAll"]).optional(),
    },
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
  async (args) => {
    const [settings, transcripts] = await Promise.all([
      settingsStore.load(),
      transcriptScanner.scanAll(),
    ]);
    const sort = args?.sort || settings.leaderboardSort || "usd7d";
    const res = await leaderboardClient.deleteMine({ settings, transcripts, sort });
    return {
      content: [{ type: "text", text: res.ok ? "deleted" : "error" }],
      structuredContent: res,
    };
  }
);

async function main() {
  await Promise.all([quotaPoller.ensureLoaded(), updateChecker.ensureLoaded()]);
  quotaPoller.startBackgroundLoop();
  updateChecker.startAutoCheck();

  const cleanup = () => {
    quotaPoller.stop();
  };
  process.once("SIGTERM", cleanup);
  process.once("SIGINT", cleanup);
  process.once("exit", cleanup);

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("[usage-limits-tracker] fatal:", err);
  process.exit(1);
});
