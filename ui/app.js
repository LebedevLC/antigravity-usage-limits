import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import { createCharts, resolveChartPrefs, QUOTA_LINES } from "./charts.js";

const app = new App({ name: "usage-limits-tracker", version: "1.0.0" }, {});

const state = {
  connected: false,
  snapshot: null,
  viewMode: "simple", // "simple" | "detailed"
  simpleRightChart: "hours", // "hours" | "quota"
  activeTab: "overview",
  hourProfileMode: "sum", // "sum" | "avg"
  refreshingQuota: false,
  inFlightSnapshot: false,
  savingSettings: false,
  checkingUpdates: false,
  updateInfo: null,
  leaderboard: null,
  loadingLeaderboard: false,
  submittingLeaderboard: false,
  nicknameDraft: "",
  leaderboardUrlDraft: "",
  priceDraft: {},
  pollTimer: null,
  tickTimer: null,
  bootstrapTimers: [],
  fromCache: false, // true while showing the snapshot baked into the HTML (instant open)
  cachedAtMs: null,
  fullscreenChart: null, // "quota" | "daily" | null
  chartSettingsOpen: { quota: false, daily: false },
  hoverHost: null,
};

// ---------- Formatters ----------

function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtUsd(v) {
  const n = Number(v) || 0;
  if (n >= 1000) return `$${n.toFixed(0)}`;
  if (n >= 100) return `$${n.toFixed(1)}`;
  if (n >= 1) return `$${n.toFixed(2)}`;
  if (n >= 0.01) return `$${n.toFixed(3)}`;
  if (n === 0) return "$0.00";
  return `$${n.toFixed(4)}`;
}

function fmtUsdCompact(v) {
  const n = Number(v) || 0;
  if (n >= 100) return `$${Math.round(n)}`;
  if (n >= 10) return `$${n.toFixed(1)}`;
  if (n >= 1) return `$${n.toFixed(2)}`;
  return `$${n.toFixed(2)}`;
}

function fmtTokens(n) {
  const v = Number(n) || 0;
  if (v >= 1_000_000_000) return `${(v / 1_000_000_000).toFixed(2)}B`;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(v >= 100_000_000 ? 0 : 1)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(v >= 100_000 ? 0 : 1)}K`;
  return String(Math.round(v));
}

function fmtMetric(usd, tokens, metric) {
  return metric === "tokens" ? fmtTokens(tokens) : fmtUsd(usd);
}

function fmtDurationSec(sec) {
  if (sec == null || !Number.isFinite(sec)) return "—";
  if (sec <= 0) return "сейчас";
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${d}д ${h}ч`;
  if (h > 0) return `${h}ч ${m}м`;
  return `${Math.max(1, m)}м`;
}

function fmtResetClock(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const targetStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const dayDiff = Math.round((targetStart - todayStart) / 86_400_000);
  const timeStr = d.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
  if (dayDiff === 0) return `сегодня, ${timeStr}`;
  if (dayDiff === 1) return `завтра, ${timeStr}`;
  const dayStr = d.toLocaleDateString("ru-RU", { day: "numeric", month: "short" });
  return `${dayStr}, ${timeStr}`;
}

function fmtShortTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
}

function fmtDateTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("ru-RU", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function fmtAgoSec(sec) {
  if (sec == null || !Number.isFinite(sec)) return "—";
  if (sec < 60) return "только что";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}м назад`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}ч назад`;
  return `${Math.floor(hr / 24)}д назад`;
}

function pctLevel(pct) {
  if (pct > 50) return "ok";
  if (pct > 20) return "warn";
  return "danger";
}

function pad2(n) {
  return n < 10 ? `0${n}` : String(n);
}

// ---------- Toast & Tooltip ----------

let toastTimer = null;
function showToast(msg) {
  const el = document.getElementById("toast");
  if (!el) return;
  el.textContent = msg;
  el.classList.add("visible");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("visible"), 2600);
}

const tooltipEl = document.getElementById("tooltip");
function showTooltip(html, clientX, clientY) {
  if (!tooltipEl) return;
  tooltipEl.innerHTML = html;
  tooltipEl.classList.add("visible");
  positionTooltip(clientX, clientY);
}

function positionTooltip(clientX, clientY) {
  if (!tooltipEl) return;
  const pad = 12;
  const rect = tooltipEl.getBoundingClientRect();
  let x = clientX + 14;
  let y = clientY - rect.height - 10;
  if (x + rect.width + pad > window.innerWidth) {
    x = Math.max(pad, clientX - rect.width - 14);
  }
  if (y < pad) {
    y = Math.min(window.innerHeight - rect.height - pad, clientY + 16);
  }
  tooltipEl.style.left = `${x}px`;
  tooltipEl.style.top = `${y}px`;
}

function hideTooltip() {
  if (tooltipEl) tooltipEl.classList.remove("visible");
}

// ---------- Server RPC helpers ----------

async function fetchSnapshot(overrides = {}) {
  if (!state.connected || state.inFlightSnapshot) return;
  state.inFlightSnapshot = true;
  try {
    const res = await app.callServerTool({
      name: "get_usage_snapshot",
      arguments: overrides,
    });
    if (res?.structuredContent) {
      applySnapshot(res.structuredContent);
    }
  } catch {
    // ignore background polling error
  } finally {
    state.inFlightSnapshot = false;
  }
}

async function refreshQuotaNow() {
  if (!state.connected || state.refreshingQuota) return;
  state.refreshingQuota = true;
  render();
  try {
    const res = await app.callServerTool({
      name: "refresh_quota_now",
      arguments: {},
    });
    const sc = res?.structuredContent;
    if (sc?.snapshot) {
      applySnapshot(sc.snapshot);
    }
    const rr = sc?.refreshResult;
    if (rr?.ok) {
      showToast("Лимиты обновлены из agy CLI");
    } else if (rr?.throttled) {
      showToast(`Подожди ${rr.cooldownRemainingSec}с перед повторным запросом`);
    } else if (rr?.error) {
      showToast(`CLI: ${rr.error}`);
    }
  } catch (err) {
    showToast(`Ошибка обновления: ${err?.message || "неизвестно"}`);
  } finally {
    state.refreshingQuota = false;
    render();
  }
}

async function saveSettings(patch, toastMsg = null) {
  if (!state.connected) return;
  state.savingSettings = true;
  try {
    const res = await app.callServerTool({
      name: "update_usage_settings",
      arguments: patch,
    });
    if (res?.structuredContent?.snapshot) {
      applySnapshot(res.structuredContent.snapshot);
    }
    if (toastMsg) showToast(toastMsg);
  } catch (err) {
    showToast(`Не удалось сохранить: ${err?.message || "ошибка"}`);
  } finally {
    state.savingSettings = false;
    render();
  }
}

async function copyText(text, label = "Скопировано") {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      showToast(label);
      return;
    }
  } catch {
    // fallback
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    document.execCommand("copy");
    document.body.removeChild(ta);
    showToast(label);
  } catch {
    showToast("Не удалось скопировать");
  }
}

const ALLOWED_EXTERNAL_PREFIXES = [
  "https://github.com/LebedevLC/",
  "https://lebedevlc.github.io/",
];
const GAS_EXEC_RE = /^https:\/\/script\.google\.com\/macros\/s\/[a-zA-Z0-9_-]{20,140}\/exec$/;

async function openExternalUrl(url) {
  if (!url || !ALLOWED_EXTERNAL_PREFIXES.some((p) => url.startsWith(p))) {
    showToast("Внешняя ссылка заблокирована политикой безопасности");
    return;
  }
  try {
    await app.openLink({ url });
  } catch {
    await copyText(url, "Ссылка скопирована в буфер");
  }
}

async function checkUpdatesNow() {
  if (!state.connected || state.checkingUpdates) return;
  state.checkingUpdates = true;
  render();
  try {
    const res = await app.callServerTool({
      name: "check_plugin_updates",
      arguments: { force: true },
    });
    const info = res?.structuredContent?.updateInfo;
    if (info) {
      state.updateInfo = info;
      if (state.snapshot) state.snapshot.updateInfo = info;
      if (info.status === "ok") {
        showToast(
          info.updateAvailable
            ? `Доступно обновление v${info.latestVersion}!`
            : `Установлена последняя версия (v${info.currentVersion})`
        );
      } else {
        showToast(info.error || "Не удалось проверить обновления");
      }
    }
  } catch (err) {
    showToast(`Ошибка проверки: ${err?.message || "неизвестно"}`);
  } finally {
    state.checkingUpdates = false;
    render();
  }
}

async function loadLeaderboard(sortOverride = null) {
  if (!state.connected || state.loadingLeaderboard) return;
  state.loadingLeaderboard = true;
  render();
  try {
    const sort = sortOverride || state.snapshot?.settings?.leaderboardSort || "usd7d";
    const res = await app.callServerTool({
      name: "get_leaderboard",
      arguments: { sort, limit: 20 },
    });
    if (res?.structuredContent?.leaderboard) {
      state.leaderboard = res.structuredContent.leaderboard;
    }
  } catch (err) {
    showToast(`Рейтинг: ${err?.message || "ошибка загрузки"}`);
  } finally {
    state.loadingLeaderboard = false;
    render();
  }
}

async function submitLeaderboardNow() {
  if (!state.connected || state.submittingLeaderboard) return;
  state.submittingLeaderboard = true;
  render();
  try {
    const sort = state.leaderboard?.sort || state.snapshot?.settings?.leaderboardSort || "usd7d";
    const res = await app.callServerTool({
      name: "submit_leaderboard",
      arguments: {
        nickname: state.nicknameDraft || "",
        sort,
      },
    });
    const sc = res?.structuredContent;
    if (sc?.ok) {
      if (sc.board) state.leaderboard = sc.board;
      const rankStr = sc.me?.rank ? ` · твоё место #${sc.me.rank}` : "";
      showToast(`Результат отправлен в рейтинг${rankStr}`);
    } else {
      showToast(sc?.error || "Не удалось отправить результат");
    }
  } catch (err) {
    showToast(`Ошибка отправки: ${err?.message || "неизвестно"}`);
  } finally {
    state.submittingLeaderboard = false;
    render();
  }
}

async function deleteLeaderboardNow() {
  if (!state.connected || state.submittingLeaderboard) return;
  state.submittingLeaderboard = true;
  render();
  try {
    const sort = state.leaderboard?.sort || state.snapshot?.settings?.leaderboardSort || "usd7d";
    const res = await app.callServerTool({
      name: "delete_leaderboard_entry",
      arguments: { sort },
    });
    const sc = res?.structuredContent;
    if (sc?.ok) {
      if (sc.board) state.leaderboard = sc.board;
      showToast("Твоя запись удалена из рейтинга");
    } else {
      showToast(sc?.error || "Не удалось удалить запись");
    }
  } catch (err) {
    showToast(`Ошибка удаления: ${err?.message || "неизвестно"}`);
  } finally {
    state.submittingLeaderboard = false;
    render();
  }
}

function applySnapshot(snap, { fromCache = false } = {}) {
  if (!snap) return;
  const firstLoad = !state.snapshot;
  state.snapshot = snap;
  state.fromCache = fromCache;
  if (snap.updateInfo) {
    state.updateInfo = snap.updateInfo;
  }
  if (firstLoad && snap.settings?.viewMode) {
    state.viewMode = snap.settings.viewMode;
  }
  if (firstLoad && snap.settings?.activeTab) {
    state.activeTab = snap.settings.activeTab;
  }
  if (firstLoad) {
    state.nicknameDraft = snap.settings?.leaderboardNickname || "";
    state.leaderboardUrlDraft = snap.settings?.leaderboardUrl || "";
  }
  syncPriceDraft(snap);
  render();

  if (firstLoad && state.viewMode === "detailed" && state.activeTab === "leaderboard") {
    loadLeaderboard();
  }

  // If first load has no quota yet and auto-poll is enabled, check again shortly for startup CLI result
  if (firstLoad && !snap.quota?.hasData && snap.settings?.pollMode !== "manual") {
    for (const t of state.bootstrapTimers) clearTimeout(t);
    state.bootstrapTimers = [
      setTimeout(() => fetchSnapshot(), 4500),
      setTimeout(() => fetchSnapshot(), 10000),
      setTimeout(() => fetchSnapshot(), 18000),
    ];
  }
}

function syncPriceDraft(snap) {
  if (!Array.isArray(snap?.pricingTable)) return;
  const next = {};
  for (const row of snap.pricingTable) {
    next[row.key] = {
      input: row.input,
      cacheRead: row.cacheRead,
      output: row.output,
    };
  }
  state.priceDraft = next;
}

// ---------- SVG Chart Builders ----------

// ---------- Configurable charts: "Расход по дням" & "История серверных квот" ----------

const charts = createCharts({
  esc,
  fmtUsd,
  fmtUsdCompact,
  fmtTokens,
  fmtDateTime,
  showTooltip,
  hideTooltip,
});

function prefsFor(id) {
  return resolveChartPrefs(state.snapshot?.settings, id);
}

