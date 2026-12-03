import { getEffectivePricingTable, calcStepCost } from "./pricing.mjs";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const FIVE_HOURS_MS = 5 * HOUR_MS;
const GAP_THRESHOLD_MS = 35 * 60_000;

const RU_WEEKDAYS = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];
const RU_MONTHS_SHORT = ["янв", "фев", "мар", "апр", "май", "июн", "июл", "авг", "сен", "окт", "ноя", "дек"];

function pad2(n) {
  return n < 10 ? `0${n}` : String(n);
}

function localDateKey(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function localDateLabel(dateKey) {
  const parts = dateKey.split("-").map(Number);
  if (parts.length !== 3) return dateKey;
  return `${parts[2]} ${RU_MONTHS_SHORT[parts[1] - 1] || ""}`.trim();
}

function localWeekdayIdx(ms) {
  // 0 = Mon .. 6 = Sun
  const day = new Date(ms).getDay();
  return (day + 6) % 7;
}

function startOfLocalDayMs(ms) {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function startOfLocalHourMs(ms) {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours()).getTime();
}

function startOfLocalWeekMs(ms) {
  const dayStart = startOfLocalDayMs(ms);
  const wd = localWeekdayIdx(dayStart);
  const d = new Date(dayStart);
  d.setDate(d.getDate() - wd);
  return d.getTime();
}

function roundUsd(n) {
  return Number((Number(n) || 0).toFixed(4));
}

function roundPct(n) {
  return Number((Number(n) || 0).toFixed(1));
}

function makeTotals() {
  return {
    usd: 0,
    withoutCacheUsd: 0,
    cacheSavingsUsd: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    steps: 0,
    geminiUsd: 0,
    thirdPartyUsd: 0,
    otherUsd: 0,
    geminiTokens: 0,
    thirdPartyTokens: 0,
  };
}

function addEventToTotals(t, ev) {
  t.usd += ev.actualUsd;
  t.withoutCacheUsd += ev.withoutCacheUsd;
  t.cacheSavingsUsd += ev.cacheSavingsUsd;
  t.inputTokens += ev.inTok;
  t.cacheReadTokens += ev.cacheTok;
  t.outputTokens += ev.outTok;
  t.totalTokens += ev.totalTok;
  t.steps += 1;
  if (ev.pool === "gemini") {
    t.geminiUsd += ev.actualUsd;
    t.geminiTokens += ev.totalTok;
  } else if (ev.pool === "3p") {
    t.thirdPartyUsd += ev.actualUsd;
    t.thirdPartyTokens += ev.totalTok;
  } else {
    t.otherUsd += ev.actualUsd;
  }
}

function finalizeTotals(t) {
  const totalIn = t.inputTokens + t.cacheReadTokens;
  return {
    usd: roundUsd(t.usd),
    withoutCacheUsd: roundUsd(t.withoutCacheUsd),
    cacheSavingsUsd: roundUsd(t.cacheSavingsUsd),
    inputTokens: t.inputTokens,
    cacheReadTokens: t.cacheReadTokens,
    outputTokens: t.outputTokens,
    totalTokens: t.totalTokens,
    steps: t.steps,
    cacheHitPct: totalIn > 0 ? roundPct((t.cacheReadTokens / totalIn) * 100) : 0,
    geminiUsd: roundUsd(t.geminiUsd),
    thirdPartyUsd: roundUsd(t.thirdPartyUsd),
    otherUsd: roundUsd(t.otherUsd),
    geminiTokens: t.geminiTokens,
    thirdPartyTokens: t.thirdPartyTokens,
  };
}

function extractBucketMap(snap) {
  const map = new Map();
  if (!snap || !Array.isArray(snap.groups)) return map;
  for (const g of snap.groups) {
    for (const b of g.buckets || []) {
      map.set(b.id, {
        ...b,
        groupId: g.id,
        groupName: g.name,
      });
    }
  }
  return map;
}

function computeQuotaAnalytics(quotaHistory, allEvents, settings, nowMs) {
  const latest = quotaHistory.length > 0 ? quotaHistory[quotaHistory.length - 1] : null;
  const latestBuckets = extractBucketMap(latest);

  // 1. Burn rate per bucket from recent drops in same reset window
  const burnByBucket = {};
  const calibrationByBucket = {};

  const bucketIds = ["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"];
  for (const id of latestBuckets.keys()) {
    if (!bucketIds.includes(id)) bucketIds.push(id);
  }

  // Sort events once by tsMs for binary search interval sums
  const sortedEvents = allEvents.slice().sort((a, b) => a.tsMs - b.tsMs);

  function sumPoolUsdInInterval(pool, startMs, endMs) {
    // Binary search first event with tsMs > startMs
    let lo = 0;
    let hi = sortedEvents.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (sortedEvents[mid].tsMs <= startMs) lo = mid + 1;
      else hi = mid;
    }
    let sum = 0;
    for (let i = lo; i < sortedEvents.length; i++) {
      const ev = sortedEvents[i];
      if (ev.tsMs > endMs) break;
      if (ev.pool === pool) sum += ev.actualUsd;
    }
    return sum;
  }

  for (const bucketId of bucketIds) {
    const pool = bucketId.startsWith("gemini") ? "gemini" : bucketId.startsWith("3p") ? "3p" : "other";
    const curB = latestBuckets.get(bucketId) || null;
    const curResetMs = curB?.resetTime ? Date.parse(curB.resetTime) : null;

    // Collect recent points for burn rate in the current window (last 6h for 5h bucket, last 72h for weekly)
    const lookbackMs = bucketId.endsWith("5h") ? 6 * HOUR_MS : 72 * HOUR_MS;
    const minBurnTs = nowMs - lookbackMs;

    let burnDropFrac = 0;
    let burnDurHours = 0;
    let calSumFrac = 0;
    let calSumUsd = 0;
    let calSamples = 0;

    for (let i = 1; i < quotaHistory.length; i++) {
      const prevSnap = quotaHistory[i - 1];
      const currSnap = quotaHistory[i];
      const dtMs = currSnap.tsMs - prevSnap.tsMs;
      if (dtMs <= 0 || dtMs > 24 * HOUR_MS) continue;

      const prevB = extractBucketMap(prevSnap).get(bucketId);
      const currB = extractBucketMap(currSnap).get(bucketId);
      if (!prevB || !currB) continue;

      // Detect reset / window rollover
      const pReset = prevB.resetTime ? Date.parse(prevB.resetTime) : null;
      const cReset = currB.resetTime ? Date.parse(currB.resetTime) : null;
      const resetChanged =
        pReset && cReset && Math.abs(cReset - pReset) > 5 * 60_000;
      if (resetChanged || currB.remaining > prevB.remaining + 0.001) continue;

      const deltaFrac = prevB.remaining - currB.remaining;

      // Calibration sample (any valid non-reset drop >= 0.2%)
      if (deltaFrac >= 0.002) {
        const intervalUsd = sumPoolUsdInInterval(pool, prevSnap.tsMs, currSnap.tsMs);
        if (intervalUsd > 0.0001) {
          calSumFrac += deltaFrac;
          calSumUsd += intervalUsd;
          calSamples++;
        }
      }

      // Burn rate inside current window & lookback
      const sameCurrentWindow =
        !curResetMs || !cReset || Math.abs(cReset - curResetMs) <= 5 * 60_000;
      if (currSnap.tsMs >= minBurnTs && sameCurrentWindow && dtMs <= 4 * HOUR_MS) {
        burnDropFrac += Math.max(0, deltaFrac);
        burnDurHours += dtMs / HOUR_MS;
      }
    }

    const pctPerHour = burnDurHours >= 0.05 && burnDropFrac > 0.0005
      ? Number(((burnDropFrac * 100) / burnDurHours).toFixed(2))
      : null;

    let hoursToEmpty = null;
    let hitsLimitBeforeReset = false;
    if (pctPerHour && pctPerHour > 0.05 && curB) {
      hoursToEmpty = Number(((curB.remaining * 100) / pctPerHour).toFixed(1));
      if (curResetMs && curResetMs > nowMs) {
        const hoursToReset = (curResetMs - nowMs) / HOUR_MS;
        hitsLimitBeforeReset = hoursToEmpty < hoursToReset;
      }
    }

    burnByBucket[bucketId] = {
      pctPerHour,
      hoursToEmpty,
      hitsLimitBeforeReset,
    };

    if (calSamples > 0 && calSumFrac >= 0.002) {
      const usdPer100Pct = calSumUsd / calSumFrac;
      const confidence =
        calSamples >= 8 && calSumFrac >= 0.12
          ? "high"
          : calSamples >= 3 && calSumFrac >= 0.03
            ? "medium"
            : "low";
      calibrationByBucket[bucketId] = {
        usdPer100Pct: roundUsd(usdPer100Pct),
        usdPer1Pct: roundUsd(usdPer100Pct / 100),
        estimatedRemainingUsd: curB ? roundUsd(usdPer100Pct * curB.remaining) : null,
        estimatedUsedUsd: curB ? roundUsd(usdPer100Pct * (1 - curB.remaining)) : null,
        sampleCount: calSamples,
        observedDropPct: roundPct(calSumFrac * 100),
        confidence,
      };
    } else {
      calibrationByBucket[bucketId] = {
        usdPer100Pct: null,
        usdPer1Pct: null,
        estimatedRemainingUsd: null,
        estimatedUsedUsd: null,
        sampleCount: 0,
        observedDropPct: 0,
        confidence: "none",
      };
    }
  }

  // 2. Build chart series for requested quotaChartRange
  const chartRange = settings.quotaChartRange || "7d";
  const RANGE_MS = {
    "12h": 12 * HOUR_MS,
    "24h": 24 * HOUR_MS,
    "3d": 3 * DAY_MS,
    "7d": 7 * DAY_MS,
    "30d": 30 * DAY_MS,
  };
  const rangeMs = chartRange === "all" ? Infinity : RANGE_MS[chartRange] || 7 * DAY_MS;
  const minChartTs = Number.isFinite(rangeMs) ? nowMs - rangeMs : -Infinity;

  const filtered = quotaHistory.filter((s) => s.tsMs >= minChartTs);
  const rawPoints = filtered.map((snap, idx) => {
    const bMap = extractBucketMap(snap);
    const prev = idx > 0 ? filtered[idx - 1] : null;
    const prevMap = prev ? extractBucketMap(prev) : null;
    const dtMs = prev ? snap.tsMs - prev.tsMs : 0;

    const g5 = bMap.get("gemini-5h")?.remaining ?? null;
    const gw = bMap.get("gemini-weekly")?.remaining ?? null;
    const t5 = bMap.get("3p-5h")?.remaining ?? null;
    const tw = bMap.get("3p-weekly")?.remaining ?? null;

    let isReset = false;
    if (prevMap) {
      for (const key of ["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"]) {
        const curV = bMap.get(key)?.remaining;
        const prevV = prevMap.get(key)?.remaining;
        if (typeof curV === "number" && typeof prevV === "number" && curV - prevV > 0.02) {
          isReset = true;
          break;
        }
      }
    }

    return {
      ts: snap.ts,
      tsMs: snap.tsMs,
      g5: g5 !== null ? roundPct(g5 * 100) : null,
      gw: gw !== null ? roundPct(gw * 100) : null,
      t5: t5 !== null ? roundPct(t5 * 100) : null,
      tw: tw !== null ? roundPct(tw * 100) : null,
      gap: prev ? dtMs > GAP_THRESHOLD_MS : false,
      reset: isReset,
    };
  });

  // Downsample preserving first, last, resets and gap edges (large charts get more detail)
  const maxPoints = settings.chartPrefs?.quota?.size === "large" ? 600 : 320;
  const series = downsampleQuotaSeries(rawPoints, maxPoints);

  // Enrich current groups/buckets with burn rate & calibration
  const currentGroups = latest
    ? (latest.groups || []).map((g) => ({
        id: g.id,
        name: g.name,
        description: g.description,
        buckets: (g.buckets || []).map((b) => {
          const resetMs = b.resetTime ? Date.parse(b.resetTime) : null;
          const resetInSec =
            resetMs && Number.isFinite(resetMs) ? Math.max(0, Math.round((resetMs - nowMs) / 1000)) : null;
          return {
            ...b,
            remainingPct: roundPct(b.remaining * 100),
            usedPct: roundPct((1 - b.remaining) * 100),
            resetInSec,
            burn: burnByBucket[b.id] || { pctPerHour: null, hoursToEmpty: null, hitsLimitBeforeReset: false },
            calibration: calibrationByBucket[b.id] || { confidence: "none", sampleCount: 0 },
          };
        }),
      }))
    : [];

  return {
    hasData: Boolean(latest),
    latestAt: latest?.ts || null,
    description: latest?.description || "",
    groups: currentGroups,
    chartRange,
    rangeStartMs: Number.isFinite(minChartTs) ? minChartTs : series[0]?.tsMs ?? null,
    generatedAtMs: nowMs,
    rawPointCount: rawPoints.length,
    series,
    calibration: calibrationByBucket,
  };
}

