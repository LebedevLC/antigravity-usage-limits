import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";

const MIN_VALID_RESET_MS = Date.UTC(2020, 0, 1);
const CLI_TIMEOUT_MS = 25_000;
const MANUAL_COOLDOWN_MS = 20_000;
const HEARTBEAT_MS = 60_000;
const MAX_BACKOFF_MS = 60 * 60_000;
const MAX_HISTORY_DAYS = 90;
const MAX_MEMORY_POINTS = 8000;

function findAgyBinary() {
  if (process.env.AGY_BIN && process.env.AGY_BIN.trim()) {
    return process.env.AGY_BIN.trim();
  }
  const home = os.homedir();
  const candidates = [
    "/opt/homebrew/bin/agy",
    "/usr/local/bin/agy",
    path.join(home, ".local", "bin", "agy"),
    path.join(home, "bin", "agy"),
    "/Applications/Antigravity.app/Contents/Resources/app/bin/agy",
    "/usr/bin/agy",
  ];
  for (const c of candidates) {
    try {
      fs.accessSync(c, fs.constants.X_OK);
      return c;
    } catch {
      // keep trying
    }
  }
  // Fallback to PATH lookup via execFile
  return "agy";
}

function classifyGroupId(name = "") {
  const lower = String(name).toLowerCase();
  if (lower.includes("gemini")) return "gemini";
  if (lower.includes("claude") || lower.includes("gpt") || lower.includes("3p")) return "3p";
  return lower.replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "other";
}

function parseResetIso(raw) {
  if (!raw || typeof raw !== "string") return null;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms) || ms < MIN_VALID_RESET_MS) return null;
  return new Date(ms).toISOString();
}

export function parseAgyUsageJson(rawStdout) {
  if (!rawStdout || typeof rawStdout !== "string") {
    throw new Error("Пустой ответ от agy CLI");
  }

  let parsed = null;
  const trimmed = rawStdout.trim();
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // Fallback: scan lines from the end in case CLI printed prelude logs
    const lines = trimmed.split(/\r?\n/).reverse();
    for (const line of lines) {
      const l = line.trim();
      if (!l.startsWith("{") || !l.endsWith("}")) continue;
      try {
        const candidate = JSON.parse(l);
        if (candidate && candidate.command?.data?.groups) {
          parsed = candidate;
          break;
        }
      } catch {
        // ignore
      }
    }
  }

  if (!parsed || typeof parsed !== "object") {
    throw new Error("Не удалось разобрать JSON-ответ agy /usage");
  }
  if (parsed.status && parsed.status !== "SUCCESS") {
    throw new Error(`agy /usage вернул статус ${parsed.status}`);
  }

  const data = parsed.command?.data;
  if (!data || !Array.isArray(data.groups)) {
    throw new Error("В ответе agy /usage отсутствует command.data.groups");
  }

  const nowMs = Date.now();
  const groups = data.groups.map((g) => {
    const groupId = classifyGroupId(g.name);
    const buckets = (Array.isArray(g.buckets) ? g.buckets : []).map((b) => {
      const rem = Number(b.remaining_fraction);
      const remaining = Number.isFinite(rem) ? Math.max(0, Math.min(1, rem)) : 0;
      const resetTime = parseResetIso(b.reset_time);
      return {
        id: String(b.id || `${groupId}-${b.window || "unknown"}`),
        name: String(b.name || ""),
        window: String(b.window || ""),
        remaining,
        resetTime,
        description: String(b.description || ""),
      };
    });
    return {
      id: groupId,
      name: String(g.name || groupId),
      description: String(g.description || ""),
      buckets,
    };
  });

  return {
    ts: new Date(nowMs).toISOString(),
    tsMs: nowMs,
    description: String(data.description || ""),
    groups,
  };
}