/** Optimistic: redraw immediately, persist in background (shared by every open view). */
function setChartPref(id, patch) {
  const snap = state.snapshot;
  if (!snap) return;
  const cur = prefsFor(id);
  const next = { ...cur, ...patch };
  if (patch.series) next.series = { ...cur.series, ...patch.series };
  snap.settings = {
    ...snap.settings,
    chartPrefs: { ...(snap.settings?.chartPrefs || {}), [id]: next },
  };
  render();
  saveSettings({ chartPrefs: { [id]: patch } });
}

const QUOTA_RANGES = [
  ["12h", "12ч"],
  ["24h", "24ч"],
  ["3d", "3д"],
  ["7d", "7д"],
  ["30d", "30д"],
  ["all", "Всё"],
];

const DAY_RANGES = [
  [7, "7д"],
  [14, "14д"],
  [30, "30д"],
  [0, "Всё"],
];

function segHtml(items, current, action, extraAttrs = "") {
  return `<div class="seg">${items
    .map(
      ([v, l]) =>
        `<button class="seg-btn ${String(current) === String(v) ? "active" : ""}" data-action="${action}" data-val="${v}" ${extraAttrs}>${l}</button>`
    )
    .join("")}</div>`;
}

function optChip(label, on, action, key) {
  return `<button class="opt-chip ${on ? "on" : ""}" data-action="${action}" data-key="${key}" data-val="${on ? "false" : "true"}" aria-pressed="${on}">${on ? "✓ " : ""}${label}</button>`;
}

function chartToolsHtml(id, { allowSize = true, size = "compact", extra = "", inModal = false } = {}) {
  const open = Boolean(state.chartSettingsOpen[id]);
  return `
    <div class="chart-tools">
      ${extra}
      ${
        allowSize
          ? `<div class="seg" title="Размер графика">
              <button class="seg-btn ${size === "compact" ? "active" : ""}" data-action="chart-size" data-chart="${id}" data-val="compact">Компакт</button>
              <button class="seg-btn ${size === "large" ? "active" : ""}" data-action="chart-size" data-chart="${id}" data-val="large">Большой</button>
            </div>`
          : ""
      }
      <button class="icon-btn ${open ? "active" : ""}" data-action="chart-settings" data-chart="${id}" title="Настроить график" aria-pressed="${open}">⚙</button>
      ${
        inModal
          ? `<button class="icon-btn" data-action="chart-close" title="Закрыть (Esc)">✕</button>`
          : `<button class="icon-btn" data-action="chart-fullscreen" data-chart="${id}" title="Развернуть на весь экран">⤢</button>`
      }
    </div>`;
}

function quotaSettingsHtml(p) {
  return `
    <div class="chart-settings">
      <div class="opt-group"><span class="opt-label">Показывать</span>${segHtml(
        [
          ["remaining", "Остаток"],
          ["used", "Израсходовано"],
        ],
        p.valueMode,
        "qpref",
        'data-key="valueMode"'
      )}</div>
      <div class="opt-group"><span class="opt-label">Шкала</span>${segHtml(
        [
          ["full", "0–100%"],
          ["auto", "Авто-зум"],
        ],
        p.yScale,
        "qpref",
        'data-key="yScale"'
      )}</div>
      <div class="opt-group"><span class="opt-label">Линия</span>${segHtml(
        [
          ["step", "Ступени"],
          ["linear", "Плавная"],
        ],
        p.lineStyle,
        "qpref",
        'data-key="lineStyle"'
      )}</div>
      <div class="opt-group opt-chips">
        ${optChip("Прогноз", p.showForecast, "qpref", "showForecast")}
        ${optChip("Зоны риска", p.showZones, "qpref", "showZones")}
        ${optChip("Сбросы", p.showResets, "qpref", "showResets")}
        ${optChip("Точки замеров", p.showPoints, "qpref", "showPoints")}
      </div>
    </div>`;
}

function dailySettingsHtml(p, s) {
  return `
    <div class="chart-settings">
      <div class="opt-group"><span class="opt-label">Период</span>${segHtml(DAY_RANGES, s.rangeDays, "set-range")}</div>
      <div class="opt-group"><span class="opt-label">Метрика</span>${segHtml(
        [
          ["usd", "USD"],
          ["tokens", "Токены"],
        ],
        s.metric,
        "set-metric"
      )}</div>
      <div class="opt-group"><span class="opt-label">Столбцы</span>${segHtml(
        [
          ["pool", "По пулам"],
          ["total", "Сумма"],
        ],
        p.stack,
        "dpref",
        'data-key="stack"'
      )}</div>
      <div class="opt-group opt-chips">
        ${optChip("Среднее", p.showAvg, "dpref", "showAvg")}
        ${optChip("Подписи значений", p.showLabels, "dpref", "showLabels")}
        ${optChip("Накопительно", p.showCumulative, "dpref", "showCumulative")}
      </div>
    </div>`;
}

function chartHostHtml(id, mode, { fill = false } = {}) {
  const hgt = id === "quota" ? (mode === "compact" ? 230 : 440) : mode === "compact" ? 220 : 400;
  return `<div class="chart-host" data-chart="${id}" data-mode="${mode}" data-h="${hgt}"${fill ? ' data-fill="1"' : ` style="height:${hgt}px"`}></div>`;
}

function quotaSubText(snap) {
  const q = snap.quota || {};
  const shown = q.series?.length || 0;
  const raw = q.rawPointCount ?? shown;
  return `Снимки agy /usage · ${raw} замеров${raw > shown ? ` (на графике ${shown})` : ""} · наведи курсор для деталей`;
}

function quotaChartCard(snap, { forceLarge = false } = {}) {
  const p = prefsFor("quota");
  const mode = forceLarge || p.size === "large" ? "large" : "compact";
  const rangeSeg = segHtml(QUOTA_RANGES, snap.quota?.chartRange || "7d", "set-qrange");
  return `
    <div class="card chart-card ${mode === "large" ? "is-large" : ""}" data-card="quota">
      <div class="card-head">
        <div class="card-head-text">
          <div class="card-title">История серверных квот</div>
          <div class="card-sub">${esc(quotaSubText(snap))}</div>
        </div>
        ${chartToolsHtml("quota", { allowSize: !forceLarge, size: mode, extra: rangeSeg })}
      </div>
      ${state.chartSettingsOpen.quota ? quotaSettingsHtml(p) : ""}
      ${chartHostHtml("quota", mode)}
      ${charts.quotaLegendHtml(snap, p, mode)}
    </div>`;
}

function dailyChartCard(snap) {
  const p = prefsFor("daily");
  const s = snap.settings || {};
  const mode = p.size === "large" ? "large" : "compact";
  return `
    <div class="card chart-card ${mode === "large" ? "is-large" : ""}" data-card="daily">
      <div class="card-head">
        <div class="card-head-text">
          <div class="card-title">Расход по дням</div>
          <div class="card-sub">API-эквивалент по локальным транскриптам · выходные подсвечены</div>
        </div>
        ${chartToolsHtml("daily", { size: mode })}
      </div>
      ${state.chartSettingsOpen.daily ? dailySettingsHtml(p, s) : ""}
      ${chartHostHtml("daily", mode)}
      ${charts.dailyLegendHtml(snap, p)}
    </div>`;
}

/** Overview pair: two compact cards side by side; a "large" card takes the whole row (quota first). */
function renderChartPair(snap) {
  const qLarge = prefsFor("quota").size === "large";
  const dLarge = prefsFor("daily").size === "large";
  if (!qLarge && !dLarge) {
    return `<section class="grid-2">${dailyChartCard(snap)}${quotaChartCard(snap)}</section>`;
  }
  const quota = quotaChartCard(snap);
  const daily = dailyChartCard(snap);
  return qLarge ? `${quota}${daily}` : `${daily}${quota}`;
}

function renderChartModal(snap) {
  const id = state.fullscreenChart;
  if (!id) return "";
  const s = snap.settings || {};
  const isQuota = id === "quota";
  const p = prefsFor(id);
  const extra = isQuota
    ? segHtml(QUOTA_RANGES, snap.quota?.chartRange || "7d", "set-qrange")
    : segHtml(DAY_RANGES, s.rangeDays, "set-range");
  return `
    <div class="chart-modal" role="dialog" aria-modal="true" aria-label="${isQuota ? "История серверных квот" : "Расход по дням"}">
      <div class="chart-modal-inner">
        <div class="card-head">
          <div class="card-head-text">
            <div class="card-title">${isQuota ? "История серверных квот" : "Расход по дням"}</div>
            <div class="card-sub">${esc(isQuota ? quotaSubText(snap) : "API-эквивалент по локальным транскриптам · наведи на столбец для деталей")}</div>
          </div>
          ${chartToolsHtml(id, { allowSize: false, extra, inModal: true })}
        </div>
        ${state.chartSettingsOpen[id] ? (isQuota ? quotaSettingsHtml(p) : dailySettingsHtml(p, s)) : ""}
        ${chartHostHtml(id, "full", { fill: true })}
        ${isQuota ? charts.quotaLegendHtml(snap, p, "full") : charts.dailyLegendHtml(snap, p)}
      </div>
    </div>`;
}

let chartResizeObserver = null;

function mountCharts(root) {
  if (!state.snapshot) return;
  if (!chartResizeObserver && typeof ResizeObserver !== "undefined") {
    chartResizeObserver = new ResizeObserver((entries) => {
      for (const e of entries) {
        const host = e.target;
        if (!host.isConnected || !state.snapshot) continue;
        const w = Math.floor(host.clientWidth);
        const hh = host.dataset.fill === "1" ? Math.max(240, Math.floor(host.clientHeight)) : Number(host.dataset.h) || 220;
        if (`${w}x${hh}` !== host.dataset.size) charts.drawHost(host, state.snapshot, prefsFor);
      }
    });
  }
  chartResizeObserver?.disconnect();
  root.querySelectorAll(".chart-host[data-chart]").forEach((host) => {
    charts.drawHost(host, state.snapshot, prefsFor);
    chartResizeObserver?.observe(host);
  });
}

// Kept for the simple view (compact quota chart inside the "Часы | Квота" card)
function renderQuotaHistoryChart(snap, tall = false) {
  const mode = tall ? "large" : "compact";
  return `${chartHostHtml("quota", mode)}${charts.quotaLegendHtml(snap, prefsFor("quota"), mode)}`;
}

function renderDailyChart(snap) {
  const mode = prefsFor("daily").size === "large" ? "large" : "compact";
  return `${chartHostHtml("daily", mode)}${charts.dailyLegendHtml(snap, prefsFor("daily"))}`;
}