function downsampleQuotaSeries(points, maxPoints) {
  if (points.length <= maxPoints) return points;
  const keep = new Set([0, points.length - 1]);
  for (let i = 0; i < points.length; i++) {
    if (points[i].reset || points[i].gap) {
      keep.add(i);
      if (i > 0) keep.add(i - 1);
    }
  }
  const remaining = Math.max(2, maxPoints - keep.size);
  const step = (points.length - 1) / remaining;
  for (let k = 0; k < remaining; k++) {
    keep.add(Math.min(points.length - 1, Math.round(k * step)));
  }
  return Array.from(keep)
    .sort((a, b) => a - b)
    .map((idx) => points[idx]);
}

export function buildUsageSnapshot({
  transcripts,
  quotaHistory,
  pollMeta,
  settings,
  nowMs = Date.now(),
}) {
  const pricingTable = getEffectivePricingTable(settings.customPrices);
  const rangeDays = Number(settings.rangeDays ?? 14);
  const poolFilter = settings.poolFilter || "all";

  const todayStartMs = startOfLocalDayMs(nowMs);
  const last5hCutoff = nowMs - FIVE_HOURS_MS;
  const last7dCutoff = todayStartMs - 6 * DAY_MS; // today + 6 previous days = 7 calendar days
  const periodCutoff = rangeDays > 0 ? todayStartMs - (rangeDays - 1) * DAY_MS : 0;

  // Flatten all priced events
  const allEvents = [];
  const chatStats = [];

  for (const tr of transcripts) {
    let chatPeriodUsd = 0;
    let chatPeriodTokens = 0;
    let chatPeriodSteps = 0;
    let chatAllUsd = 0;

    for (const ev of tr.events || []) {
      const priceEntry = pricingTable[ev.priceKey] || pricingTable.unknown;
      const cost = calcStepCost(ev.inTok, ev.cacheTok, ev.outTok, priceEntry);
      const totalTok = ev.inTok + ev.cacheTok + ev.outTok;
      const enriched = {
        tsMs: ev.tsMs,
        chatId: tr.id,
        project: tr.project || "Без проекта",
        isSubagent: tr.isSubagent,
        modelRaw: ev.modelRaw,
        priceKey: ev.priceKey,
        pool: ev.pool,
        inTok: ev.inTok,
        cacheTok: ev.cacheTok,
        outTok: ev.outTok,
        totalTok,
        actualUsd: cost.actualUsd,
        withoutCacheUsd: cost.withoutCacheUsd,
        cacheSavingsUsd: cost.cacheSavingsUsd,
      };
      allEvents.push(enriched);
      chatAllUsd += cost.actualUsd;

      const matchesPool = poolFilter === "all" || ev.pool === poolFilter;
      if (matchesPool && ev.tsMs >= periodCutoff) {
        chatPeriodUsd += cost.actualUsd;
        chatPeriodTokens += totalTok;
        chatPeriodSteps++;
      }
    }

    if (chatPeriodSteps > 0) {
      chatStats.push({
        id: tr.id,
        title: tr.title,
        project: tr.project || "Без проекта",
        isSubagent: tr.isSubagent,
        modelShort: tr.model?.shortName || "Unknown",
        pool: tr.model?.pool || "other",
        usd: roundUsd(chatPeriodUsd),
        tokens: chatPeriodTokens,
        steps: chatPeriodSteps,
        updatedAt: tr.updatedAt,
        allTimeUsd: roundUsd(chatAllUsd),
      });
    }
  }

  // Filter events for user-selected pool (used for main charts/breakdowns),
  // while KPIs keep full visibility and pool breakdowns.
  const poolEvents =
    poolFilter === "all" ? allEvents : allEvents.filter((e) => e.pool === poolFilter);

  const last5hTotals = makeTotals();
  const todayTotals = makeTotals();
  const last7dTotals = makeTotals();
  const periodTotals = makeTotals();
  const allTimeTotals = makeTotals();

  const dailyMap = new Map();
  const weeklyMap = new Map();
  const hourlyMap = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    label: `${pad2(hour)}:00`,
    usd: 0,
    tokens: 0,
    steps: 0,
    activeDays: new Set(),
  }));
  const weekdayMap = Array.from({ length: 7 }, (_, wd) => ({
    weekday: wd,
    label: RU_WEEKDAYS[wd],
    isWeekend: wd >= 5,
    usd: 0,
    tokens: 0,
    steps: 0,
    activeDates: new Set(),
  }));
  // 7x24 heatmap
  const heatmap = Array.from({ length: 7 }, (_, wd) =>
    Array.from({ length: 24 }, (_, hr) => ({
      wd,
      hr,
      usd: 0,
      tokens: 0,
      steps: 0,
      activeDates: new Set(),
    }))
  );

  const modelMap = new Map();
  const projectMap = new Map();
  let subagentPeriodUsd = 0;
  let subagentPeriodTokens = 0;
  let subagentPeriodSteps = 0;

  // 48h rolling 5h window timeline (need 53 hourly buckets ending at current local hour)
  const currentHourStartMs = startOfLocalHourMs(nowMs);
  const timelineHours = 48;
  const lookbackHours = timelineHours + 5;
  const earliestTimelineHourMs = currentHourStartMs - (lookbackHours - 1) * HOUR_MS;
  const hourlyTimelineBuckets = Array.from({ length: lookbackHours }, (_, idx) => ({
    hourStartMs: earliestTimelineHourMs + idx * HOUR_MS,
    usd: 0,
    tokens: 0,
    geminiUsd: 0,
    thirdPartyUsd: 0,
    steps: 0,
  }));

  let earliestEventMs = Infinity;
  const last7dActiveDates = new Set();

  for (const ev of poolEvents) {
    if (ev.tsMs < earliestEventMs) earliestEventMs = ev.tsMs;
    addEventToTotals(allTimeTotals, ev);

    if (ev.tsMs >= last5hCutoff) addEventToTotals(last5hTotals, ev);
    if (ev.tsMs >= todayStartMs) addEventToTotals(todayTotals, ev);
    if (ev.tsMs >= last7dCutoff) {
      addEventToTotals(last7dTotals, ev);
      last7dActiveDates.add(localDateKey(ev.tsMs));
    }

    // 48h rolling 5h hourly bucket
    if (ev.tsMs >= earliestTimelineHourMs && ev.tsMs < currentHourStartMs + HOUR_MS) {
      const idx = Math.floor((ev.tsMs - earliestTimelineHourMs) / HOUR_MS);
      if (idx >= 0 && idx < hourlyTimelineBuckets.length) {
        const hb = hourlyTimelineBuckets[idx];
        hb.usd += ev.actualUsd;
        hb.tokens += ev.totalTok;
        hb.steps += 1;
        if (ev.pool === "gemini") hb.geminiUsd += ev.actualUsd;
        else if (ev.pool === "3p") hb.thirdPartyUsd += ev.actualUsd;
      }
    }

    // Weekly map (keep last 12 weeks regardless of rangeDays)
    const wkStartMs = startOfLocalWeekMs(ev.tsMs);
    const wkKey = localDateKey(wkStartMs);
    let wk = weeklyMap.get(wkKey);
    if (!wk) {
      wk = {
        weekStartMs: wkStartMs,
        weekKey: wkKey,
        totals: makeTotals(),
        activeDates: new Set(),
      };
      weeklyMap.set(wkKey, wk);
    }
    addEventToTotals(wk.totals, ev);
    wk.activeDates.add(localDateKey(ev.tsMs));

    // Period-scoped analytics
    if (ev.tsMs >= periodCutoff) {
      addEventToTotals(periodTotals, ev);
      if (ev.isSubagent) {
        subagentPeriodUsd += ev.actualUsd;
        subagentPeriodTokens += ev.totalTok;
        subagentPeriodSteps += 1;
      }

      const dKey = localDateKey(ev.tsMs);
      let day = dailyMap.get(dKey);
      if (!day) {
        const wd = localWeekdayIdx(ev.tsMs);
        day = {
          date: dKey,
          label: localDateLabel(dKey),
          weekday: RU_WEEKDAYS[wd],
          weekdayIdx: wd,
          isWeekend: wd >= 5,
          totals: makeTotals(),
          modelUsd: new Map(),
        };
        dailyMap.set(dKey, day);
      }
      addEventToTotals(day.totals, ev);
      day.modelUsd.set(ev.priceKey, (day.modelUsd.get(ev.priceKey) || 0) + ev.actualUsd);

      const dObj = new Date(ev.tsMs);
      const hr = dObj.getHours();
      const wd = localWeekdayIdx(ev.tsMs);

      hourlyMap[hr].usd += ev.actualUsd;
      hourlyMap[hr].tokens += ev.totalTok;
      hourlyMap[hr].steps += 1;
      hourlyMap[hr].activeDays.add(dKey);

      weekdayMap[wd].usd += ev.actualUsd;
      weekdayMap[wd].tokens += ev.totalTok;
      weekdayMap[wd].steps += 1;
      weekdayMap[wd].activeDates.add(dKey);

      const cell = heatmap[wd][hr];
      cell.usd += ev.actualUsd;
      cell.tokens += ev.totalTok;
      cell.steps += 1;
      cell.activeDates.add(dKey);

      // By model
      let mStat = modelMap.get(ev.priceKey);
      if (!mStat) {
        const pInfo = pricingTable[ev.priceKey] || pricingTable.unknown;
        mStat = {
          priceKey: ev.priceKey,
          label: pInfo.label,
          pool: pInfo.pool,
          estimated: pInfo.estimated,
          unitPrices: { input: pInfo.input, cacheRead: pInfo.cacheRead, output: pInfo.output },
          totals: makeTotals(),
        };
        modelMap.set(ev.priceKey, mStat);
      }
      addEventToTotals(mStat.totals, ev);

      // By project
      let pStat = projectMap.get(ev.project);
      if (!pStat) {
        pStat = {
          project: ev.project,
          totals: makeTotals(),
          chatIds: new Set(),
          subagentUsd: 0,
          subagentTokens: 0,
        };
        projectMap.set(ev.project, pStat);
      }
      addEventToTotals(pStat.totals, ev);
      pStat.chatIds.add(ev.chatId);
      if (ev.isSubagent) {
        pStat.subagentUsd += ev.actualUsd;
        pStat.subagentTokens += ev.totalTok;
      }
    }
  }

  // Build continuous daily series
  const dailySeries = [];
  let startDayMs;
  if (rangeDays > 0) {
    startDayMs = periodCutoff;
  } else if (Number.isFinite(earliestEventMs)) {
    startDayMs = Math.max(startOfLocalDayMs(earliestEventMs), todayStartMs - 119 * DAY_MS);
  } else {
    startDayMs = todayStartMs - 13 * DAY_MS;
  }

  for (let cur = startDayMs; cur <= todayStartMs; cur += DAY_MS) {
    const key = localDateKey(cur);
    const existing = dailyMap.get(key);
    if (existing) {
      const fin = finalizeTotals(existing.totals);
      let topModelKey = null;
      let topModelVal = -1;
      for (const [mk, mv] of existing.modelUsd.entries()) {
        if (mv > topModelVal) {
          topModelVal = mv;
          topModelKey = mk;
        }
      }
      dailySeries.push({
        date: key,
        label: existing.label,
        weekday: existing.weekday,
        isWeekend: existing.isWeekend,
        ...fin,
        topModel: topModelKey ? pricingTable[topModelKey]?.label || topModelKey : null,
      });
    } else {
      const wd = localWeekdayIdx(cur);
      dailySeries.push({
        date: key,
        label: localDateLabel(key),
        weekday: RU_WEEKDAYS[wd],
        isWeekend: wd >= 5,
        ...finalizeTotals(makeTotals()),
        topModel: null,
      });
    }
  }

  // Build weekly series (last 8-12 calendar weeks ending with current week)
  const currentWeekStartMs = startOfLocalWeekMs(nowMs);
  const numWeeks = 8;
  const weeklySeries = [];
  for (let w = numWeeks - 1; w >= 0; w--) {
    const d = new Date(currentWeekStartMs);
    d.setDate(d.getDate() - w * 7);
    const wkStartMs = d.getTime();
    const wkEnd = new Date(wkStartMs);
    wkEnd.setDate(wkEnd.getDate() + 6);
    const wkKey = localDateKey(wkStartMs);
    const existing = weeklyMap.get(wkKey);
    const fin = existing ? finalizeTotals(existing.totals) : finalizeTotals(makeTotals());
    weeklySeries.push({
      weekKey: wkKey,
      label: `${localDateLabel(wkKey)}–${localDateLabel(localDateKey(wkEnd.getTime()))}`,
      shortLabel: localDateLabel(wkKey),
      isCurrent: w === 0,
      activeDays: existing ? existing.activeDates.size : 0,
      ...fin,
      deltaPct: null,
    });
  }
  for (let i = 1; i < weeklySeries.length; i++) {
    const prev = weeklySeries[i - 1].usd;
    const cur = weeklySeries[i].usd;
    if (prev > 0.01) {
      weeklySeries[i].deltaPct = Math.round(((cur - prev) / prev) * 100);
    }
  }

  // Build rolling 5h series over last 48 hours
  const rolling5hSeries = [];
  let rolling5hPeakUsd = 0;
  let rolling5hPeakTokens = 0;
  let rolling5hPeakAt = null;

  for (let i = 5; i < hourlyTimelineBuckets.length; i++) {
    const cur = hourlyTimelineBuckets[i];
    let rUsd = 0;
    let rTok = 0;
    let rGem = 0;
    let r3p = 0;
    for (let k = i - 4; k <= i; k++) {
      const b = hourlyTimelineBuckets[k];
      rUsd += b.usd;
      rTok += b.tokens;
      rGem += b.geminiUsd;
      r3p += b.thirdPartyUsd;
    }
    const d = new Date(cur.hourStartMs);
    const label = `${pad2(d.getHours())}:00`;
    const dateShort = localDateLabel(localDateKey(cur.hourStartMs));
    if (rUsd > rolling5hPeakUsd) {
      rolling5hPeakUsd = rUsd;
      rolling5hPeakTokens = rTok;
      rolling5hPeakAt = `${dateShort} ${label}`;
    }
    rolling5hSeries.push({
      ts: d.toISOString(),
      hourStartMs: cur.hourStartMs,
      label,
      dateShort,
      hourUsd: roundUsd(cur.usd),
      hourTokens: cur.tokens,
      rolling5hUsd: roundUsd(rUsd),
      rolling5hTokens: rTok,
      rolling5hGeminiUsd: roundUsd(rGem),
      rolling5h3pUsd: roundUsd(r3p),
      steps: cur.steps,
    });
  }

  // Finalize hourly, weekday, heatmap
  const hourlyProfile = hourlyMap.map((h) => ({
    hour: h.hour,
    label: h.label,
    usd: roundUsd(h.usd),
    tokens: h.tokens,
    steps: h.steps,
    activeDays: h.activeDays.size,
    avgUsd: h.activeDays.size > 0 ? roundUsd(h.usd / h.activeDays.size) : 0,
  }));

  const weekdayProfile = weekdayMap.map((w) => ({
    weekday: w.weekday,
    label: w.label,
    isWeekend: w.isWeekend,
    usd: roundUsd(w.usd),
    tokens: w.tokens,
    steps: w.steps,
    activeDays: w.activeDates.size,
    avgUsd: w.activeDates.size > 0 ? roundUsd(w.usd / w.activeDates.size) : 0,
  }));

  const heatmapMatrix = heatmap.map((row, wd) => ({
    weekday: wd,
    label: RU_WEEKDAYS[wd],
    isWeekend: wd >= 5,
    hours: row.map((c) => ({
      hr: c.hr,
      usd: roundUsd(c.usd),
      tokens: c.tokens,
      steps: c.steps,
      activeDays: c.activeDates.size,
    })),
  }));

  // Breakdowns
  const periodFin = finalizeTotals(periodTotals);
  const byModel = Array.from(modelMap.values())
    .map((m) => {
      const fin = finalizeTotals(m.totals);
      return {
        priceKey: m.priceKey,
        label: m.label,
        pool: m.pool,
        estimated: m.estimated,
        unitPrices: m.unitPrices,
        ...fin,
        sharePct: periodFin.usd > 0 ? roundPct((fin.usd / periodFin.usd) * 100) : 0,
      };
    })
    .sort((a, b) => b.usd - a.usd);

  const byProject = Array.from(projectMap.values())
    .map((p) => {
      const fin = finalizeTotals(p.totals);
      return {
        project: p.project,
        conversations: p.chatIds.size,
        subagentUsd: roundUsd(p.subagentUsd),
        subagentTokens: p.subagentTokens,
        ...fin,
        sharePct: periodFin.usd > 0 ? roundPct((fin.usd / periodFin.usd) * 100) : 0,
      };
    })
    .sort((a, b) => b.usd - a.usd)
    .slice(0, 20);

  chatStats.sort((a, b) => b.usd - a.usd);
  const topChats = chatStats.slice(0, 15);

  // Highlights
  const activeDaily = dailySeries.filter((d) => d.steps > 0);
  const avgActiveDayUsd =
    activeDaily.length > 0
      ? roundUsd(activeDaily.reduce((acc, d) => acc + d.usd, 0) / activeDaily.length)
      : 0;
  const avgActiveDayTokens =
    activeDaily.length > 0
      ? Math.round(activeDaily.reduce((acc, d) => acc + d.tokens, 0) / activeDaily.length)
      : 0;

  const peakDay =
    activeDaily.length > 0
      ? activeDaily.reduce((best, d) => (d.usd > best.usd ? d : best), activeDaily[0])
      : null;
  const quietDay =
    activeDaily.length > 1
      ? activeDaily.reduce((min, d) => (d.usd < min.usd ? d : min), activeDaily[0])
      : null;

  const activeHours = hourlyProfile.filter((h) => h.steps > 0);
  const peakHour =
    activeHours.length > 0
      ? activeHours.reduce((best, h) => (h.usd > best.usd ? h : best), activeHours[0])
      : null;
  const peakWeekday =
    weekdayProfile.filter((w) => w.steps > 0).sort((a, b) => b.usd - a.usd)[0] || null;

  const todayFin = finalizeTotals(todayTotals);
  const last7dFin = finalizeTotals(last7dTotals);
  const last5hFin = finalizeTotals(last5hTotals);
  const allTimeFin = finalizeTotals(allTimeTotals);

  const vsDailyAvgPct =
    avgActiveDayUsd > 0.01 ? Math.round(((todayFin.usd - avgActiveDayUsd) / avgActiveDayUsd) * 100) : null;

  // Quota analytics fused with allEvents (always unfiltered by poolFilter so calibration is exact)
  const quota = computeQuotaAnalytics(quotaHistory, allEvents, settings, nowMs);

  return {
    generatedAt: new Date(nowMs).toISOString(),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || "local",
    settings,
    pricingTable: Object.values(pricingTable),
    pollMeta,
    quota,
    kpis: {
      last5h: last5hFin,
      today: {
        ...todayFin,
        vsDailyAvgPct,
      },
      last7d: {
        ...last7dFin,
        activeDays: last7dActiveDates.size,
        avgActiveDayUsd:
          last7dActiveDates.size > 0 ? roundUsd(last7dFin.usd / last7dActiveDates.size) : 0,
      },
      period: {
        ...periodFin,
        rangeDays,
        activeDays: activeDaily.length,
        avgActiveDayUsd,
        avgActiveDayTokens,
        subagentUsd: roundUsd(subagentPeriodUsd),
        subagentTokens: subagentPeriodTokens,
        subagentSteps: subagentPeriodSteps,
        subagentSharePct:
          periodFin.usd > 0 ? roundPct((subagentPeriodUsd / periodFin.usd) * 100) : 0,
      },
      allTime: {
        ...allTimeFin,
        conversationsCount: transcripts.length,
        firstEventAt: Number.isFinite(earliestEventMs) ? new Date(earliestEventMs).toISOString() : null,
      },
    },
    highlights: {
      peakDay: peakDay
        ? { date: peakDay.date, label: `${peakDay.weekday}, ${peakDay.label}`, usd: peakDay.usd, tokens: peakDay.totalTokens }
        : null,
      quietDay: quietDay
        ? { date: quietDay.date, label: `${quietDay.weekday}, ${quietDay.label}`, usd: quietDay.usd, tokens: quietDay.totalTokens }
        : null,
      peakHour: peakHour
        ? { hour: peakHour.hour, label: `${pad2(peakHour.hour)}:00–${pad2((peakHour.hour + 1) % 24)}:00`, usd: peakHour.usd, tokens: peakHour.tokens }
        : null,
      peakWeekday: peakWeekday
        ? { label: peakWeekday.label, usd: peakWeekday.usd, avgUsd: peakWeekday.avgUsd }
        : null,
      rolling5hPeak: rolling5hPeakUsd > 0
        ? { usd: roundUsd(rolling5hPeakUsd), tokens: rolling5hPeakTokens, at: rolling5hPeakAt }
        : null,
      topModel: byModel[0] ? { label: byModel[0].label, usd: byModel[0].usd, sharePct: byModel[0].sharePct } : null,
      topProject: byProject[0] ? { project: byProject[0].project, usd: byProject[0].usd, sharePct: byProject[0].sharePct } : null,
    },
    dailySeries,
    weeklySeries,
    rolling5hSeries,
    hourlyProfile,
    weekdayProfile,
    heatmapMatrix,
    byModel,
    byProject,
    topChats,
  };
}
