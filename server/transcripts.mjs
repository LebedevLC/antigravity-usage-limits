import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import readline from "node:readline";
import { classifyModel } from "./pricing.mjs";

const SENDER_UUID_RE = /\bsender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i;
const BRAIN_UUID_RE = /\bbrain\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i;
const HOME_DIR = os.homedir();
const WORKSPACE_PATH_RE = new RegExp(
  HOME_DIR.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") +
    "/(?:Desktop|Documents|Developer|Repos|Code|Work)/(?:(Projects)/(?:Apps/)?([^/\"\\\\\\s]+)|([^/\"\\\\\\s]+)(?:/([^/\"\\\\\\s]+))?)",
  "g"
);
const IGNORED_DIRS = new Set([".DS_Store", ".agents", ".claude", "docs", "Journal", "scratch", "tmp"]);

export function getBrainDir() {
  if (process.env.ANTIGRAVITY_BRAIN_DIR && process.env.ANTIGRAVITY_BRAIN_DIR.trim()) {
    return process.env.ANTIGRAVITY_BRAIN_DIR.trim();
  }
  return path.join(os.homedir(), ".gemini", "antigravity", "brain");
}

function detectProjectFromText(text, counts) {
  if (!text) return;
  WORKSPACE_PATH_RE.lastIndex = 0;
  let m;
  while ((m = WORKSPACE_PATH_RE.exec(text)) !== null) {
    let label = null;
    if (m[1] === "Projects" && m[2] && !IGNORED_DIRS.has(m[2])) {
      label = m[2];
    } else if (m[3] && !IGNORED_DIRS.has(m[3])) {
      if (m[3] === "WF" && m[4] && /^\d{4}$/.test(m[4])) {
        label = `WF/${m[4]}`;
      } else {
        label = m[3];
      }
    }
    if (label && label.length <= 36) {
      counts.set(label, (counts.get(label) || 0) + 1);
    }
  }
}

function pickTopProject(counts) {
  if (!counts || counts.size === 0) return "Без проекта";
  const entries = Array.from(counts.entries()).sort((a, b) => b[1] - a[1]);
  const specificWf = entries.find(([k]) => /^WF\/\d{4}$/.test(k));
  if (specificWf && entries[0][0] === "WF") return specificWf[0];
  return entries[0][0];
}

function cleanTitle(raw) {
  if (!raw || typeof raw !== "string") return "";
  let s = raw
    .replace(/<\/?USER_REQUEST>/gi, " ")
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (s.startsWith('"') && s.length > 2) s = s.slice(1).trim();
  if (s.length > 90) s = s.slice(0, 89).trimEnd() + "…";
  return s;
}

function toNum(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

async function parseTranscriptUsage(cid, filePath, stat) {
  const rl = readline.createInterface({
    input: fs.createReadStream(filePath, { encoding: "utf8" }),
    crlfDelay: Infinity,
  });

  let title = "";
  let systemHint = "";
  let isSubagent = false;
  let parentId = null;
  let lastModel = null;
  let lastTsMs = stat.mtimeMs;
  let lineIndex = 0;
  const projectCounts = new Map();
  const events = [];

  try {
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      lineIndex++;

      if (lineIndex <= 100 && trimmed.includes(HOME_DIR)) {
        detectProjectFromText(trimmed, projectCounts);
      }

      // Fast pre-filter: only JSON.parse lines we care about after opening lines
      if (
        lineIndex > 10 &&
        !trimmed.includes('"PLANNER_RESPONSE"') &&
        !(title === "" && trimmed.includes('"USER_INPUT"'))
      ) {
        continue;
      }

      let obj;
      try {
        obj = JSON.parse(trimmed);
      } catch {
        continue;
      }

      const type = obj.type || null;

      if (lineIndex <= 8 && !parentId && (type === "SYSTEM_MESSAGE" || type === "USER_INPUT")) {
        const contentStr = typeof obj.content === "string" ? obj.content : "";
        if (contentStr) {
          const senderMatch = SENDER_UUID_RE.exec(contentStr);
          if (senderMatch && senderMatch[1].toLowerCase() !== cid.toLowerCase()) {
            parentId = senderMatch[1].toLowerCase();
            isSubagent = true;
          } else {
            const brainMatch = BRAIN_UUID_RE.exec(contentStr);
            if (brainMatch && brainMatch[1].toLowerCase() !== cid.toLowerCase()) {
              parentId = brainMatch[1].toLowerCase();
              isSubagent = true;
            }
          }
          if (!systemHint && type === "SYSTEM_MESSAGE") {
            const roleLine = contentStr.match(/Role:\s*([^\n]+)/i);
            if (roleLine) systemHint = roleLine[1].trim().slice(0, 72);
          }
        }
      }

      if (type === "USER_INPUT" && !title && typeof obj.content === "string") {
        title = cleanTitle(obj.content);
        continue;
      }

      if (type === "PLANNER_RESPONSE" && obj.status === "DONE") {
        const inTok = toNum(obj.input_tokens);
        const cacheTok = toNum(obj.cache_read_tokens);
        const outTok = toNum(obj.output_tokens);
        if (inTok === 0 && cacheTok === 0 && outTok === 0) continue;

        const tsMs = obj.created_at ? Date.parse(obj.created_at) : NaN;
        const finalTsMs = Number.isFinite(tsMs) ? tsMs : stat.mtimeMs;
        if (finalTsMs > lastTsMs) lastTsMs = finalTsMs;

        const modelInfo = classifyModel(obj.model);
        lastModel = modelInfo;

        events.push({
          tsMs: finalTsMs,
          modelRaw: modelInfo.raw,
          priceKey: modelInfo.priceKey,
          pool: modelInfo.pool,
          inTok,
          cacheTok,
          outTok,
        });
      }
    }
  } finally {
    rl.close();
  }

  return {
    id: cid,
    title: title || systemHint || `Чат ${cid.slice(0, 8)}`,
    project: pickTopProject(projectCounts),
    isSubagent,
    parentId,
    model: lastModel || classifyModel(null),
    updatedAt: new Date(lastTsMs).toISOString(),
    updatedMs: lastTsMs,
    mtimeMs: stat.mtimeMs,
    sizeBytes: stat.size,
    events,
  };
}