function renderRolling5hChart(snap) {
  const series = snap.rolling5hSeries || [];
  const metric = snap.settings.metric || "usd";
  if (series.length === 0) return `<div class="card-sub">Нет данных за последние 48 часов.</div>`;

  const W = 680;
  const H = 220;
  const padL = 48;
  const padR = 14;
  const padT = 16;
  const padB = 28;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const rVals = series.map((p) => (metric === "tokens" ? p.rolling5hTokens : p.rolling5hUsd));
  const hVals = series.map((p) => (metric === "tokens" ? p.hourTokens : p.hourUsd));
  const maxVal = Math.max(...rVals, ...hVals, metric === "tokens" ? 1000 : 0.05) * 1.15;

  const stepW = plotW / series.length;
  const yOf = (v) => padT + plotH - (v / maxVal) * plotH;

  let gridSvg = "";
  for (let i = 0; i <= 3; i++) {
    const v = (maxVal * i) / 3;
    const y = yOf(v);
    const lbl = metric === "tokens" ? fmtTokens(v) : fmtUsdCompact(v);
    gridSvg += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="var(--c-grid)" stroke-width="1"/>`;
    gridSvg += `<text x="${padL - 6}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" fill="var(--fg-3)" font-size="10">${esc(lbl)}</text>`;
  }

  let barsSvg = "";
  let linePts = [];
  let areaPts = [];
  let hitsSvg = "";
  let labelsSvg = "";

  series.forEach((p, idx) => {
    const cx = padL + idx * stepW + stepW / 2;
    const hv = metric === "tokens" ? p.hourTokens : p.hourUsd;
    const rv = metric === "tokens" ? p.rolling5hTokens : p.rolling5hUsd;

    const bh = (hv / maxVal) * plotH;
    if (bh > 0.5) {
      barsSvg += `<rect x="${(cx - stepW * 0.34).toFixed(1)}" y="${(padT + plotH - bh).toFixed(1)}" width="${(stepW * 0.68).toFixed(1)}" height="${bh.toFixed(1)}" rx="2" fill="var(--c-gemini-soft)"/>`;
    }

    const ry = yOf(rv);
    linePts.push(`${cx.toFixed(1)},${ry.toFixed(1)}`);
    areaPts.push(`${cx.toFixed(1)},${ry.toFixed(1)}`);

    if (idx % 6 === 0 || idx === series.length - 1) {
      labelsSvg += `<text x="${cx.toFixed(1)}" y="${H - 8}" text-anchor="middle" fill="var(--fg-3)" font-size="10">${esc(idx === series.length - 1 ? "сейчас" : p.label)}</text>`;
    }

    const tt = encodeURIComponent(
      JSON.stringify({
        title: `${p.dateShort} · ${p.label}`,
        rows: [
          ["За этот час", fmtMetric(p.hourUsd, p.hourTokens, metric)],
          ["За скольз. 5ч", fmtMetric(p.rolling5hUsd, p.rolling5hTokens, metric)],
          ["5ч Gemini / 3P", `${fmtUsd(p.rolling5hGeminiUsd)} / ${fmtUsd(p.rolling5h3pUsd)}`],
          ["Шагов за час", String(p.steps)],
        ],
      })
    );
    hitsSvg += `<rect class="hit-target" data-tt="${tt}" x="${(padL + idx * stepW).toFixed(1)}" y="${padT}" width="${stepW.toFixed(1)}" height="${plotH}" fill="transparent"/>`;
  });

  const firstX = (padL + stepW / 2).toFixed(1);
  const lastX = (padL + (series.length - 1) * stepW + stepW / 2).toFixed(1);
  const baseY = (padT + plotH).toFixed(1);
  const areaD = `M${firstX},${baseY} L${areaPts.join(" L")} L${lastX},${baseY} Z`;

  return `
    <div class="chart-wrap">
      <svg class="chart-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">
        ${gridSvg}
        <path d="${areaD}" fill="var(--c-3p-soft)" opacity="0.35"/>
        ${barsSvg}
        <polyline points="${linePts.join(" ")}" fill="none" stroke="var(--c-3p)" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round"/>
        ${labelsSvg}
        ${hitsSvg}
      </svg>
      <div class="chart-legend">
        <span class="legend-item"><span class="legend-line" style="background:var(--c-3p)"></span>Скользящее 5-часовое окно</span>
        <span class="legend-item"><span class="legend-swatch" style="background:var(--c-gemini-soft);border:1px solid var(--c-gemini)"></span>Расход за 1 час</span>
      </div>
    </div>
  `;
}

function renderWeeklyChart(snap) {
  const series = snap.weeklySeries || [];
  const metric = snap.settings.metric || "usd";
  if (series.length === 0) return `<div class="card-sub">Нет недельных данных.</div>`;

  const W = 560;
  const H = 200;
  const padL = 46;
  const padR = 12;
  const padT = 18;
  const padB = 30;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const vals = series.map((w) => (metric === "tokens" ? w.totalTokens : w.usd));
  const maxVal = Math.max(...vals, metric === "tokens" ? 1000 : 0.05) * 1.18;
  const yOf = (v) => padT + plotH - (v / maxVal) * plotH;

  let gridSvg = "";
  for (let i = 0; i <= 3; i++) {
    const v = (maxVal * i) / 3;
    const y = yOf(v);
    gridSvg += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="var(--c-grid)" stroke-width="1"/>`;
    gridSvg += `<text x="${padL - 6}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" fill="var(--fg-3)" font-size="10">${esc(metric === "tokens" ? fmtTokens(v) : fmtUsdCompact(v))}</text>`;
  }

  const stepW = plotW / series.length;
  const barW = Math.min(38, stepW * 0.62);
  let barsSvg = "";

  series.forEach((w, idx) => {
    const cx = padL + idx * stepW + stepW / 2;
    const x = cx - barW / 2;
    const gemV = metric === "tokens" ? w.geminiTokens : w.geminiUsd;
    const tpV = metric === "tokens" ? w.thirdPartyTokens : w.thirdPartyUsd;
    const totV = metric === "tokens" ? w.totalTokens : w.usd;

    const hGem = (gemV / maxVal) * plotH;
    const hTp = (tpV / maxVal) * plotH;
    const topY = yOf(totV);

    let curY = padT + plotH;
    if (hGem > 0.5) {
      curY -= hGem;
      barsSvg += `<rect x="${x.toFixed(1)}" y="${curY.toFixed(1)}" width="${barW.toFixed(1)}" height="${hGem.toFixed(1)}" rx="3" fill="var(--c-gemini)" opacity="${w.isCurrent ? 1 : 0.82}"/>`;
    }
    if (hTp > 0.5) {
      curY -= hTp;
      barsSvg += `<rect x="${x.toFixed(1)}" y="${curY.toFixed(1)}" width="${barW.toFixed(1)}" height="${hTp.toFixed(1)}" rx="3" fill="var(--c-3p)" opacity="${w.isCurrent ? 1 : 0.85}"/>`;
    }

    if (totV > 0) {
      const valText = metric === "tokens" ? fmtTokens(totV) : fmtUsdCompact(totV);
      barsSvg += `<text x="${cx.toFixed(1)}" y="${(topY - 4).toFixed(1)}" text-anchor="middle" fill="var(--fg-2)" font-size="10" font-weight="600">${esc(valText)}</text>`;
    }

    barsSvg += `<text x="${cx.toFixed(1)}" y="${H - 10}" text-anchor="middle" fill="${w.isCurrent ? "var(--fg-info)" : "var(--fg-3)"}" font-size="10" font-weight="${w.isCurrent ? 650 : 400}">${esc(w.isCurrent ? "тек. нед" : w.shortLabel)}</text>`;

    const deltaStr =
      w.deltaPct != null ? `${w.deltaPct > 0 ? "+" : ""}${w.deltaPct}% к прошл.` : "—";
    const tt = encodeURIComponent(
      JSON.stringify({
        title: `Неделя ${w.label}${w.isCurrent ? " (текущая)" : ""}`,
        rows: [
          ["API USD", fmtUsd(w.usd)],
          ["Токены", fmtTokens(w.totalTokens)],
          ["Gemini / 3P", `${fmtUsd(w.geminiUsd)} / ${fmtUsd(w.thirdPartyUsd)}`],
          ["Активных дней", `${w.activeDays} / 7`],
          ["Динамика", deltaStr],
        ],
      })
    );
    barsSvg += `<rect class="hit-target" data-tt="${tt}" x="${(padL + idx * stepW).toFixed(1)}" y="${padT}" width="${stepW.toFixed(1)}" height="${plotH}" fill="transparent"/>`;
  });

  return `
    <div class="chart-wrap">
      <svg class="chart-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">
        ${gridSvg}
        ${barsSvg}
      </svg>
    </div>
  `;
}

function renderHourlyBarChart(snap) {
  const profile = snap.hourlyProfile || [];
  const metric = snap.settings.metric || "usd";
  const avgMode = state.hourProfileMode === "avg" && metric === "usd";

  const W = 540;
  const H = 185;
  const padL = 42;
  const padR = 8;
  const padT = 12;
  const padB = 26;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const vals = profile.map((h) => (avgMode ? h.avgUsd : metric === "tokens" ? h.tokens : h.usd));
  const maxVal = Math.max(...vals, metric === "tokens" ? 1000 : 0.02) * 1.15;
  const peakIdx = vals.indexOf(Math.max(...vals));
  const stepW = plotW / 24;
  const barW = Math.max(6, stepW * 0.72);
  const yOf = (v) => padT + plotH - (v / maxVal) * plotH;

  let gridSvg = "";
  for (let i = 0; i <= 2; i++) {
    const v = (maxVal * i) / 2;
    const y = yOf(v);
    gridSvg += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="var(--c-grid)" stroke-width="1"/>`;
    gridSvg += `<text x="${padL - 6}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" fill="var(--fg-3)" font-size="10">${esc(metric === "tokens" ? fmtTokens(v) : fmtUsdCompact(v))}</text>`;
  }

  let barsSvg = "";
  profile.forEach((h, idx) => {
    const v = vals[idx];
    const cx = padL + idx * stepW + stepW / 2;
    const bh = (v / maxVal) * plotH;
    const isPeak = idx === peakIdx && v > 0;
    const fill = isPeak ? "var(--c-warn)" : "var(--c-gemini)";
    if (bh > 0.5) {
      barsSvg += `<rect x="${(cx - barW / 2).toFixed(1)}" y="${(padT + plotH - bh).toFixed(1)}" width="${barW.toFixed(1)}" height="${bh.toFixed(1)}" rx="2.5" fill="${fill}" opacity="${isPeak ? 1 : 0.82}"/>`;
    }
    if (idx % 3 === 0) {
      barsSvg += `<text x="${cx.toFixed(1)}" y="${H - 8}" text-anchor="middle" fill="var(--fg-3)" font-size="10">${pad2(idx)}</text>`;
    }

    const tt = encodeURIComponent(
      JSON.stringify({
        title: `Час ${pad2(idx)}:00–${pad2((idx + 1) % 24)}:00`,
        rows: [
          ["Всего USD", fmtUsd(h.usd)],
          ["Среднее / акт. день", fmtUsd(h.avgUsd)],
          ["Токены", fmtTokens(h.tokens)],
          ["Шагов / Дней", `${h.steps} · ${h.activeDays}д`],
        ],
      })
    );
    barsSvg += `<rect class="hit-target" data-tt="${tt}" x="${(padL + idx * stepW).toFixed(1)}" y="${padT}" width="${stepW.toFixed(1)}" height="${plotH}" fill="transparent"/>`;
  });

  return `
    <div class="chart-wrap">
      <svg class="chart-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">
        ${gridSvg}
        ${barsSvg}
      </svg>
    </div>
  `;
}

function renderWeekdayBarChart(snap) {
  const profile = snap.weekdayProfile || [];
  const metric = snap.settings.metric || "usd";

  const W = 400;
  const H = 185;
  const padL = 42;
  const padR = 10;
  const padT = 16;
  const padB = 26;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const vals = profile.map((w) => (metric === "tokens" ? w.tokens : w.usd));
  const maxVal = Math.max(...vals, metric === "tokens" ? 1000 : 0.02) * 1.18;
  const stepW = plotW / 7;
  const barW = Math.min(34, stepW * 0.62);
  const yOf = (v) => padT + plotH - (v / maxVal) * plotH;

  let gridSvg = "";
  for (let i = 0; i <= 2; i++) {
    const v = (maxVal * i) / 2;
    const y = yOf(v);
    gridSvg += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="var(--c-grid)" stroke-width="1"/>`;
    gridSvg += `<text x="${padL - 6}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" fill="var(--fg-3)" font-size="10">${esc(metric === "tokens" ? fmtTokens(v) : fmtUsdCompact(v))}</text>`;
  }

  let barsSvg = "";
  profile.forEach((w, idx) => {
    const v = vals[idx];
    const cx = padL + idx * stepW + stepW / 2;
    const bh = (v / maxVal) * plotH;
    const fill = w.isWeekend ? "var(--c-3p)" : "var(--c-ok)";
    if (bh > 0.5) {
      barsSvg += `<rect x="${(cx - barW / 2).toFixed(1)}" y="${(padT + plotH - bh).toFixed(1)}" width="${barW.toFixed(1)}" height="${bh.toFixed(1)}" rx="3" fill="${fill}" opacity="0.85"/>`;
      barsSvg += `<text x="${cx.toFixed(1)}" y="${(padT + plotH - bh - 4).toFixed(1)}" text-anchor="middle" fill="var(--fg-2)" font-size="10">${esc(metric === "tokens" ? fmtTokens(v) : fmtUsdCompact(v))}</text>`;
    }
    barsSvg += `<text x="${cx.toFixed(1)}" y="${H - 8}" text-anchor="middle" fill="${w.isWeekend ? "var(--fg-warn)" : "var(--fg-2)"}" font-size="10.5" font-weight="600">${esc(w.label)}</text>`;

    const tt = encodeURIComponent(
      JSON.stringify({
        title: `${w.label}${w.isWeekend ? " (выходной)" : ""}`,
        rows: [
          ["Всего USD", fmtUsd(w.usd)],
          ["Среднее за день", fmtUsd(w.avgUsd)],
          ["Токены", fmtTokens(w.tokens)],
          ["Шагов / Дней", `${w.steps} · ${w.activeDays}`],
        ],
      })
    );
    barsSvg += `<rect class="hit-target" data-tt="${tt}" x="${(padL + idx * stepW).toFixed(1)}" y="${padT}" width="${stepW.toFixed(1)}" height="${plotH}" fill="transparent"/>`;
  });

  return `
    <div class="chart-wrap">
      <svg class="chart-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">
        ${gridSvg}
        ${barsSvg}
      </svg>
    </div>
  `;
}

function renderHeatmap(snap) {
  const matrix = snap.heatmapMatrix || [];
  const metric = snap.settings.metric || "usd";
  let maxVal = 0;
  let peakKey = null;

  for (const row of matrix) {
    for (const c of row.hours) {
      const v = metric === "tokens" ? c.tokens : c.usd;
      if (v > maxVal) {
        maxVal = v;
        peakKey = `${row.weekday}-${c.hr}`;
      }
    }
  }

  let html = `<div class="heatmap-wrap"><div class="heatmap-grid">`;
  html += `<div></div>`;
  for (let h = 0; h < 24; h++) {
    html += `<div class="hm-hlabel">${h % 2 === 0 ? pad2(h) : ""}</div>`;
  }

  for (const row of matrix) {
    html += `<div class="hm-dlabel ${row.isWeekend ? "wknd" : ""}">${esc(row.label)}</div>`;
    for (const c of row.hours) {
      const v = metric === "tokens" ? c.tokens : c.usd;
      const ratio = maxVal > 0 ? v / maxVal : 0;
      const alpha = ratio > 0 ? Math.min(0.95, 0.14 + Math.pow(ratio, 0.65) * 0.82) : 0;
      const bg = ratio > 0 ? `rgba(56, 189, 248, ${alpha.toFixed(2)})` : "var(--c-heat-0)";
      const isPeak = maxVal > 0 && peakKey === `${row.weekday}-${c.hr}`;
      const tt = encodeURIComponent(
        JSON.stringify({
          title: `${row.label} · ${pad2(c.hr)}:00–${pad2((c.hr + 1) % 24)}:00`,
          rows: [
            ["API USD", fmtUsd(c.usd)],
            ["Токены", fmtTokens(c.tokens)],
            ["Шагов / Дней", `${c.steps} · ${c.activeDays}`],
          ],
        })
      );
      html += `<div class="hm-cell hit-target ${isPeak ? "is-peak" : ""}" style="background:${bg}" data-tt="${tt}"></div>`;
    }
  }
  html += `</div></div>`;
  return html;
}