function execAgyUsage(agyBin) {
  return new Promise((resolve, reject) => {
    const envPath = [
      "/opt/homebrew/bin",
      "/usr/local/bin",
      path.join(os.homedir(), ".local", "bin"),
      process.env.PATH || "/usr/bin:/bin",
    ].join(":");

    const child = execFile(
      agyBin,
      ["-p", "/usage", "--output-format", "json"],
      {
        timeout: CLI_TIMEOUT_MS,
        maxBuffer: 2 * 1024 * 1024,
        killSignal: "SIGTERM",
        env: {
          ...process.env,
          PATH: envPath,
          NO_COLOR: "1",
        },
      },
      (err, stdout, stderr) => {
        if (err) {
          const msg = (stderr || err.message || "agy CLI failed").trim();
          const e = new Error(msg.slice(0, 400));
          e.code = err.code;
          e.killed = err.killed;
          e.signal = err.signal;
          reject(e);
          return;
        }
        resolve(stdout);
      }
    );

    // Extra safeguard: SIGKILL if still alive 3s after timeout SIGTERM
    const hardTimer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // already exited
      }
    }, CLI_TIMEOUT_MS + 3_000);
    hardTimer.unref?.();
    child.once("close", () => clearTimeout(hardTimer));
  });
}

function classifyError(err) {
  const msg = String(err?.message || "");
  const lower = msg.toLowerCase();
  if (
    err?.killed ||
    lower.includes("timed out") ||
    lower.includes("etimedout") ||
    lower.includes("enotfound") ||
    lower.includes("econnrefused") ||
    lower.includes("econnreset") ||
    lower.includes("network") ||
    lower.includes("unavailable") ||
    lower.includes("dial tcp") ||
    lower.includes("no such host")
  ) {
    return { kind: "offline", short: "Нет сети или таймаут CLI" };
  }
  if (lower.includes("enoent") || lower.includes("not found")) {
    return { kind: "missing_cli", short: "Команда agy не найдена в системе" };
  }
  if (lower.includes("unauthenticated") || lower.includes("login") || lower.includes("auth")) {
    return { kind: "auth", short: "Нужно войти в agy CLI" };
  }
  if (lower.includes("429") || lower.includes("rate limit") || lower.includes("resource_exhausted")) {
    return { kind: "rate_limited", short: "Временное ограничение частоты запросов" };
  }
  return { kind: "error", short: msg.split("\n")[0].slice(0, 140) || "Ошибка вызова agy CLI" };
}

export class QuotaPoller {
  constructor({ dataDir, settingsStore, transcriptScanner }) {
    this.dataDir = dataDir;
    this.historyPath = path.join(dataDir, "quota-history.jsonl");
    this.settingsStore = settingsStore;
    this.transcriptScanner = transcriptScanner;
    this.agyBin = findAgyBinary();

    this.loaded = false;
    this.history = [];
    this.inFlight = null;
    this.heartbeatTimer = null;
    this.startupTimer = null;

    this.lastSuccessMs = 0;
    this.lastAttemptMs = 0;
    this.lastManualMs = 0;
    this.lastCheckMs = 0;
    this.lastPolledFingerprint = null;
    this.lastStatus = "never"; // "ok" | "offline" | "error" | "missing_cli" | "auth" | "rate_limited" | "never"
    this.lastErrorText = null;
    this.lastSkipReason = null; // "no_activity" | "manual_mode" | "backoff" | null
    this.skippedIdleCount = 0;
    this.consecutiveErrors = 0;
    this.totalPollsSession = 0;
  }