export class UsageTranscriptScanner {
  constructor(brainDir = getBrainDir()) {
    this.brainDir = brainDir;
    /** @type {Map<string, { mtimeMs: number, size: number, data: any }>} */
    this.cache = new Map();
  }

  async listCandidates() {
    let entries;
    try {
      entries = await fsp.readdir(this.brainDir, { withFileTypes: true });
    } catch {
      return [];
    }
    const candidates = [];
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
      const cid = ent.name;
      const filePath = path.join(this.brainDir, cid, ".system_generated", "logs", "transcript.jsonl");
      candidates.push({ cid, filePath });
    }
    return candidates;
  }

  /**
   * Very cheap stat-only fingerprint used by Smart Polling to decide
   * whether any conversation had new activity since the last CLI quota check.
   */
  async getActivityFingerprint() {
    const candidates = await this.listCandidates();
    let maxMtimeMs = 0;
    let totalBytes = 0;
    let fileCount = 0;

    const BATCH = 24;
    for (let i = 0; i < candidates.length; i += BATCH) {
      const slice = candidates.slice(i, i + BATCH);
      const stats = await Promise.all(
        slice.map(async ({ filePath }) => {
          try {
            const st = await fsp.stat(filePath);
            return st.isFile() ? st : null;
          } catch {
            return null;
          }
        })
      );
      for (const st of stats) {
        if (!st || st.size === 0) continue;
        fileCount++;
        totalBytes += st.size;
        if (st.mtimeMs > maxMtimeMs) maxMtimeMs = st.mtimeMs;
      }
    }

    const key = `${fileCount}:${totalBytes}:${Math.floor(maxMtimeMs)}`;
    return { key, fileCount, totalBytes, maxMtimeMs };
  }

  async scanAll() {
    const candidates = await this.listCandidates();
    const seenIds = new Set();
    const results = [];

    const BATCH = 16;
    for (let i = 0; i < candidates.length; i += BATCH) {
      const slice = candidates.slice(i, i + BATCH);
      const batchRes = await Promise.all(
        slice.map(async ({ cid, filePath }) => {
          let st;
          try {
            st = await fsp.stat(filePath);
          } catch {
            return null;
          }
          if (!st.isFile() || st.size === 0) return null;
          seenIds.add(cid);

          const cached = this.cache.get(cid);
          if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
            return cached.data;
          }

          try {
            const parsed = await parseTranscriptUsage(cid, filePath, st);
            this.cache.set(cid, { mtimeMs: st.mtimeMs, size: st.size, data: parsed });
            return parsed;
          } catch {
            return null;
          }
        })
      );
      for (const item of batchRes) {
        if (item) results.push(item);
      }
    }

    for (const cid of this.cache.keys()) {
      if (!seenIds.has(cid)) this.cache.delete(cid);
    }

    // Inherit parent's project for subagents with "Без проекта"
    const byId = new Map(results.map((r) => [r.id.toLowerCase(), r]));
    for (const item of results) {
      if (item.isSubagent && item.project === "Без проекта" && item.parentId) {
        const parent = byId.get(item.parentId);
        if (parent && parent.project && parent.project !== "Без проекта") {
          item.project = parent.project;
        }
      }
    }

    results.sort((a, b) => b.updatedMs - a.updatedMs);
    return results;
  }
}