// ---------- Section Renderers ----------

function renderTopBar(snap) {
  const pm = snap.pollMeta || {};
  const s = snap.settings || {};
  const isSimple = state.viewMode === "simple";

  let pillClass = "status-pill";
  let dotClass = "dot";
  let pillText = "";

  if (state.refreshingQuota || pm.inFlight) {
    pillClass += " is-ok";
    dotClass += " dot-info";
    pillText = "Запрос agy…";
  } else if (pm.status === "offline" || pm.status === "rate_limited") {
    pillClass += " is-warn";
    dotClass += " dot-warn";
    pillText = pm.lastSuccessAt
      ? `Офлайн · ${fmtShortTime(pm.lastSuccessAt)}`
      : pm.errorText || "Нет сети";
  } else if (pm.status === "error" || pm.status === "missing_cli" || pm.status === "auth") {
    pillClass += " is-error";
    dotClass += " dot-danger";
    pillText = pm.errorText || "Ошибка CLI";
  } else if (pm.status === "ok" && pm.lastSuccessAt) {
    pillClass += " is-ok";
    dotClass += " dot-ok";
    const modeTag =
      s.pollMode === "smart"
        ? pm.skipReason === "no_activity"
          ? `Умный · пауза`
          : `Умный · ${s.pollIntervalMin}м`
        : s.pollMode === "fixed"
          ? `${s.pollIntervalMin}м`
          : "Вручную";
    pillText = `${modeTag} · ${fmtShortTime(pm.lastSuccessAt)}`;
  } else {
    pillText = s.pollMode === "manual" ? "Вручную" : "Первый замер…";
  }

  const rangeBtns = [
    { v: 7, l: "7д" },
    { v: 14, l: "14д" },
    { v: 30, l: "30д" },
    { v: 0, l: "Всё" },
  ];

  const detailedControls = isSimple
    ? ""
    : `
        <div class="seg" role="group" aria-label="Период">
          ${rangeBtns
            .map(
              (b) =>
                `<button class="seg-btn ${s.rangeDays === b.v ? "active" : ""}" data-action="set-range" data-val="${b.v}">${b.l}</button>`
            )
            .join("")}
        </div>
        <div class="seg" role="group" aria-label="Метрика">
          <button class="seg-btn ${s.metric === "usd" ? "active" : ""}" data-action="set-metric" data-val="usd">USD</button>
          <button class="seg-btn ${s.metric === "tokens" ? "active" : ""}" data-action="set-metric" data-val="tokens">Токены</button>
        </div>
        <div class="seg" role="group" aria-label="Пул">
          <button class="seg-btn ${s.poolFilter === "all" ? "active" : ""}" data-action="set-pool" data-val="all">Все</button>
          <button class="seg-btn ${s.poolFilter === "gemini" ? "active" : ""}" data-action="set-pool" data-val="gemini">Gemini</button>
          <button class="seg-btn ${s.poolFilter === "3p" ? "active" : ""}" data-action="set-pool" data-val="3p">3P</button>
        </div>
      `;

  const upd = state.updateInfo || snap.updateInfo;
  const updatePillHtml = upd?.updateAvailable
    ? `<button class="update-pill" data-action="goto-updates" title="Доступна новая версия v${esc(upd.latestVersion)} на GitHub (установлена v${esc(upd.currentVersion)})">↑ v${esc(upd.latestVersion)}</button>`
    : "";

  return `
    <header class="topbar">
      <div class="brand-row">
        <div class="brand-title">Лимиты и расходы</div>
        <div class="${pillClass}" title="Режим опроса: ${esc(s.pollMode)} · Точек истории: ${pm.historyPointsCount || 0} · Пропущено в простое: ${pm.skippedIdleCount || 0}">
          <span class="${dotClass}"></span>
          <span>${esc(pillText)}</span>
        </div>
        ${updatePillHtml}
        ${state.fromCache ? `<span class="cache-pill" title="Показан сохранённый снимок — свежие данные подгружаются">кэш · обновляю…</span>` : ""}
      </div>
      <div class="controls-row">
        <div class="seg" role="group" aria-label="Режим интерфейса">
          <button class="seg-btn ${isSimple ? "active" : ""}" data-action="set-viewmode" data-val="simple">Простой</button>
          <button class="seg-btn ${!isSimple ? "active" : ""}" data-action="set-viewmode" data-val="detailed">Подробный</button>
        </div>
        ${detailedControls}
        <button class="btn btn-primary" data-action="refresh-quota" ${state.refreshingQuota ? "disabled" : ""} title="Запросить свежие лимиты из agy CLI">
          ${state.refreshingQuota ? `<span class="spinner spinner-sm"></span>` : "↻"}${isSimple ? "" : " Квоты"}
        </button>
      </div>
    </header>
  `;
}

function renderTabsBar() {
  const tabs = [
    { id: "overview", label: "Обзор" },
    { id: "charts", label: "Динамика и 5ч" },
    { id: "heatmap", label: "Часы и дни" },
    { id: "breakdown", label: "Модели и проекты" },
    { id: "leaderboard", label: "Рейтинг" },
    { id: "settings", label: "Настройки и тарифы" },
  ];
  return `
    <nav class="tabs-bar" role="tablist">
      ${tabs
        .map(
          (t) =>
            `<button class="tab-btn ${state.activeTab === t.id ? "active" : ""}" role="tab" data-action="set-tab" data-tab="${t.id}">${t.label}</button>`
        )
        .join("")}
    </nav>
  `;
}

function renderQuotaCards(snap, { compact = false } = {}) {
  const q = snap.quota;
  if (!q?.hasData || !Array.isArray(q.groups) || q.groups.length === 0) {
    const err = snap.pollMeta?.errorText;
    return `
      <div class="empty-banner">
        <div>
          <div style="font-weight:600;color:var(--fg-1)">Живые лимиты CLI ещё не загружены</div>
          <div class="card-sub">${err ? `Последняя ошибка: ${esc(err)}` : "Первый фоновый замер через agy -p /usage --output-format json запускается автоматически."}</div>
        </div>
        <button class="btn btn-primary" data-action="refresh-quota" ${state.refreshingQuota ? "disabled" : ""}>
          Запросить сейчас
        </button>
      </div>
    `;
  }

  const nowMs = Date.now();
  return `
    <section class="quota-groups-grid">
      ${q.groups
        .map((g) => {
          const sortedBuckets = [...(g.buckets || [])].sort((a, b) => {
            if (a.window === "5h" && b.window !== "5h") return -1;
            if (b.window === "5h" && a.window !== "5h") return 1;
            return 0;
          });
          const themeClass = g.id === "gemini" ? "theme-gemini" : "theme-claude";
          const groupTitle =
            g.id === "gemini" ? "Gemini" : g.id === "3p" ? "Claude & GPT" : g.name;
          const modelsClean = (g.description || "").replace(/^Models within this group:\s*/i, "");

          return `
            <div class="quota-group-card ${themeClass}">
              <div class="quota-group-head">
                <div class="quota-group-name">
                  <span class="group-dot"></span>
                  <span>${esc(groupTitle)}</span>
                </div>
                ${!compact && modelsClean ? `<div class="quota-group-models" title="${esc(modelsClean)}">${esc(modelsClean)}</div>` : ""}
              </div>
              <div class="quota-buckets">
                ${sortedBuckets
                  .map((b) => {
                    const isCritical = b.remainingPct <= 20;
                    const winLabel =
                      b.window === "5h" ? "5 часов" : b.window === "weekly" ? "Неделя" : b.name;
                    const resetMs = b.resetTime ? Date.parse(b.resetTime) : null;
                    const liveResetSec = resetMs
                      ? Math.max(0, Math.round((resetMs - nowMs) / 1000))
                      : null;

                    let countdownText = "Окно не начато";
                    let datePillText = "100% свободно";
                    let isIdle = true;

                    if (b.resetTime && liveResetSec != null) {
                      isIdle = false;
                      if (liveResetSec <= 0) {
                        countdownText = "Сброс уже прошёл";
                        datePillText = "Нажми ↻";
                      } else {
                        countdownText = `Сброс через ${fmtDurationSec(liveResetSec)}`;
                        datePillText = fmtResetClock(b.resetTime);
                      }
                    }

                    const metaBits = [];
                    if (b.burn?.pctPerHour) {
                      const cls = b.burn.hitsLimitBeforeReset ? "bucket-warn-line" : "";
                      const runway =
                        b.burn.hoursToEmpty != null ? ` · хватит ~${b.burn.hoursToEmpty}ч` : "";
                      metaBits.push(`<span class="${cls}">Темп −${b.burn.pctPerHour}%/ч${runway}</span>`);
                    }
                    if (
                      b.calibration &&
                      b.calibration.confidence !== "none" &&
                      b.calibration.usdPer100Pct != null
                    ) {
                      metaBits.push(
                        `<span class="bucket-cal-line" title="Автокалибровка по ${b.calibration.sampleCount} замерам (списано ${b.calibration.observedDropPct}%)">≈ ${fmtUsd(b.calibration.estimatedRemainingUsd)} ост. из ~${fmtUsd(b.calibration.usdPer100Pct)} API</span>`
                      );
                    }

                    return `
                      <div class="bucket-box">
                        <div class="bucket-top">
                          <span class="bucket-label-wrap">
                            <span class="bucket-label">${esc(winLabel)}</span>
                            ${isCritical ? `<span class="badge badge-danger">Мало</span>` : ""}
                          </span>
                          <span class="bucket-pct-wrap">
                            <span class="bucket-pct num ${isCritical ? "is-critical" : ""}">${b.remainingPct.toFixed(1)}%</span>
                          </span>
                        </div>
                        <div class="bar-track">
                          <div class="bar-fill" style="width:${Math.max(0, Math.min(100, b.remainingPct))}%"></div>
                        </div>
                        <div class="bucket-reset-row">
                          <span class="bucket-countdown num ${isIdle ? "is-idle" : ""}">${esc(countdownText)}</span>
                          <span class="reset-datetime-pill ${isIdle ? "is-idle" : ""}">${esc(datePillText)}</span>
                        </div>
                        ${metaBits.length > 0 ? `<div class="bucket-meta-row">${metaBits.join("")}</div>` : ""}
                      </div>
                    `;
                  })
                  .join("")}
              </div>
            </div>
          `;
        })
        .join("")}
    </section>
  `;
}

function renderKpis(snap) {
  const k = snap.kpis;
  const h = snap.highlights || {};
  const metric = snap.settings.metric || "usd";
  const rangeLabel = snap.settings.rangeDays > 0 ? `${snap.settings.rangeDays}д` : "всё время";

  let vsBadge = "";
  if (k.today.vsDailyAvgPct != null) {
    const p = k.today.vsDailyAvgPct;
    const cls = p > 25 ? "badge-warn" : p < -20 ? "badge-ok" : "badge-muted";
    vsBadge = `<span class="badge ${cls}">${p > 0 ? "+" : ""}${p}%</span>`;
  }

  return `
    <section class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-label"><span>За 5 часов</span><span class="badge badge-info">${k.last5h.steps} ш.</span></div>
        <div class="kpi-value num">${esc(fmtMetric(k.last5h.usd, k.last5h.totalTokens, metric))}</div>
        <div class="kpi-meta">${metric === "usd" ? fmtTokens(k.last5h.totalTokens) + " ток." : fmtUsd(k.last5h.usd)} · кэш ${k.last5h.cacheHitPct}%</div>
      </div>

      <div class="kpi-card">
        <div class="kpi-label"><span>Сегодня</span>${vsBadge}</div>
        <div class="kpi-value num">${esc(fmtMetric(k.today.usd, k.today.totalTokens, metric))}</div>
        <div class="kpi-meta">${metric === "usd" ? fmtTokens(k.today.totalTokens) + " ток." : fmtUsd(k.today.usd)} · ${k.today.steps} шагов</div>
      </div>

      <div class="kpi-card">
        <div class="kpi-label"><span>За 7 дней</span><span class="badge badge-muted">${k.last7d.activeDays} акт.д</span></div>
        <div class="kpi-value num">${esc(fmtMetric(k.last7d.usd, k.last7d.totalTokens, metric))}</div>
        <div class="kpi-meta">ср. ${fmtUsd(k.last7d.avgActiveDayUsd)}/д · кэш −${fmtUsd(k.last7d.cacheSavingsUsd)}</div>
      </div>

      <div class="kpi-card">
        <div class="kpi-label"><span>За ${esc(rangeLabel)}</span><span class="badge badge-ok">кэш ${k.period.cacheHitPct}%</span></div>
        <div class="kpi-value num">${esc(fmtMetric(k.period.usd, k.period.totalTokens, metric))}</div>
        <div class="kpi-meta">без кэша ${fmtUsd(k.period.withoutCacheUsd)} · субагенты ${k.period.subagentSharePct}%</div>
      </div>

      <div class="kpi-card">
        <div class="kpi-label"><span>Пики (${esc(rangeLabel)})</span></div>
        <div class="kpi-value num" style="font-size:15px;line-height:1.25">${h.peakDay ? esc(h.peakDay.label) : "—"}</div>
        <div class="kpi-meta">${h.peakDay ? fmtUsd(h.peakDay.usd) : "нет данных"} · пик час ${h.peakHour ? esc(h.peakHour.label) : "—"}</div>
      </div>
    </section>
  `;
}

