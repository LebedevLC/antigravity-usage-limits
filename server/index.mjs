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

async function computeSnapshot(overrides = {}) {
  const [settings, transcripts] = await Promise.all([
    settingsStore.load(),
    transcriptScanner.scanAll(),
    quotaPoller.ensureLoaded(),
  ]);

  const effectiveSettings = {
    ...settings,
    ...(overrides.rangeDays !== undefined ? { rangeDays: overrides.rangeDays } : {}),
    ...(overrides.poolFilter !== undefined ? { poolFilter: overrides.poolFilter } : {}),
    ...(overrides.quotaChartRange !== undefined ? { quotaChartRange: overrides.quotaChartRange } : {}),
  };

  return buildUsageSnapshot({
    transcripts,
    quotaHistory: quotaPoller.getHistory(),
    pollMeta: quotaPoller.getStatusMeta(effectiveSettings),
    settings: effectiveSettings,
  });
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

async function loadAppHtml() {
  const overridePath = process.env.USAGE_LIMITS_APP_HTML;
  const htmlPath =
    overridePath && overridePath.trim()
      ? overridePath.trim()
      : path.join(PLUGIN_ROOT, "dist", "app.html");
  return await fs.readFile(htmlPath, "utf8");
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
    const html = await loadAppHtml();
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
      quotaChartRange: z.enum(["24h", "7d", "30d"]).optional(),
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
      quotaChartRange: z.enum(["24h", "7d", "30d"]).optional(),
      metric: z.enum(["usd", "tokens"]).optional(),
      poolFilter: z.enum(["all", "gemini", "3p"]).optional(),
      activeTab: z.enum(["overview", "charts", "heatmap", "breakdown", "settings"]).optional(),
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

async function main() {
  await quotaPoller.ensureLoaded();
  quotaPoller.startBackgroundLoop();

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