  async ensureLoaded() {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const text = await fsp.readFile(this.historyPath, "utf8");
      const cutoff = Date.now() - MAX_HISTORY_DAYS * 24 * 3600_000;
      const rows = [];
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const obj = JSON.parse(trimmed);
          if (obj && Number.isFinite(obj.tsMs) && Array.isArray(obj.groups) && obj.tsMs >= cutoff) {
            rows.push(obj);
          }
        } catch {
          // ignore malformed line
        }
      }
      rows.sort((a, b) => a.tsMs - b.tsMs);
      this.history = rows.slice(-MAX_MEMORY_POINTS);
      if (this.history.length > 0) {
        const last = this.history[this.history.length - 1];
        this.lastSuccessMs = last.tsMs;
        this.lastStatus = "ok";
      }
    } catch {
      this.history = [];
    }
  }

  getLatest() {
    return this.history.length > 0 ? this.history[this.history.length - 1] : null;
  }

  getHistory() {
    return this.history;
  }

  hasPendingResetDue(nowMs) {
    const latest = this.getLatest();
    if (!latest) return true;
    for (const g of latest.groups || []) {
      for (const b of g.buckets || []) {
        if (!b.resetTime) continue;
        const resetMs = Date.parse(b.resetTime);
        if (!Number.isFinite(resetMs) || resetMs < MIN_VALID_RESET_MS) continue;
        // Only treat reset as due if bucket had consumed quota and 15s grace elapsed since reset
        if (b.remaining < 0.995 && nowMs >= resetMs + 15_000 && this.lastSuccessMs < resetMs + 15_000) {
          return true;
        }
      }
    }
    return false;
  }

  getEffectiveIntervalMs(settings) {
    const baseMs = Math.max(2, Number(settings.pollIntervalMin) || 10) * 60_000;
    if (this.consecutiveErrors <= 0) return baseMs;
    const mult = Math.pow(2, Math.min(this.consecutiveErrors, 3));
    return Math.min(MAX_BACKOFF_MS, baseMs * mult);
  }

  async appendSnapshot(snap) {
    await fsp.mkdir(this.dataDir, { recursive: true });
    await fsp.appendFile(this.historyPath, JSON.stringify(snap) + "\n", "utf8");
    this.history.push(snap);
    if (this.history.length > MAX_MEMORY_POINTS) {
      this.history.splice(0, this.history.length - MAX_MEMORY_POINTS);
    }
  }

  async pollNow({ reason = "manual", force = false } = {}) {
    await this.ensureLoaded();
    const nowMs = Date.now();

    if (reason === "manual" && !force && this.lastManualMs > 0) {
      const elapsed = nowMs - this.lastManualMs;
      if (elapsed < MANUAL_COOLDOWN_MS) {
        const cooldownRemainingSec = Math.ceil((MANUAL_COOLDOWN_MS - elapsed) / 1000);
        return {
          ok: false,
          throttled: true,
          cooldownRemainingSec,
          snapshot: this.getLatest(),
        };
      }
    }

    if (this.inFlight) {
      return await this.inFlight;
    }

    const run = async () => {
      this.lastAttemptMs = Date.now();
      this.lastCheckMs = this.lastAttemptMs;
      if (reason === "manual") {
        this.lastManualMs = this.lastAttemptMs;
      }

      try {
        let rawStdout;
        if (process.env.AGY_MOCK_USAGE_JSON) {
          rawStdout = process.env.AGY_MOCK_USAGE_JSON;
        } else {
          rawStdout = await execAgyUsage(this.agyBin);
        }

        const snap = parseAgyUsageJson(rawStdout);
        snap.reason = reason;
        await this.appendSnapshot(snap);

        // Record transcript fingerprint right after successful poll for smart mode
        try {
          const fp = await this.transcriptScanner.getActivityFingerprint();
          this.lastPolledFingerprint = fp.key;
        } catch {
          // non-fatal
        }

        this.lastSuccessMs = snap.tsMs;
        this.lastStatus = "ok";
        this.lastErrorText = null;
        this.lastSkipReason = null;
        this.consecutiveErrors = 0;
        this.totalPollsSession++;

        return { ok: true, throttled: false, snapshot: snap };
      } catch (err) {
        const classified = classifyError(err);
        this.consecutiveErrors++;
        this.lastStatus = classified.kind;
        this.lastErrorText = classified.short;
        return {
          ok: false,
          throttled: false,
          errorKind: classified.kind,
          error: classified.short,
          snapshot: this.getLatest(),
        };
      } finally {
        this.inFlight = null;
      }
    };

    this.inFlight = run();
    return await this.inFlight;
  }

  async evaluateTick({ isStartup = false } = {}) {
    await this.ensureLoaded();
    if (process.env.AGY_DISABLE_AUTO_POLL === "1") return;
    if (this.inFlight) return;

    const settings = await this.settingsStore.load();
    const nowMs = Date.now();

    if (settings.pollMode === "manual") {
      this.lastSkipReason = "manual_mode";
      return;
    }

    const effectiveIntervalMs = this.getEffectiveIntervalMs(settings);
    const referenceMs = Math.max(this.lastAttemptMs, this.lastSuccessMs);
    const hasLatest = Boolean(this.getLatest());

    // Respect interval (including backoff after errors), unless no snapshot exists yet on startup
    if (hasLatest && nowMs - referenceMs < effectiveIntervalMs) {
      return;
    }

    this.lastCheckMs = nowMs;

    if (settings.pollMode === "fixed") {
      await this.pollNow({ reason: isStartup ? "startup" : "fixed" });
      return;
    }

    // Smart mode: check transcript activity OR passed reset_time OR missing initial snapshot
    let fp = null;
    try {
      fp = await this.transcriptScanner.getActivityFingerprint();
    } catch {
      fp = null;
    }

    const resetDue = this.hasPendingResetDue(nowMs);
    const hasNewTranscriptActivity =
      fp !== null &&
      ((this.lastPolledFingerprint !== null && fp.key !== this.lastPolledFingerprint) ||
        (this.lastPolledFingerprint === null && this.lastSuccessMs > 0 && fp.maxMtimeMs > this.lastSuccessMs));

    const shouldPoll = !hasLatest || resetDue || hasNewTranscriptActivity || (isStartup && nowMs - this.lastSuccessMs >= effectiveIntervalMs);

    if (!shouldPoll) {
      if (fp && this.lastPolledFingerprint === null) {
        this.lastPolledFingerprint = fp.key;
      }
      this.lastSkipReason = "no_activity";
      this.skippedIdleCount++;
      return;
    }

    await this.pollNow({ reason: isStartup ? "startup" : resetDue ? "reset" : "smart" });
  }

  startBackgroundLoop() {
    if (process.env.AGY_DISABLE_AUTO_POLL === "1") return;
    if (this.heartbeatTimer) return;

    this.startupTimer = setTimeout(() => {
      this.evaluateTick({ isStartup: true }).catch(() => {});
    }, 1_500);
    this.startupTimer.unref?.();

    this.heartbeatTimer = setInterval(() => {
      this.evaluateTick({ isStartup: false }).catch(() => {});
    }, HEARTBEAT_MS);
    this.heartbeatTimer.unref?.();
  }

  stop() {
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  getStatusMeta(settings) {
    const nowMs = Date.now();
    const effectiveIntervalMs = this.getEffectiveIntervalMs(settings);
    const latest = this.getLatest();
    const ageSec = latest ? Math.max(0, Math.round((nowMs - latest.tsMs) / 1000)) : null;
    const cooldownLeft =
      this.lastManualMs > 0
        ? Math.max(0, Math.ceil((MANUAL_COOLDOWN_MS - (nowMs - this.lastManualMs)) / 1000))
        : 0;

    return {
      status: this.lastStatus,
      inFlight: Boolean(this.inFlight),
      agyBin: this.agyBin,
      lastSuccessAt: this.lastSuccessMs ? new Date(this.lastSuccessMs).toISOString() : null,
      lastAttemptAt: this.lastAttemptMs ? new Date(this.lastAttemptMs).toISOString() : null,
      lastCheckAt: this.lastCheckMs ? new Date(this.lastCheckMs).toISOString() : null,
      ageSec,
      errorText: this.lastErrorText,
      skipReason: this.lastSkipReason,
      skippedIdleCount: this.skippedIdleCount,
      consecutiveErrors: this.consecutiveErrors,
      effectiveIntervalMin: Math.round(effectiveIntervalMs / 60_000),
      totalPollsSession: this.totalPollsSession,
      historyPointsCount: this.history.length,
      cooldownRemainingSec: cooldownLeft,
    };
  }
}