function renderOverviewTab(snap) {
  return `
    ${renderQuotaCards(snap)}
    ${renderKpis(snap)}
    ${renderChartPair(snap)}
  `;
}

function renderChartsTab(snap) {
  const h = snap.highlights || {};
  const cal = snap.quota?.calibration || {};
  const calRows = [
    { id: "gemini-5h", name: "Gemini 5ч" },
    { id: "gemini-weekly", name: "Gemini Неделя" },
    { id: "3p-5h", name: "Claude/GPT 5ч" },
    { id: "3p-weekly", name: "Claude/GPT Неделя" },
  ];

  return `
    <div class="card">
      <div class="card-head">
        <div>
          <div class="card-title">Скользящее 5-часовое окно (последние 48 часов)</div>
          <div class="card-sub">Показывает суммарный расход за предыдущие 5 часов в каждый момент времени${h.rolling5hPeak ? ` · пик: ${fmtUsd(h.rolling5hPeak.usd)} (${h.rolling5hPeak.at})` : ""}</div>
        </div>
      </div>
      ${renderRolling5hChart(snap)}
    </div>

    <section class="grid-2">
      <div class="card">
        <div class="card-head">
          <div>
            <div class="card-title">Недельный расход (Пн–Вс)</div>
            <div class="card-sub">Сравнение последних 8 календарных недель</div>
          </div>
        </div>
        ${renderWeeklyChart(snap)}
      </div>

      <div class="card">
        <div class="card-head">
          <div>
            <div class="card-title">Калибровка стоимости лимитов (API USD)</div>
            <div class="card-sub">Сопоставление реальных дельт % квоты с расходом в транскриптах</div>
          </div>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>Лимит</th>
                <th class="r">1% квоты</th>
                <th class="r">Весь пул (100%)</th>
                <th class="r">Осталось ≈</th>
                <th class="r">Замеров</th>
              </tr>
            </thead>
            <tbody>
              ${calRows
                .map((r) => {
                  const c = cal[r.id];
                  if (!c || c.confidence === "none") {
                    return `<tr><td>${r.name}</td><td class="r" colspan="3" style="color:var(--fg-3)">Копим точки со списанием…</td><td class="r num">0</td></tr>`;
                  }
                  const confBadge =
                    c.confidence === "high"
                      ? "badge-ok"
                      : c.confidence === "medium"
                        ? "badge-info"
                        : "badge-muted";
                  return `
                    <tr>
                      <td>${r.name}</td>
                      <td class="r num">${fmtUsd(c.usdPer1Pct)}</td>
                      <td class="r num"><strong>${fmtUsd(c.usdPer100Pct)}</strong></td>
                      <td class="r num" style="color:var(--fg-ok)">${c.estimatedRemainingUsd != null ? fmtUsd(c.estimatedRemainingUsd) : "—"}</td>
                      <td class="r"><span class="badge ${confBadge}">${c.sampleCount}</span></td>
                    </tr>
                  `;
                })
                .join("")}
            </tbody>
          </table>
        </div>
      </div>
    </section>

    ${quotaChartCard(snap, { forceLarge: true })}
  `;
}

function renderHeatmapTab(snap) {
  const h = snap.highlights || {};
  return `
    <div class="card">
      <div class="card-head">
        <div>
          <div class="card-title">Тепловая карта активности: Дни недели × Часы суток</div>
          <div class="card-sub">Часовой пояс: ${esc(snap.timeZone)} · пиковый час: ${h.peakHour ? esc(h.peakHour.label) : "—"} · самый затратный день недели: ${h.peakWeekday ? `${esc(h.peakWeekday.label)} (${fmtUsd(h.peakWeekday.usd)})` : "—"}</div>
        </div>
      </div>
      ${renderHeatmap(snap)}
    </div>

    <section class="grid-2">
      <div class="card">
        <div class="card-head">
          <div>
            <div class="card-title">Расход по часам суток (00–23)</div>
            <div class="card-sub">В какие часы уходит больше всего лимита</div>
          </div>
          ${
            snap.settings.metric === "usd"
              ? `<div class="seg">
                  <button class="seg-btn ${state.hourProfileMode === "sum" ? "active" : ""}" data-action="set-hmode" data-val="sum">Сумма</button>
                  <button class="seg-btn ${state.hourProfileMode === "avg" ? "active" : ""}" data-action="set-hmode" data-val="avg">Ср./день</button>
                </div>`
              : ""
          }
        </div>
        ${renderHourlyBarChart(snap)}
      </div>

      <div class="card">
        <div class="card-head">
          <div>
            <div class="card-title">Расход по дням недели</div>
            <div class="card-sub">Сравнение будней и выходных</div>
          </div>
        </div>
        ${renderWeekdayBarChart(snap)}
      </div>
    </section>
  `;
}

function renderBreakdownTab(snap) {
  const p = snap.kpis.period;
  const paidPct = p.withoutCacheUsd > 0 ? Math.min(100, (p.usd / p.withoutCacheUsd) * 100) : 100;
  const savedPct = Math.max(0, 100 - paidPct);

  return `
    <div class="card">
      <div class="card-head">
        <div>
          <div class="card-title">Экономия от Prompt Cache</div>
          <div class="card-sub">Сравнение расчётной стоимости API с учётом кэш-чтения и без него</div>
        </div>
        <span class="badge badge-ok">Экономия ${savedPct.toFixed(1)}% (${fmtUsd(p.cacheSavingsUsd)})</span>
      </div>
      <div class="savings-strip">
        <div class="savings-bar">
          <div class="savings-paid" style="width:${paidPct.toFixed(1)}%"></div>
          <div class="savings-saved" style="width:${savedPct.toFixed(1)}%"></div>
        </div>
        <div class="savings-meta">
          <span>С кэшем (факт. API): <strong class="num">${fmtUsd(p.usd)}</strong></span>
          <span>Без кэша было бы: <strong class="num">${fmtUsd(p.withoutCacheUsd)}</strong></span>
          <span>Кэш-хит: <strong class="num">${p.cacheHitPct}%</strong> (${fmtTokens(p.cacheReadTokens)} из ${fmtTokens(p.inputTokens + p.cacheReadTokens)} in)</span>
        </div>
      </div>
    </div>

    <section class="grid-2">
      <div class="card">
        <div class="card-head">
          <div>
            <div class="card-title">По моделям</div>
            <div class="card-sub">Вход / кэш / вывод и доля в расходах</div>
          </div>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>Модель</th>
                <th class="r">Шаги</th>
                <th class="r">Токены</th>
                <th class="r">Кэш</th>
                <th class="r">API USD</th>
                <th class="share-bar-cell r">Доля</th>
              </tr>
            </thead>
            <tbody>
              ${
                (snap.byModel || []).length === 0
                  ? `<tr><td colspan="6" style="color:var(--fg-3)">Нет данных за период</td></tr>`
                  : snap.byModel
                      .map(
                        (m) => `
                    <tr>
                      <td>
                        <div><strong>${esc(m.label)}</strong> ${m.estimated ? `<span class="badge badge-muted" title="Ориентировочный тариф API — можно поменять в Настройках">~</span>` : ""}</div>
                        <div class="card-sub">${m.pool === "gemini" ? "Gemini" : m.pool === "3p" ? "Claude / GPT" : "Прочие"}</div>
                      </td>
                      <td class="r num">${m.steps}</td>
                      <td class="r num" title="in: ${fmtTokens(m.inputTokens)}, cache: ${fmtTokens(m.cacheReadTokens)}, out: ${fmtTokens(m.outputTokens)}">${fmtTokens(m.totalTokens)}</td>
                      <td class="r num">${m.cacheHitPct}%</td>
                      <td class="r num"><strong>${fmtUsd(m.usd)}</strong></td>
                      <td class="share-bar-cell r num">
                        ${m.sharePct}%
                        <div class="share-bar ${m.pool === "3p" ? "is-3p" : ""}"><span style="width:${Math.min(100, m.sharePct)}%"></span></div>
                      </td>
                    </tr>
                  `
                      )
                      .join("")
              }
            </tbody>
          </table>
        </div>
      </div>

      <div class="card">
        <div class="card-head">
          <div>
            <div class="card-title">По проектам</div>
            <div class="card-sub">Включая вклад субагентов</div>
          </div>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>Проект</th>
                <th class="r">Чаты</th>
                <th class="r">Субагенты</th>
                <th class="r">API USD</th>
                <th class="share-bar-cell r">Доля</th>
              </tr>
            </thead>
            <tbody>
              ${
                (snap.byProject || []).length === 0
                  ? `<tr><td colspan="5" style="color:var(--fg-3)">Нет данных за период</td></tr>`
                  : snap.byProject
                      .map(
                        (pr) => `
                    <tr>
                      <td><strong>${esc(pr.project)}</strong></td>
                      <td class="r num">${pr.conversations}</td>
                      <td class="r num">${pr.subagentUsd > 0 ? fmtUsd(pr.subagentUsd) : "—"}</td>
                      <td class="r num"><strong>${fmtUsd(pr.usd)}</strong></td>
                      <td class="share-bar-cell r num">
                        ${pr.sharePct}%
                        <div class="share-bar"><span style="width:${Math.min(100, pr.sharePct)}%"></span></div>
                      </td>
                    </tr>
                  `
                      )
                      .join("")
              }
            </tbody>
          </table>
        </div>
      </div>
    </section>

    <div class="card">
      <div class="card-head">
        <div>
          <div class="card-title">Топ-15 самых затратных чатов периода</div>
          <div class="card-sub">Оценка по API USD за выбранный диапазон</div>
        </div>
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>Чат</th>
              <th>Проект</th>
              <th>Модель</th>
              <th class="r">Шаги</th>
              <th class="r">Токены</th>
              <th class="r">API USD</th>
            </tr>
          </thead>
          <tbody>
            ${
              (snap.topChats || []).length === 0
                ? `<tr><td colspan="6" style="color:var(--fg-3)">Нет чатов за период</td></tr>`
                : snap.topChats
                    .map(
                      (c) => `
                  <tr>
                    <td class="chat-title-cell" title="${esc(c.title)}">
                      ${c.isSubagent ? `<span class="badge badge-info" style="margin-right:4px">sub</span>` : ""}${esc(c.title)}
                    </td>
                    <td>${esc(c.project)}</td>
                    <td style="color:var(--fg-2)">${esc(c.modelShort)}</td>
                    <td class="r num">${c.steps}</td>
                    <td class="r num">${fmtTokens(c.tokens)}</td>
                    <td class="r num"><strong>${fmtUsd(c.usd)}</strong></td>
                  </tr>
                `
                    )
                    .join("")
            }
          </tbody>
        </table>
      </div>
    </div>
  `;
}

function renderLeaderboardTab(snap) {
  const lb = state.leaderboard;
  const sort = lb?.sort || snap.settings?.leaderboardSort || "usd7d";
  const preview = lb?.myPreview || {
    usd7d: snap.kpis.last7d.usd,
    usdAll: snap.kpis.allTime.usd,
    tokens7d: snap.kpis.last7d.totalTokens,
    tokensAll: snap.kpis.allTime.totalTokens,
    cacheHitPct: snap.kpis.last7d.cacheHitPct,
    topModel: snap.highlights?.topModel?.label || "—",
  };
  const nickPlaceholder = lb?.defaultNickname || "Аноним (авто-ник)";

  const rankBadge = (r) => (r === 1 ? "🥇" : r === 2 ? "🥈" : r === 3 ? "🥉" : `#${r}`);
  const modelPillClass = (m) => {
    const lower = String(m || "").toLowerCase();
    if (lower.includes("gemini") || lower.includes("orchestrator")) return "badge-gemini";
    if (lower.includes("claude") || lower.includes("gpt")) return "badge-claude";
    return "badge-muted";
  };

  const sortBtns = [
    { id: "usd7d", label: "7д (USD)" },
    { id: "usdAll", label: "Всего (USD)" },
    { id: "tokens7d", label: "Токены 7д" },
    { id: "tokensAll", label: "Токены всего" },
  ];

  let tableBody = "";
  if (state.loadingLeaderboard && !lb) {
    tableBody = `<div class="card-sub" style="padding:18px 0">Загружаем Топ-20 рейтинга…</div>`;
  } else if (!lb) {
    tableBody = `<div class="card-sub" style="padding:18px 0">Нажми «↻ Обновить», чтобы загрузить таблицу рейтинга.</div>`;
  } else if (!lb.configured) {
    tableBody = `
      <div class="empty-banner" style="margin-top:6px">
        <div>
          <div style="font-weight:600;color:var(--fg-1)">Таблица рейтинга ещё не подключена</div>
          <div class="card-sub">Укажи URL веб-приложения Google Apps Script во вкладке «Настройки и тарифы» или обнови плагин после публикации общей таблицы.</div>
        </div>
        <button class="btn btn-sm" data-action="set-tab" data-tab="settings">Открыть настройки</button>
      </div>
    `;
  } else if (!lb.ok && (!lb.items || lb.items.length === 0)) {
    tableBody = `<div class="card-sub" style="padding:14px 0;color:var(--fg-warn)">${esc(lb.error || "Не удалось загрузить рейтинг")}</div>`;
  } else if ((lb.items || []).length === 0) {
    tableBody = `<div class="card-sub" style="padding:18px 0">В таблице пока никого нет — отправь свой результат первым!</div>`;
  } else {
    const maxSortVal = Math.max(
      ...lb.items.map((r) => Number(r[sort]) || 0),
      0.01
    );
    const meBanner =
      lb.me && lb.me.rank > 20
        ? `<div class="lb-me-banner"><span>Твоё место в общем рейтинге: <strong>#${lb.me.rank} из ${lb.totalParticipants}</strong> (${esc(lb.me.nickname)})</span><span class="num">${fmtUsd(lb.me.usd7d)} за 7д · ${fmtUsd(lb.me.usdAll)} всего</span></div>`
        : "";
    tableBody = `
      ${meBanner}
      <div class="table-wrap">
        <table class="lb-table">
          <thead>
            <tr>
              <th class="c">#</th>
              <th>Участник</th>
              <th class="r">7 дней (USD)</th>
              <th class="r">Всего (USD)</th>
              <th class="r">Токены (7д / всего)</th>
              <th class="r">Кэш</th>
              <th>Топ модель</th>
              <th class="r">Обновлён</th>
            </tr>
          </thead>
          <tbody>
            ${lb.items
              .map((row) => {
                const relPct = Math.max(
                  6,
                  Math.min(100, Math.round(((Number(row[sort]) || 0) / maxSortVal) * 100))
                );
                const updSec = row.updatedAt
                  ? Math.max(0, Math.floor((Date.now() - Date.parse(row.updatedAt)) / 1000))
                  : null;
                return `
                  <tr class="${row.isMe ? "lb-me-row" : ""}">
                    <td class="c num lb-rank">${rankBadge(row.rank)}</td>
                    <td>
                      <span class="lb-nick">${esc(row.nickname)}</span>
                      ${row.isMe ? `<span class="badge badge-info" style="margin-left:6px">Вы</span>` : ""}
                    </td>
                    <td class="r num">
                      <div class="${sort === "usd7d" ? "lb-val-active" : ""}">${fmtUsd(row.usd7d)}</div>
                      ${sort === "usd7d" ? `<div class="lb-rel-bar"><span style="width:${relPct}%"></span></div>` : ""}
                    </td>
                    <td class="r num">
                      <div class="${sort === "usdAll" ? "lb-val-active" : ""}">${fmtUsd(row.usdAll)}</div>
                      ${sort === "usdAll" ? `<div class="lb-rel-bar"><span style="width:${relPct}%"></span></div>` : ""}
                    </td>
                    <td class="r num">
                      <span class="${sort === "tokens7d" ? "lb-val-active" : ""}">${fmtTokens(row.tokens7d)}</span>
                      <span style="color:var(--fg-3)"> / </span>
                      <span class="${sort === "tokensAll" ? "lb-val-active" : ""}" style="${sort === "tokensAll" ? "" : "color:var(--fg-2)"}">${fmtTokens(row.tokensAll)}</span>
                      ${sort === "tokens7d" || sort === "tokensAll" ? `<div class="lb-rel-bar"><span style="width:${relPct}%"></span></div>` : ""}
                    </td>
                    <td class="r num"><span class="badge badge-ok">${Number(row.cacheHitPct || 0).toFixed(0)}%</span></td>
                    <td><span class="badge ${modelPillClass(row.topModel)}">${esc(row.topModel)}</span></td>
                    <td class="r" style="color:var(--fg-3);font-size:11.5px;white-space:nowrap">${fmtAgoSec(updSec)}</td>
                  </tr>
                `;
              })
              .join("")}
          </tbody>
        </table>
      </div>
    `;
  }

  return `
    <div class="card">
      <div class="card-head">
        <div>
          <div class="card-title">Отправить свой результат в общий рейтинг</div>
          <div class="card-sub">Строго вручную · расчёт по стандартным тарифам API · без названий проектов, чатов и путей</div>
        </div>
        ${
          lb?.webUrl
            ? `<button class="btn btn-sm" data-action="open-link" data-url="${esc(lb.webUrl)}">Веб-таблица ↗</button>`
            : ""
        }
      </div>

      <div class="lb-preview-grid">
        <div class="lb-preview-stat">
          <div class="lb-preview-k">За 7 дней</div>
          <div class="lb-preview-v num">${fmtUsd(preview.usd7d)}</div>
        </div>
        <div class="lb-preview-stat">
          <div class="lb-preview-k">За всё время</div>
          <div class="lb-preview-v num">${fmtUsd(preview.usdAll)}</div>
        </div>
        <div class="lb-preview-stat">
          <div class="lb-preview-k">Токены (7д)</div>
          <div class="lb-preview-v num">${fmtTokens(preview.tokens7d)}</div>
        </div>
        <div class="lb-preview-stat">
          <div class="lb-preview-k">Токены (всего)</div>
          <div class="lb-preview-v num">${fmtTokens(preview.tokensAll)}</div>
        </div>
        <div class="lb-preview-stat">
          <div class="lb-preview-k">Кэш-хит</div>
          <div class="lb-preview-v num" style="color:var(--fg-ok)">${preview.cacheHitPct}%</div>
        </div>
        <div class="lb-preview-stat">
          <div class="lb-preview-k">Топ модель</div>
          <div class="lb-preview-v" title="${esc(preview.topModel)}">${esc(preview.topModel)}</div>
        </div>
      </div>

      <div class="lb-submit-bar">
        <input
          class="text-input"
          type="text"
          maxlength="24"
          data-field="leaderboardNickname"
          placeholder="${esc(nickPlaceholder)}"
          value="${esc(state.nicknameDraft)}"
        />
        <button class="btn btn-primary" data-action="submit-leaderboard" ${state.submittingLeaderboard ? "disabled" : ""}>
          ${state.submittingLeaderboard ? `<span class="spinner spinner-sm"></span>` : "↑"} ${lb?.submitted ? "Обновить мой результат" : "Отправить в рейтинг"}
        </button>
        ${
          lb?.submitted || lb?.me
            ? `<button class="btn btn-danger-soft" data-action="delete-leaderboard" ${state.submittingLeaderboard ? "disabled" : ""}>Удалить меня</button>`
            : ""
        }
      </div>
    </div>

    <div class="card">
      <div class="card-head">
        <div>
          <div class="card-title">Топ-20 участников</div>
          <div class="card-sub">${lb?.ok ? `Всего участников: ${lb.totalParticipants} · обновлено ${fmtShortTime(lb.generatedAt)}` : "Рейтинг по стандартным API USD и токенам"}</div>
        </div>
        <div class="lb-board-controls">
          <div class="seg">
            ${sortBtns
              .map(
                (b) =>
                  `<button class="seg-btn ${sort === b.id ? "active" : ""}" data-action="set-lbsort" data-val="${b.id}">${b.label}</button>`
              )
              .join("")}
          </div>
          <button class="btn btn-refresh-warm" data-action="refresh-leaderboard" ${state.loadingLeaderboard ? "disabled" : ""}>
            ${state.loadingLeaderboard ? `<span class="spinner spinner-sm"></span>` : "↻"} Обновить
          </button>
        </div>
      </div>
      ${tableBody}
    </div>
  `;
}

function renderSettingsTab(snap) {
  const s = snap.settings || {};
  const pm = snap.pollMeta || {};
  const upd = state.updateInfo || snap.updateInfo || { currentVersion: "1.1.0", status: "never" };
  const pricing = snap.pricingTable || [];

  let updateBadge = `<span class="badge badge-muted">v${esc(upd.currentVersion)}</span>`;
  let updateLine = "Проверка обновлений запускается автоматически раз в 12 часов.";
  if (upd.status === "ok" && upd.updateAvailable) {
    updateBadge = `<span class="badge badge-ok">Новая v${esc(upd.latestVersion)}</span>`;
    updateLine = `Установлена v${upd.currentVersion}, на GitHub доступна v${upd.latestVersion} (проверено ${fmtDateTime(upd.checkedAt)}).`;
  } else if (upd.status === "ok") {
    updateBadge = `<span class="badge badge-ok">Актуально · v${esc(upd.currentVersion)}</span>`;
    updateLine = `На GitHub v${upd.latestVersion} — у тебя последняя версия (проверено ${fmtDateTime(upd.checkedAt)}).`;
  } else if (upd.status === "offline" || upd.status === "error") {
    updateBadge = `<span class="badge badge-warn">Офлайн · v${esc(upd.currentVersion)}</span>`;
    updateLine = upd.error || "Не удалось связаться с GitHub.";
  }

  return `
    <section class="settings-grid">
      <div class="card">
        <div class="card-head">
          <div class="card-title">Обновления плагина</div>
          ${updateBadge}
        </div>
        <div class="card-sub" style="margin-bottom:10px">${esc(updateLine)}</div>
        <div style="display:flex;flex-wrap:wrap;gap:6px">
          <button class="btn btn-primary btn-sm" data-action="check-updates" ${state.checkingUpdates ? "disabled" : ""}>
            ${state.checkingUpdates ? `<span class="spinner spinner-sm"></span>` : "↻"} Проверить обновления
          </button>
          <button class="btn btn-sm" data-action="copy-update-cmd">Копировать команду git pull</button>
          <button class="btn btn-sm" data-action="open-link" data-url="${esc(upd.repoUrl || "https://github.com/LebedevLC/antigravity-usage-limits")}">GitHub ↗</button>
        </div>
        <div class="cmd-box">
          <span>${esc(upd.updateCommand || "cd ~/.gemini/config/plugins/usage-limits && git pull")}</span>
        </div>
      </div>

      <div class="card">
        <div class="card-head">
          <div class="card-title">URL таблицы рейтинга (опционально)</div>
        </div>
        <div class="card-sub" style="margin-bottom:8px">Оставь пустым для общей таблицы или укажи свой Google Apps Script Web App URL (для команды/друзей).</div>
        <div style="display:flex;gap:6px;flex-wrap:wrap">
          <input
            class="text-input text-input-wide mono"
            type="url"
            data-field="leaderboardUrl"
            placeholder="https://script.google.com/macros/s/.../exec"
            value="${esc(state.leaderboardUrlDraft)}"
          />
          <button class="btn btn-primary btn-sm" data-action="save-lb-url" ${state.savingSettings ? "disabled" : ""}>Сохранить</button>
        </div>
      </div>
    </section>

    <section class="settings-grid">
      <div class="card">
        <div class="card-head">
          <div class="card-title">Опрос лимитов через agy CLI</div>
        </div>
        <div class="field-row">
          <div>
            <div class="field-label">Режим фонового опроса</div>
            <div class="field-hint">«Умный» опрашивает сервер только при активности в чатах или сбросе окна (0 запросов в простое).</div>
          </div>
          <div class="seg">
            <button class="seg-btn ${s.pollMode === "smart" ? "active" : ""}" data-action="set-pollmode" data-val="smart">Умный</button>
            <button class="seg-btn ${s.pollMode === "fixed" ? "active" : ""}" data-action="set-pollmode" data-val="fixed">Фикс.</button>
            <button class="seg-btn ${s.pollMode === "manual" ? "active" : ""}" data-action="set-pollmode" data-val="manual">Вручную</button>
          </div>
        </div>
        <div class="field-row">
          <div>
            <div class="field-label">Интервал проверки</div>
            <div class="field-hint">Минимум минут между вызовами agy -p /usage --output-format json</div>
          </div>
          <div class="seg">
            ${[5, 10, 15, 30]
              .map(
                (m) =>
                  `<button class="seg-btn ${s.pollIntervalMin === m ? "active" : ""}" data-action="set-interval" data-val="${m}">${m}м</button>`
              )
              .join("")}
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-head">
          <div class="card-title">Диагностика и кэш</div>
        </div>
        <div class="diag-list">
          <div class="diag-k">Бинарь CLI</div>
          <div class="diag-v mono">${esc(pm.agyBin || "agy")}</div>
          <div class="diag-k">Статус</div>
          <div class="diag-v">${esc(pm.status || "never")}${pm.errorText ? ` — ${esc(pm.errorText)}` : ""}</div>
          <div class="diag-k">Последний замер</div>
          <div class="diag-v">${pm.lastSuccessAt ? `${fmtDateTime(pm.lastSuccessAt)} (${fmtAgoSec(pm.ageSec)})` : "ещё не было"}</div>
          <div class="diag-k">История квот</div>
          <div class="diag-v num">${pm.historyPointsCount || 0} точек · пропущено в простое: ${pm.skippedIdleCount || 0}</div>
          <div class="diag-k">Транскрипты</div>
          <div class="diag-v num">${snap.kpis.allTime.conversationsCount} чатов · всего ${fmtUsd(snap.kpis.allTime.usd)} API</div>
        </div>
      </div>
    </section>

    <div class="card">
      <div class="card-head">
        <div>
          <div class="card-title">Таблица тарифов API (USD за 1M токенов)</div>
          <div class="card-sub">Модели со значком «~» используют ориентировочную цену — можно задать любую свою ставку</div>
        </div>
        <div style="display:flex;gap:6px">
          <button class="btn btn-sm" data-action="reset-prices">Сбросить</button>
          <button class="btn btn-primary btn-sm" data-action="save-prices" ${state.savingSettings ? "disabled" : ""}>Сохранить тарифы</button>
        </div>
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>Модель</th>
              <th>Пул</th>
              <th class="r">Input ($/1M)</th>
              <th class="r">Cache Read ($/1M)</th>
              <th class="r">Output ($/1M)</th>
            </tr>
          </thead>
          <tbody>
            ${pricing
              .filter((r) => r.key !== "unknown")
              .map((r) => {
                const draft = state.priceDraft[r.key] || r;
                return `
                  <tr>
                    <td>
                      <strong>${esc(r.label)}</strong>
                      ${r.estimated ? `<span class="badge badge-muted">~</span>` : ""}
                      ${r.isCustom ? `<span class="badge badge-info">свой</span>` : ""}
                    </td>
                    <td style="color:var(--fg-2)">${r.pool === "gemini" ? "Gemini" : "Claude / GPT"}</td>
                    <td class="r"><input class="price-input" type="number" step="0.01" min="0" data-pkey="${esc(r.key)}" data-pfield="input" value="${draft.input}"/></td>
                    <td class="r"><input class="price-input" type="number" step="0.005" min="0" data-pkey="${esc(r.key)}" data-pfield="cacheRead" value="${draft.cacheRead}"/></td>
                    <td class="r"><input class="price-input" type="number" step="0.05" min="0" data-pkey="${esc(r.key)}" data-pfield="output" value="${draft.output}"/></td>
                  </tr>
                `;
              })
              .join("")}
          </tbody>
        </table>
      </div>
    </div>
  `;
}

// ---------- Simple Mode Renderer ----------

function renderSimpleDaily7Chart(snap) {
  const series = (snap.dailySeries || []).slice(-7);
  if (series.length === 0) {
    return `<div class="card-sub">Нет данных за последние 7 дней.</div>`;
  }

  const W = 460;
  const H = 162;
  const padL = 8;
  const padR = 8;
  const padT = 22;
  const padB = 24;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const vals = series.map((d) => d.usd);
  const maxVal = Math.max(...vals, 0.05) * 1.15;
  const stepW = plotW / series.length;
  const barW = Math.min(34, stepW * 0.56);
  const yOf = (v) => padT + plotH - (v / maxVal) * plotH;

  let svg = `<line x1="${padL}" y1="${(padT + plotH).toFixed(1)}" x2="${W - padR}" y2="${(padT + plotH).toFixed(1)}" stroke="var(--c-grid)" stroke-width="1"/>`;

  const avgVal = snap.kpis.last7d.avgActiveDayUsd;
  if (avgVal > 0 && avgVal < maxVal) {
    const ay = yOf(avgVal);
    svg += `<line x1="${padL}" y1="${ay.toFixed(1)}" x2="${W - padR}" y2="${ay.toFixed(1)}" stroke="var(--c-ok)" stroke-width="1.2" stroke-dasharray="4 3" opacity="0.7"/>`;
  }

  series.forEach((d, idx) => {
    const cx = padL + idx * stepW + stepW / 2;
    const x = cx - barW / 2;
    const isToday = idx === series.length - 1;
    const hGem = (d.geminiUsd / maxVal) * plotH;
    const hTp = (d.thirdPartyUsd / maxVal) * plotH;
    const hOther = (Math.max(0, d.usd - d.geminiUsd - d.thirdPartyUsd) / maxVal) * plotH;

    let curY = padT + plotH;
    if (hGem > 0.5) {
      curY -= hGem;
      svg += `<rect x="${x.toFixed(1)}" y="${curY.toFixed(1)}" width="${barW.toFixed(1)}" height="${hGem.toFixed(1)}" rx="3" fill="var(--c-gemini)" opacity="${isToday ? 1 : 0.85}"/>`;
    }
    if (hTp > 0.5) {
      curY -= hTp;
      svg += `<rect x="${x.toFixed(1)}" y="${curY.toFixed(1)}" width="${barW.toFixed(1)}" height="${hTp.toFixed(1)}" rx="3" fill="var(--c-3p)" opacity="${isToday ? 1 : 0.85}"/>`;
    }
    if (hOther > 0.5) {
      curY -= hOther;
      svg += `<rect x="${x.toFixed(1)}" y="${curY.toFixed(1)}" width="${barW.toFixed(1)}" height="${hOther.toFixed(1)}" rx="3" fill="var(--fg-3)"/>`;
    }

    const topY = yOf(d.usd);
    if (d.usd > 0) {
      svg += `<text x="${cx.toFixed(1)}" y="${(topY - 5).toFixed(1)}" text-anchor="middle" fill="${isToday ? "var(--fg-1)" : "var(--fg-2)"}" font-size="10.5" font-weight="${isToday ? 700 : 550}">${esc(fmtUsdCompact(d.usd))}</text>`;
    }

    const dayLbl = isToday ? "сег." : d.weekday;
    svg += `<text x="${cx.toFixed(1)}" y="${H - 7}" text-anchor="middle" fill="${isToday ? "var(--fg-info)" : d.isWeekend ? "var(--fg-warn)" : "var(--fg-3)"}" font-size="10.5" font-weight="${isToday ? 700 : 500}">${esc(dayLbl)}</text>`;

    const tt = encodeURIComponent(
      JSON.stringify({
        title: `${d.weekday}, ${d.label}${isToday ? " (сегодня)" : ""}`,
        rows: [
          ["API USD", fmtUsd(d.usd)],
          ["Токены", fmtTokens(d.totalTokens)],
          ["Gemini / 3P", `${fmtUsd(d.geminiUsd)} / ${fmtUsd(d.thirdPartyUsd)}`],
          ["Кэш-хит / Шаги", `${d.cacheHitPct}% · ${d.steps}`],
        ],
      })
    );
    svg += `<rect class="hit-target" data-tt="${tt}" x="${(padL + idx * stepW).toFixed(1)}" y="${padT}" width="${stepW.toFixed(1)}" height="${plotH}" fill="transparent"/>`;
  });

  return `
    <div class="chart-wrap">
      <svg class="chart-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">
        ${svg}
      </svg>
    </div>
  `;
}

function renderSimpleHourlyChart(snap) {
  const profile = snap.hourlyProfile || [];
  const W = 460;
  const H = 162;
  const padL = 8;
  const padR = 8;
  const padT = 14;
  const padB = 24;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const vals = profile.map((h) => h.usd);
  const maxVal = Math.max(...vals, 0.02) * 1.15;
  const peakIdx = vals.indexOf(Math.max(...vals));
  const stepW = plotW / 24;
  const barW = Math.max(6, stepW * 0.72);

  let svg = `<line x1="${padL}" y1="${(padT + plotH).toFixed(1)}" x2="${W - padR}" y2="${(padT + plotH).toFixed(1)}" stroke="var(--c-grid)" stroke-width="1"/>`;

  profile.forEach((h, idx) => {
    const cx = padL + idx * stepW + stepW / 2;
    const bh = (h.usd / maxVal) * plotH;
    const isPeak = idx === peakIdx && h.usd > 0;
    if (bh > 0.5) {
      svg += `<rect x="${(cx - barW / 2).toFixed(1)}" y="${(padT + plotH - bh).toFixed(1)}" width="${barW.toFixed(1)}" height="${bh.toFixed(1)}" rx="2.5" fill="${isPeak ? "var(--c-warn)" : "var(--c-gemini)"}" opacity="${isPeak ? 1 : 0.8}"/>`;
    }
    if (idx % 3 === 0) {
      svg += `<text x="${cx.toFixed(1)}" y="${H - 7}" text-anchor="middle" fill="${isPeak ? "var(--fg-warn)" : "var(--fg-3)"}" font-size="10">${pad2(idx)}:00</text>`;
    }

    const tt = encodeURIComponent(
      JSON.stringify({
        title: `Час ${pad2(idx)}:00–${pad2((idx + 1) % 24)}:00`,
        rows: [
          ["Всего API USD", fmtUsd(h.usd)],
          ["Среднее / день", fmtUsd(h.avgUsd)],
          ["Токены", fmtTokens(h.tokens)],
          ["Шагов / Дней", `${h.steps} · ${h.activeDays}`],
        ],
      })
    );
    svg += `<rect class="hit-target" data-tt="${tt}" x="${(padL + idx * stepW).toFixed(1)}" y="${padT}" width="${stepW.toFixed(1)}" height="${plotH}" fill="transparent"/>`;
  });

  return `
    <div class="chart-wrap">
      <svg class="chart-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">
        ${svg}
      </svg>
    </div>
  `;
}

function renderSimpleQuotas(snap) {
  return renderQuotaCards(snap, { compact: true });
}

function renderSimpleView(snap) {
  const k = snap.kpis;
  const h = snap.highlights || {};
  const savedPct =
    k.last7d.withoutCacheUsd > 0
      ? Math.round((k.last7d.cacheSavingsUsd / k.last7d.withoutCacheUsd) * 100)
      : 0;

  let todayBadge = "";
  if (k.today.vsDailyAvgPct != null) {
    const p = k.today.vsDailyAvgPct;
    const cls = p > 25 ? "badge-warn" : p < -20 ? "badge-ok" : "badge-muted";
    todayBadge = `<span class="badge ${cls}">${p > 0 ? "+" : ""}${p}%</span>`;
  }

  const insights = [];
  if (h.peakWeekday) {
    insights.push(`<span class="insight-item">Пик недели: <strong>${esc(h.peakWeekday.label)}</strong></span>`);
  }
  if (h.peakHour) {
    insights.push(`<span class="insight-item">Пик часа: <strong>${esc(h.peakHour.label)}</strong></span>`);
  }
  if (h.topModel) {
    insights.push(`<span class="insight-item">Топ модель: <strong>${esc(h.topModel.label)}</strong> (${h.topModel.sharePct}%)</span>`);
  }
  if (h.topProject) {
    insights.push(`<span class="insight-item">Топ проект: <strong>${esc(h.topProject.project)}</strong></span>`);
  }

  const showQuotaRight = state.simpleRightChart === "quota";

  return `
    <div class="simple-main">
      ${renderSimpleQuotas(snap)}

      <section class="simple-kpi-grid">
        <div class="kpi-card">
          <div class="kpi-label"><span>За 5 часов</span><span class="badge badge-info">${k.last5h.steps} ш.</span></div>
          <div class="kpi-value num">${fmtUsd(k.last5h.usd)}</div>
          <div class="kpi-meta">${fmtTokens(k.last5h.totalTokens)} токенов</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label"><span>Сегодня</span>${todayBadge}</div>
          <div class="kpi-value num">${fmtUsd(k.today.usd)}</div>
          <div class="kpi-meta">${fmtTokens(k.today.totalTokens)} ток. · ср. ${fmtUsd(k.last7d.avgActiveDayUsd)}/д</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label"><span>За 7 дней</span><span class="badge badge-muted">${k.last7d.activeDays} акт.д</span></div>
          <div class="kpi-value num">${fmtUsd(k.last7d.usd)}</div>
          <div class="kpi-meta">${fmtTokens(k.last7d.totalTokens)} ток. · кэш ${k.last7d.cacheHitPct}%</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label"><span>Экономия кэша (7д)</span><span class="badge badge-ok">−${savedPct}%</span></div>
          <div class="kpi-value num" style="color:var(--fg-ok)">${fmtUsd(k.last7d.cacheSavingsUsd)}</div>
          <div class="kpi-meta">без кэша было бы ${fmtUsd(k.last7d.withoutCacheUsd)}</div>
        </div>
      </section>

      ${
        insights.length > 0
          ? `<div class="insight-strip">${insights.join(`<span class="insight-sep">·</span>`)}</div>`
          : ""
      }

      <section class="grid-2">
        <div class="card">
          <div class="card-head" style="margin-bottom:6px">
            <div>
              <div class="card-title">Последние 7 дней (API USD)</div>
              <div class="card-sub">Синий — Gemini · оранжевый — Claude / GPT</div>
            </div>
          </div>
          ${renderSimpleDaily7Chart(snap)}
        </div>

        <div class="card">
          <div class="card-head" style="margin-bottom:6px">
            <div>
              <div class="card-title">${showQuotaRight ? "История квот (%)" : "По часам суток (00–23)"}</div>
              <div class="card-sub">${showQuotaRight ? `${snap.quota?.rawPointCount ?? snap.quota?.series?.length ?? 0} замеров · наведи для деталей` : "Когда тратишь больше всего"}</div>
            </div>
            <div class="chart-tools">
              <div class="seg">
                <button class="seg-btn ${!showQuotaRight ? "active" : ""}" data-action="set-simpleright" data-val="hours">Часы</button>
                <button class="seg-btn ${showQuotaRight ? "active" : ""}" data-action="set-simpleright" data-val="quota">Квота</button>
              </div>
              ${showQuotaRight ? `<button class="icon-btn" data-action="chart-fullscreen" data-chart="quota" title="Развернуть историю квот на весь экран">⤢</button>` : ""}
            </div>
          </div>
          ${showQuotaRight ? renderQuotaHistoryChart(snap, false) : renderSimpleHourlyChart(snap)}
        </div>
      </section>

      <div class="simple-footer">
        <span>Оценка USD по ценам API (v${esc((state.updateInfo || snap.updateInfo)?.currentVersion || "1.2.0")})</span>
        <span class="footer-links">
          <button class="link-btn" data-action="goto-leaderboard">🏆 Рейтинг Топ-20</button>
          <button class="link-btn" data-action="set-viewmode" data-val="detailed">
            Подробная аналитика →
          </button>
        </span>
      </div>
    </div>
  `;
}

// ---------- Main Render ----------

function render() {
  const root = document.getElementById("root");
  if (!root) return;
  const snap = state.snapshot;
  if (!snap) return;

  const scrollEl = root.querySelector(".main-scroll");
  const prevScrollTop = scrollEl ? scrollEl.scrollTop : 0;
  const isSimple = state.viewMode === "simple";

  let bodyHtml = "";
  if (isSimple) {
    bodyHtml = renderSimpleView(snap);
  } else {
    if (state.activeTab === "overview") bodyHtml = renderOverviewTab(snap);
    else if (state.activeTab === "charts") bodyHtml = renderChartsTab(snap);
    else if (state.activeTab === "heatmap") bodyHtml = renderHeatmapTab(snap);
    else if (state.activeTab === "breakdown") bodyHtml = renderBreakdownTab(snap);
    else if (state.activeTab === "leaderboard") bodyHtml = renderLeaderboardTab(snap);
    else if (state.activeTab === "settings") bodyHtml = renderSettingsTab(snap);
  }

  root.innerHTML = `
    ${renderTopBar(snap)}
    ${isSimple ? "" : renderTabsBar()}
    <main class="main-scroll">
      ${bodyHtml}
    </main>
    ${renderChartModal(snap)}
  `;
  state.hoverHost = null;

  const nextScroll = root.querySelector(".main-scroll");
  if (nextScroll && prevScrollTop > 0) {
    nextScroll.scrollTop = prevScrollTop;
  }
  mountCharts(root);
}

// ---------- Delegated Events ----------

document.getElementById("root")?.addEventListener("click", (ev) => {
  const btn = ev.target.closest("[data-action]");
  if (!btn) return;
  const action = btn.dataset.action;

  if (action === "refresh-quota") {
    refreshQuotaNow();
  } else if (action === "set-viewmode") {
    const mode = btn.dataset.val === "detailed" ? "detailed" : "simple";
    if (mode !== state.viewMode) {
      state.viewMode = mode;
      render();
      saveSettings({ viewMode: mode });
      if (mode === "detailed" && state.activeTab === "leaderboard" && !state.leaderboard) {
        loadLeaderboard();
      }
    }
  } else if (action === "goto-leaderboard") {
    state.viewMode = "detailed";
    state.activeTab = "leaderboard";
    render();
    saveSettings({ viewMode: "detailed", activeTab: "leaderboard" });
    loadLeaderboard();
  } else if (action === "goto-updates") {
    state.viewMode = "detailed";
    state.activeTab = "settings";
    render();
    saveSettings({ viewMode: "detailed", activeTab: "settings" });
  } else if (action === "chart-size") {
    const id = btn.dataset.chart === "daily" ? "daily" : "quota";
    setChartPref(id, { size: btn.dataset.val === "large" ? "large" : "compact" });
  } else if (action === "chart-settings") {
    const id = btn.dataset.chart === "daily" ? "daily" : "quota";
    state.chartSettingsOpen[id] = !state.chartSettingsOpen[id];
    render();
  } else if (action === "chart-fullscreen") {
    state.fullscreenChart = btn.dataset.chart === "daily" ? "daily" : "quota";
    hideTooltip();
    render();
  } else if (action === "chart-close") {
    state.fullscreenChart = null;
    hideTooltip();
    render();
  } else if (action === "qpref" || action === "dpref") {
    const key = btn.dataset.key;
    let v = btn.dataset.val;
    if (v === "true") v = true;
    else if (v === "false") v = false;
    if (key) setChartPref(action === "qpref" ? "quota" : "daily", { [key]: v });
  } else if (action === "toggle-qseries") {
    const key = btn.dataset.key;
    const cur = prefsFor("quota").series;
    if (!QUOTA_LINES.some((l) => l.key === key)) return;
    const nextOn = !cur[key];
    const othersOn = QUOTA_LINES.filter((l) => l.key !== key && cur[l.key]).length;
    if (!nextOn && othersOn === 0) {
      showToast("Нужна хотя бы одна линия на графике");
      return;
    }
    setChartPref("quota", { series: { [key]: nextOn } });
  } else if (action === "set-simpleright") {
    state.simpleRightChart = btn.dataset.val === "quota" ? "quota" : "hours";
    render();
  } else if (action === "set-tab") {
    const tab = btn.dataset.tab;
    if (tab && tab !== state.activeTab) {
      state.activeTab = tab;
      render();
      saveSettings({ activeTab: tab });
      if (tab === "leaderboard") loadLeaderboard();
    }
  } else if (action === "set-range") {
    const v = Number(btn.dataset.val);
    if (Number.isFinite(v)) saveSettings({ rangeDays: v });
  } else if (action === "set-metric") {
    saveSettings({ metric: btn.dataset.val });
  } else if (action === "set-pool") {
    saveSettings({ poolFilter: btn.dataset.val });
  } else if (action === "set-qrange") {
    saveSettings({ quotaChartRange: btn.dataset.val });
  } else if (action === "set-hmode") {
    state.hourProfileMode = btn.dataset.val === "avg" ? "avg" : "sum";
    render();
  } else if (action === "set-pollmode") {
    saveSettings({ pollMode: btn.dataset.val }, "Режим опроса обновлён");
  } else if (action === "set-interval") {
    const v = Number(btn.dataset.val);
    if (Number.isFinite(v)) saveSettings({ pollIntervalMin: v }, `Интервал: ${v} мин`);
  } else if (action === "save-prices") {
    saveSettings({ customPrices: state.priceDraft }, "Тарифы сохранены и пересчитаны");
  } else if (action === "reset-prices") {
    saveSettings({ resetPrices: true }, "Тарифы сброшены по умолчанию");
  } else if (action === "check-updates") {
    checkUpdatesNow();
  } else if (action === "copy-update-cmd") {
    const cmd = (state.updateInfo || state.snapshot?.updateInfo)?.updateCommand || "cd ~/.gemini/config/plugins/usage-limits && git pull";
    copyText(cmd, "Команда обновления скопирована");
  } else if (action === "open-link") {
    openExternalUrl(btn.dataset.url);
  } else if (action === "refresh-leaderboard") {
    loadLeaderboard();
  } else if (action === "set-lbsort") {
    const sort = btn.dataset.val;
    saveSettings({ leaderboardSort: sort });
    loadLeaderboard(sort);
  } else if (action === "submit-leaderboard") {
    submitLeaderboardNow();
  } else if (action === "delete-leaderboard") {
    deleteLeaderboardNow();
  } else if (action === "save-lb-url") {
    const trimmed = String(state.leaderboardUrlDraft || "").trim();
    if (trimmed !== "" && !GAS_EXEC_RE.test(trimmed)) {
      showToast("Разрешён только URL вида https://script.google.com/macros/s/.../exec");
      return;
    }
    saveSettings({ leaderboardUrl: trimmed }, "URL таблицы рейтинга сохранён");
    state.leaderboard = null;
  }
});

document.getElementById("root")?.addEventListener("input", (ev) => {
  const fieldEl = ev.target.closest("[data-field]");
  if (fieldEl) {
    if (fieldEl.dataset.field === "leaderboardNickname") {
      state.nicknameDraft = fieldEl.value;
    } else if (fieldEl.dataset.field === "leaderboardUrl") {
      state.leaderboardUrlDraft = fieldEl.value;
    }
    return;
  }
  const inp = ev.target.closest(".price-input");
  if (!inp) return;
  const key = inp.dataset.pkey;
  const field = inp.dataset.pfield;
  const val = Number(inp.value);
  if (!key || !field || !Number.isFinite(val) || val < 0) return;
  if (!state.priceDraft[key]) state.priceDraft[key] = {};
  state.priceDraft[key][field] = val;
});

document.getElementById("root")?.addEventListener("mousemove", (ev) => {
  const qHost = ev.target.closest('.chart-host[data-chart="quota"]');
  if (qHost !== state.hoverHost) {
    if (state.hoverHost) charts.hideHover(state.hoverHost);
    state.hoverHost = qHost || null;
  }
  if (qHost && charts.quotaHover(qHost, ev)) return;
  const target = ev.target.closest("[data-tt]");
  if (!target) {
    hideTooltip();
    return;
  }
  try {
    const data = JSON.parse(decodeURIComponent(target.dataset.tt));
    const rowsHtml = (data.rows || [])
      .map(([k, v]) => `<div class="tt-row"><span>${esc(k)}</span><strong>${esc(v)}</strong></div>`)
      .join("");
    showTooltip(`<div class="tt-title">${esc(data.title)}</div>${rowsHtml}`, ev.clientX, ev.clientY);
  } catch {
    hideTooltip();
  }
});

document.getElementById("root")?.addEventListener("mouseleave", () => {
  hideTooltip();
  if (state.hoverHost) charts.hideHover(state.hoverHost);
  state.hoverHost = null;
});

document.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape" && state.fullscreenChart) {
    state.fullscreenChart = null;
    hideTooltip();
    render();
  }
});

// ---------- MCP Apps Lifecycle ----------

function applyTheme(ctx) {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.dataset.theme = ctx.theme;
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
}

app.ontoolresult = (result) => {
  const sc = result?.structuredContent;
  if (!sc) return;
  // An inline view re-opened from chat history replays an old tool result: never let it
  // overwrite a newer (cached or live) snapshot — fetch a fresh one instead.
  const cur = state.snapshot;
  const curTs = cur?.generatedAt ? Date.parse(cur.generatedAt) : NaN;
  const newTs = sc.generatedAt ? Date.parse(sc.generatedAt) : NaN;
  if (Number.isFinite(curTs) && Number.isFinite(newTs) && newTs < curTs) {
    fetchSnapshot();
    return;
  }
  applySnapshot(sc);
};

app.onhostcontextchanged = (ctx) => {
  applyTheme(ctx);
};

// Instant open: paint the snapshot baked into the HTML by the server before connecting
function bootFromCache() {
  const el = document.getElementById("boot-data");
  if (!el) return;
  try {
    const boot = JSON.parse(el.textContent || "null");
    if (boot?.snapshot?.kpis) {
      state.cachedAtMs = Number(boot.cachedAtMs) || null;
      applySnapshot(boot.snapshot, { fromCache: true });
    }
  } catch {
    // ignore broken boot payload: the live snapshot arrives right after connect
  }
}

bootFromCache();

async function init() {
  await app.connect();
  state.connected = true;
  const hostCtx = app.getHostContext();
  applyTheme(hostCtx);

  // Remember the host theme so the next cached open paints in the right colours at once
  if (
    (hostCtx?.theme === "dark" || hostCtx?.theme === "light") &&
    state.snapshot?.settings &&
    state.snapshot.settings.lastTheme !== hostCtx.theme
  ) {
    saveSettings({ lastTheme: hostCtx.theme });
  }

  // Replace the cached snapshot with a live one if the tool result has not arrived yet
  setTimeout(() => {
    if (!state.snapshot || state.fromCache) fetchSnapshot();
  }, 350);

  if (state.viewMode === "detailed" && state.activeTab === "leaderboard" && !state.leaderboard) {
    loadLeaderboard();
  }

  // Periodic local transcript + cached quota refresh while view is visible (zero CLI calls)
  state.pollTimer = setInterval(() => {
    if (document.visibilityState === "visible") {
      fetchSnapshot();
    }
  }, 30_000);

  // Local countdown tick every 60s
  state.tickTimer = setInterval(() => {
    if (
      document.visibilityState === "visible" &&
      state.snapshot &&
      (state.viewMode === "simple" || state.activeTab === "overview")
    ) {
      render();
    }
  }, 60_000);
}

init().catch((err) => {
  // Keep the cached dashboard on screen if it was already painted; just report the problem
  if (state.snapshot) {
    showToast(`Нет связи с трекером: ${err?.message || err}`);
    return;
  }
  const root = document.getElementById("root");
  if (root) {
    root.innerHTML = `<div class="loading-screen"><div>Ошибка подключения к MCP App: ${esc(err?.message || err)}</div></div>`;
  }
});
