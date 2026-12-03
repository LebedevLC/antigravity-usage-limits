// Pixel-exact SVG charts for the "История серверных квот" and "Расход по дням" cards.
// Charts are drawn at the real container width (no viewBox scaling), so text stays readable
// in a narrow side pane and does not balloon in a wide full-page view.

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const RU_MON = ["янв", "фев", "мар", "апр", "мая", "июн", "июл", "авг", "сен", "окт", "ноя", "дек"];
const RU_WD = ["вс", "пн", "вт", "ср", "чт", "пт", "сб"];

export const QUOTA_LINES = [
  { key: "g5", bucket: "gemini-5h", label: "Gemini 5ч", color: "var(--c-gemini)", width: 2.4, primary: true },
  { key: "gw", bucket: "gemini-weekly", label: "Gemini неделя", color: "var(--c-gemini-w)", width: 1.9, primary: false },
  { key: "t5", bucket: "3p-5h", label: "Claude/GPT 5ч", color: "var(--c-3p)", width: 2.4, primary: true },
  { key: "tw", bucket: "3p-weekly", label: "Claude/GPT неделя", color: "var(--c-3p-w)", width: 1.9, primary: false },
];

export const DEFAULT_CHART_PREFS = {
  quota: {
    size: "compact",
    series: { g5: true, gw: true, t5: true, tw: true },
    valueMode: "remaining",
    yScale: "full",
    lineStyle: "step",
    showPoints: false,
    showResets: true,
    showZones: true,
    showForecast: true,
  },
  daily: {
    size: "compact",
    stack: "pool",
    showAvg: true,
    showLabels: false,
    showCumulative: false,
  },
};

export function resolveChartPrefs(settings, id) {
  const base = DEFAULT_CHART_PREFS[id];
  const raw = settings?.chartPrefs?.[id] || {};
  const out = { ...base, ...raw };
  if (id === "quota") out.series = { ...base.series, ...(raw.series || {}) };
  return out;
}

function pad2(n) {
  return n < 10 ? `0${n}` : String(n);
}

function f1(n) {
  return Number(n).toFixed(1);
}

function hhmm(t) {
  const d = new Date(t);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function dayLabel(t, withWeekday = false) {
  const d = new Date(t);
  const base = `${d.getDate()} ${RU_MON[d.getMonth()]}`;
  return withWeekday ? `${RU_WD[d.getDay()]}, ${base}` : base;
}

function addDays(t, n) {
  const d = new Date(t);
  d.setDate(d.getDate() + n);
  return d.getTime();
}

function startOfDay(t) {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function niceNum(range, round) {
  if (!(range > 0)) return 1;
  const exp = Math.floor(Math.log10(range));
  const f = range / 10 ** exp;
  let nf;
  if (round) nf = f < 1.5 ? 1 : f < 3 ? 2 : f < 7 ? 5 : 10;
  else nf = f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10;
  return nf * 10 ** exp;
}

function niceScale(maxVal, ticks) {
  const m = maxVal > 0 ? maxVal : 1;
  const step = niceNum(m / ticks, true);
  return { max: Math.ceil(m / step) * step, step };
}

const TIME_STEPS = [15 * MIN, 30 * MIN, HOUR, 2 * HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR, DAY, 2 * DAY, 7 * DAY, 14 * DAY];

function pickTimeStep(span, plotW, minPx) {
  const maxTicks = Math.max(2, plotW / minPx);
  for (const s of TIME_STEPS) {
    if (span / s <= maxTicks) return s;
  }
  return 30 * DAY;
}

function timeTicks(start, end, step) {
  const out = [];
  if (step < HOUR) {
    const d = new Date(start);
    d.setSeconds(0, 0);
    const stepMin = step / MIN;
    d.setMinutes(Math.ceil(d.getMinutes() / stepMin) * stepMin);
    for (let t = d.getTime(); t <= end && out.length < 400; t += step) out.push(t);
  } else if (step < DAY) {
    const d = new Date(start);
    d.setMinutes(0, 0, 0);
    let t = d.getTime();
    const stepH = step / HOUR;
    let guard = 0;
    while ((t < start || new Date(t).getHours() % stepH !== 0) && guard++ < 48) t += HOUR;
    for (; t <= end && out.length < 400; t += step) out.push(t);
  } else {
    let t = startOfDay(start);
    if (t < start) t = addDays(t, 1);
    const stepD = Math.round(step / DAY);
    if (stepD >= 7) {
      // weekly ticks on Mondays
      let guard = 0;
      while (new Date(t).getDay() !== 1 && guard++ < 7) t = addDays(t, 1);
    }
    while (t <= end && out.length < 400) {
      out.push(t);
      t = addDays(t, stepD);
    }
  }
  return out;
}

function fmtTick(t, step) {
  const d = new Date(t);
  if (step < DAY) {
    if (d.getHours() === 0 && d.getMinutes() === 0) return dayLabel(t);
    return hhmm(t);
  }
  if (step >= 7 * DAY) return dayLabel(t);
  return `${RU_WD[d.getDay()]} ${d.getDate()}`;
}

let uidCounter = 0;

export function createCharts(h) {
  const { esc, fmtUsd, fmtUsdCompact, fmtTokens, fmtDateTime, showTooltip, hideTooltip } = h;
  const geomByHost = new WeakMap();

  // ---------------------------------------------------------------------------
  // Quota history
  // ---------------------------------------------------------------------------

  function bucketMapOf(snap) {
    const map = {};
    for (const g of snap.quota?.groups || []) {
      for (const b of g.buckets || []) map[b.id] = b;
    }
    return map;
  }

  function buildQuotaSvg(snap, { w, h: height, prefs, mode = "compact" }) {
    const q = snap.quota || {};
    const allPts = q.series || [];
    if (allPts.length === 0) {
      return {
        html: `<div class="chart-empty">Пока нет сохранённых точек квот. Нажми «↻ Квоты» или подожди автоматический опрос.</div>`,
        geom: null,
      };
    }
    const large = mode !== "compact";
    const fs = large ? 12 : 11;
    const nowMs = Date.now();
    const used = prefs.valueMode === "used";
    const tv = (pct) => (pct == null ? null : used ? 100 - pct : pct);
    const visible = QUOTA_LINES.filter((l) => prefs.series[l.key]);
    const buckets = bucketMapOf(snap);
    const uid = ++uidCounter;

    // ---- Time domain ----
    const firstTs = allPts[0].tsMs;
    const lastTs = allPts[allPts.length - 1].tsMs;
    const histEnd = Math.max(nowMs, lastTs);
    let start = Number.isFinite(q.rangeStartMs) ? q.rangeStartMs : firstTs;
    const windowSpan = Math.max(histEnd - start, 1);
    if (q.chartRange === "all" || firstTs - start > windowSpan * 0.5) {
      start = firstTs - Math.max(10 * MIN, (histEnd - firstTs) * 0.02);
    }
    const histSpan = Math.max(histEnd - start, 30 * MIN);
    const futureMs = prefs.showForecast ? Math.min(3 * DAY, Math.max(HOUR, histSpan * 0.22)) : 0;
    const end = histEnd + futureMs;
    const pts = allPts.filter((p) => p.tsMs >= start - 1);

    // ---- Forecast model per series (linear burn until empty, jump to 100% at reset) ----
    const forecasts = {};
    for (const l of QUOTA_LINES) {
      let last = null;
      for (let i = pts.length - 1; i >= 0; i--) {
        if (pts[i][l.key] != null) {
          last = pts[i];
          break;
        }
      }
      if (!last) continue;
      const b = buckets[l.bucket];
      const rate = Number(b?.burn?.pctPerHour) > 0.05 ? Number(b.burn.pctPerHour) : 0;
      const resetRaw = b?.resetTime ? Date.parse(b.resetTime) : NaN;
      const resetMs = Number.isFinite(resetRaw) && resetRaw > nowMs ? resetRaw : null;
      const lastPct = last[l.key];
      const emptyMs = rate > 0 ? histEnd + (lastPct / rate) * HOUR : null;
      forecasts[l.key] = {
        lastPct,
        rate,
        resetMs,
        emptyMs,
        hitsBeforeReset: Boolean(emptyMs && (!resetMs || emptyMs < resetMs)),
        at(t) {
          if (resetMs && t >= resetMs) return 100;
          return Math.max(0, lastPct - (rate * (t - histEnd)) / HOUR);
        },
      };
    }

    // ---- Value domain ----
    let yLo = 0;
    let yHi = 100;
    if (prefs.yScale === "auto") {
      let lo = Infinity;
      let hi = -Infinity;
      for (const p of pts) {
        for (const l of visible) {
          const v = tv(p[l.key]);
          if (v == null) continue;
          if (v < lo) lo = v;
          if (v > hi) hi = v;
        }
      }
      if (lo === Infinity) {
        lo = 0;
        hi = 100;
      }
      const pad = Math.max(2, (hi - lo) * 0.14);
      lo = Math.max(0, Math.floor((lo - pad) / 5) * 5);
      hi = Math.min(100, Math.ceil((hi + pad) / 5) * 5);
      if (hi - lo < 10) {
        if (hi >= 100) lo = 90;
        else hi = Math.min(100, lo + 10);
      }
      yLo = lo;
      yHi = hi;
    }

    // ---- Layout ----
    const padL = large ? 44 : 38;
    const padT = large ? 22 : 18;
    const padB = large ? 28 : 24;
    const padR = futureMs > 0 ? 12 : large ? 54 : 46;
    const plotW = Math.max(60, w - padL - padR);
    const plotH = Math.max(60, height - padT - padB);
    const plotR = padL + plotW;
    const plotB = padT + plotH;
    const x = (t) => padL + ((t - start) / (end - start)) * plotW;
    const y = (v) => padT + plotH - ((v - yLo) / (yHi - yLo)) * plotH;
    const xNow = x(histEnd);

    let s = `<svg class="chart-svg qchart" width="${w}" height="${height}" viewBox="0 0 ${w} ${height}" style="font-size:${fs}px">`;

    // defs: plot clip + per-series gradients
    s += `<defs><clipPath id="qclip${uid}"><rect x="${padL}" y="${padT - 3}" width="${plotW}" height="${plotH + 6}"/></clipPath>`;
    s += `<pattern id="qhatch${uid}" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="6" class="q-hatch"/></pattern>`;
    for (const l of QUOTA_LINES) {
      s += `<linearGradient id="qgrad${uid}${l.key}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" style="stop-color:${l.color};stop-opacity:0.26"/><stop offset="1" style="stop-color:${l.color};stop-opacity:0"/></linearGradient>`;
    }
    s += `</defs>`;

    // Risk zones
    if (prefs.showZones) {
      const zones = used
        ? [
            [80, 100, "danger"],
            [50, 80, "warn"],
          ]
        : [
            [0, 20, "danger"],
            [20, 50, "warn"],
          ];
      for (const [a, b, kind] of zones) {
        const lo = Math.max(a, yLo);
        const hi = Math.min(b, yHi);
        if (hi <= lo) continue;
        s += `<rect class="q-zone q-zone-${kind}" x="${padL}" y="${f1(y(hi))}" width="${plotW}" height="${f1(y(lo) - y(hi))}"/>`;
      }
    }

    // Forecast area background
    if (futureMs > 0) {
      s += `<rect class="q-future" x="${f1(xNow)}" y="${padT}" width="${f1(plotR - xNow)}" height="${plotH}"/>`;
    }

    // Pauses without data (sleep / offline / idle smart polling): hatched bands, no fake connecting lines
    for (let i = 1; i < pts.length; i++) {
      if (!pts[i].gap) continue;
      const x1 = Math.max(padL, x(pts[i - 1].tsMs));
      const x2 = Math.min(plotR, x(pts[i].tsMs));
      if (x2 - x1 < 2) continue;
      s += `<rect class="q-gapband" x="${f1(x1)}" y="${padT}" width="${f1(x2 - x1)}" height="${plotH}" fill="url(#qhatch${uid})"/>`;
    }

    // Y grid
    const yRange = yHi - yLo;
    const yStepCandidates = [5, 10, 20, 25, 50];
    const maxYTicks = Math.max(2, Math.floor(plotH / (large ? 34 : 28)));
    const yStep = yStepCandidates.find((st) => yRange / st <= maxYTicks) || 50;
    for (let v = Math.ceil(yLo / yStep) * yStep; v <= yHi + 0.001; v += yStep) {
      const yy = y(v);
      s += `<line class="q-grid" x1="${padL}" y1="${f1(yy)}" x2="${plotR}" y2="${f1(yy)}"/>`;
      s += `<text class="q-axis" x="${padL - 7}" y="${f1(yy + fs * 0.35)}" text-anchor="end">${v}%</text>`;
    }

    // X grid + labels
    const span = end - start;
    const tStep = pickTimeStep(span, plotW, large ? 86 : 74);
    const ticks = timeTicks(start, end, tStep);
    for (const t of ticks) {
      const xx = x(t);
      if (xx < padL + 2 || xx > plotR - 2) continue;
      s += `<line class="q-grid q-grid-x" x1="${f1(xx)}" y1="${padT}" x2="${f1(xx)}" y2="${plotB}"/>`;
      const lx = Math.min(plotR - 18, Math.max(padL + 18, xx));
      const isMidnight = tStep < DAY && new Date(t).getHours() === 0 && new Date(t).getMinutes() === 0;
      s += `<text class="q-axis${isMidnight ? " q-axis-strong" : ""}" x="${f1(lx)}" y="${height - 8}" text-anchor="middle">${esc(fmtTick(t, tStep))}</text>`;
    }

    // Day separators with weekday captions (for intraday steps)
    if (tStep < DAY && span >= 16 * HOUR) {
      let m = startOfDay(start);
      if (m <= start) m = addDays(m, 1);
      const mids = [];
      while (m < end && mids.length < 60) {
        mids.push(m);
        m = addDays(m, 1);
      }
      mids.forEach((mt, i) => {
        const xx = x(mt);
        s += `<line class="q-daysep" x1="${f1(xx)}" y1="${padT - 4}" x2="${f1(xx)}" y2="${plotB}"/>`;
        const nextX = i + 1 < mids.length ? x(mids[i + 1]) : plotR;
        if (nextX - xx > (large ? 74 : 62)) {
          s += `<text class="q-daycap" x="${f1(xx + 4)}" y="${padT - 7}">${esc(dayLabel(mt, true))}</text>`;
        }
      });
    }

    // "Now" marker
    if (futureMs > 0) {
      s += `<line class="q-now" x1="${f1(xNow)}" y1="${padT - 4}" x2="${f1(xNow)}" y2="${plotB}"/>`;
      const cap = large ? "сейчас → прогноз" : "прогноз";
      if (plotR - xNow > cap.length * fs * 0.58 + 8) {
        s += `<text class="q-nowcap" x="${f1(xNow + 4)}" y="${padT - 7}">${cap}</text>`;
      }
    }

    // Reset markers (observed)
    if (prefs.showResets) {
      for (const p of pts) {
        if (!p.reset) continue;
        const xx = x(p.tsMs);
        if (xx < padL || xx > plotR) continue;
        s += `<line class="q-reset" x1="${f1(xx)}" y1="${padT}" x2="${f1(xx)}" y2="${plotB}"/>`;
        s += `<text class="q-resetcap" x="${f1(xx)}" y="${padT + fs}" text-anchor="middle">↻</text>`;
      }
    }

    // Series lines (weekly first, 5h on top)
    const ordered = [...visible].sort((a, b) => Number(a.primary) - Number(b.primary));
    // Area fill only makes sense for "used" (small areas growing from 0); for "remaining" it floods the plot
    const fillAreas = used && visible.length <= 2;
    const xs = pts.map((p) => x(p.tsMs));
    let linesSvg = "";
    for (const l of ordered) {
      const runs = [];
      let run = [];
      let prev = null;
      pts.forEach((p, i) => {
        const v = tv(p[l.key]);
        if (v == null) {
          if (run.length) runs.push(run);
          run = [];
          prev = null;
          return;
        }
        const pt = { x: xs[i], y: y(v) };
        if (prev && p.gap) {
          if (run.length) runs.push(run);
          run = [];
        }
        run.push(pt);
        prev = pt;
      });
      if (run.length) runs.push(run);

      for (const r of runs) {
        if (r.length === 1) {
          // Isolated measurement between two pauses: show it as a dot instead of dropping it
          linesSvg += `<circle cx="${f1(r[0].x)}" cy="${f1(r[0].y)}" r="${large ? 2.8 : 2.4}" style="fill:${l.color}" class="q-pt"/>`;
          continue;
        }
        let d = `M${f1(r[0].x)},${f1(r[0].y)}`;
        for (let i = 1; i < r.length; i++) {
          d += prefs.lineStyle === "step" ? ` H${f1(r[i].x)} V${f1(r[i].y)}` : ` L${f1(r[i].x)},${f1(r[i].y)}`;
        }
        if (fillAreas && r.length > 1) {
          linesSvg += `<path d="${d} L${f1(r[r.length - 1].x)},${f1(plotB)} L${f1(r[0].x)},${f1(plotB)} Z" fill="url(#qgrad${uid}${l.key})" stroke="none"/>`;
        }
        linesSvg += `<path class="q-line" d="${d}" style="stroke:${l.color};stroke-width:${large ? l.width + 0.3 : l.width}px"/>`;
      }

      // Hold the last known value until "now" (thin dotted)
      if (prev && xNow - prev.x > 2) {
        linesSvg += `<path class="q-hold" d="M${f1(prev.x)},${f1(prev.y)} H${f1(xNow)}" style="stroke:${l.color}"/>`;
      }

      if (prefs.showPoints) {
        pts.forEach((p, i) => {
          const v = tv(p[l.key]);
          if (v == null) return;
          linesSvg += `<circle cx="${f1(xs[i])}" cy="${f1(y(v))}" r="${large ? 2.6 : 2.1}" style="fill:${l.color}" class="q-pt"/>`;
        });
      }
    }

    // Forecast lines
    let forecastSvg = "";
    let markersSvg = "";
    if (futureMs > 0) {
      for (const l of ordered) {
        const f = forecasts[l.key];
        if (!f) continue;
        const tReset = f.resetMs && f.resetMs <= end ? f.resetMs : null;
        const tLimit = tReset ?? end;
        const seq = [[histEnd, f.lastPct]];
        if (f.emptyMs && f.emptyMs < tLimit) {
          seq.push([f.emptyMs, 0], [tLimit, 0]);
        } else {
          seq.push([tLimit, f.at(tLimit - 1)]);
        }
        if (tReset) seq.push([tReset, 100], [end, 100]);
        const d = seq.map(([t, v], i) => `${i ? "L" : "M"}${f1(x(t))},${f1(y(tv(v)))}`).join(" ");
        forecastSvg += `<path class="q-forecast" d="${d}" style="stroke:${l.color}"/>`;
        if (f.emptyMs && f.emptyMs < tLimit && f.emptyMs <= end) {
          const ex = x(f.emptyMs);
          const ey = y(tv(0));
          markersSvg += `<circle class="q-limit-dot" cx="${f1(ex)}" cy="${f1(ey)}" r="4"/>`;
          if (large) {
            markersSvg += `<text class="q-limit-cap" x="${f1(ex)}" y="${f1(ey + (used ? 14 : -8))}" text-anchor="middle">лимит ~${esc(hhmm(f.emptyMs))}</text>`;
          }
        }
        if (tReset) {
          markersSvg += `<circle class="q-reset-dot" cx="${f1(x(tReset))}" cy="${f1(y(tv(100)))}" r="3.2" style="fill:${l.color}"/>`;
        }
      }
    }

    s += `<g clip-path="url(#qclip${uid})">${linesSvg}${forecastSvg}</g>${markersSvg}`;

    // Current value badges (collision-avoiding)
    const badges = [];
    for (const l of visible) {
      const f = forecasts[l.key];
      if (!f) continue;
      const v = tv(f.lastPct);
      badges.push({ l, v, yy: y(v) });
    }
    badges.sort((a, b) => a.yy - b.yy);
    const gapPx = fs + 5;
    for (let i = 1; i < badges.length; i++) {
      if (badges[i].yy < badges[i - 1].yy + gapPx) badges[i].yy = badges[i - 1].yy + gapPx;
    }
    const overflow = badges.length ? badges[badges.length - 1].yy - (plotB - 4) : 0;
    if (overflow > 0) for (const b of badges) b.yy -= overflow;
    const bx = futureMs > 0 ? xNow + 6 : plotR + 5;
    for (const b of badges) {
      const label = `${Math.round(b.v)}%`;
      const bw = label.length * fs * 0.62 + 10;
      s += `<g class="q-badge"><rect x="${f1(bx)}" y="${f1(b.yy - fs * 0.75)}" width="${f1(bw)}" height="${f1(fs * 1.5)}" rx="4" style="stroke:${b.l.color}"/><text x="${f1(bx + bw / 2)}" y="${f1(b.yy + fs * 0.36)}" text-anchor="middle" style="fill:${b.l.color}">${label}</text></g>`;
    }

    // Crosshair (driven by mousemove)
    s += `<g class="q-xhair" style="display:none"><line x1="0" y1="${padT}" x2="0" y2="${plotB}"/>${visible
      .map((l) => `<circle data-k="${l.key}" r="4.2" style="fill:${l.color}"/>`)
      .join("")}</g>`;
    s += `</svg>`;

    return {
      html: s,
      geom: { padL, padT, plotW, plotH, plotR, plotB, start, end, histEnd, x, y, tv, xs, pts, visible, forecasts, used },
    };
  }

  function nearestIdx(xs, mx) {
    let lo = 0;
    let hi = xs.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (xs[mid] < mx) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0 && Math.abs(xs[lo - 1] - mx) <= Math.abs(xs[lo] - mx)) return lo - 1;
    return lo;
  }

  function quotaHover(host, ev) {
    const g = geomByHost.get(host);
    const svg = host.querySelector("svg");
    if (!g || !svg) return false;
    const rect = svg.getBoundingClientRect();
    const mx = ev.clientX - rect.left;
    const my = ev.clientY - rect.top;
    const xh = svg.querySelector(".q-xhair");
    if (!xh) return false;
    if (mx < g.padL - 6 || mx > g.plotR + 6 || my < g.padT - 12 || my > g.plotB + 10) {
      xh.style.display = "none";
      hideTooltip();
      return true;
    }
    const line = xh.querySelector("line");
    const circles = xh.querySelectorAll("circle");
    const unit = g.used ? "израсх." : "осталось";
    const xNow = g.x(g.histEnd);
    let cx;
    let html;
    if (mx <= xNow || !Object.keys(g.forecasts).length || g.end <= g.histEnd) {
      const idx = nearestIdx(g.xs, Math.min(mx, xNow));
      const p = g.pts[idx];
      if (!p) return true;
      cx = g.xs[idx];
      circles.forEach((c) => {
        const v = g.tv(p[c.dataset.k]);
        if (v == null) {
          c.style.display = "none";
        } else {
          c.style.display = "";
          c.setAttribute("cx", f1(cx));
          c.setAttribute("cy", f1(g.y(v)));
        }
      });
      const rows = g.visible
        .map((l) => {
          const v = g.tv(p[l.key]);
          if (v == null) return "";
          let delta = "";
          for (let j = idx - 1; j >= 0; j--) {
            const pv = g.tv(g.pts[j][l.key]);
            if (pv != null) {
              const dv = v - pv;
              if (Math.abs(dv) >= 0.05) delta = ` <span class="tt-delta ${dv > 0 ? "up" : "down"}">${dv > 0 ? "+" : "−"}${Math.abs(dv).toFixed(1)}</span>`;
              break;
            }
          }
          return `<div class="tt-row"><span><i class="tt-dot" style="background:${l.color}"></i>${esc(l.label)}</span><strong>${v.toFixed(1)}%${delta}</strong></div>`;
        })
        .join("");
      const flags = `${p.reset ? " · сброс окна" : ""}${p.gap ? " · после паузы" : ""}`;
      html = `<div class="tt-title">${esc(fmtDateTime(p.ts))}${flags}</div>${rows}<div class="tt-foot">${unit} · замер agy /usage</div>`;
    } else {
      const t = g.start + ((mx - g.padL) / g.plotW) * (g.end - g.start);
      cx = mx;
      circles.forEach((c) => {
        const f = g.forecasts[c.dataset.k];
        if (!f) {
          c.style.display = "none";
          return;
        }
        c.style.display = "";
        c.setAttribute("cx", f1(cx));
        c.setAttribute("cy", f1(g.y(g.tv(f.at(t)))));
      });
      const rows = g.visible
        .map((l) => {
          const f = g.forecasts[l.key];
          if (!f) return "";
          const v = g.tv(f.at(t));
          const note = f.resetMs && t >= f.resetMs ? " (после сброса)" : f.rate > 0 ? "" : " (без расхода)";
          return `<div class="tt-row"><span><i class="tt-dot" style="background:${l.color}"></i>${esc(l.label)}</span><strong>≈${Math.round(v)}%<small>${note}</small></strong></div>`;
        })
        .join("");
      html = `<div class="tt-title">Прогноз · ${esc(fmtDateTime(new Date(t).toISOString()))}</div>${rows}<div class="tt-foot">линейно по текущему темпу расхода</div>`;
    }
    line.setAttribute("x1", f1(cx));
    line.setAttribute("x2", f1(cx));
    xh.style.display = "";
    showTooltip(html, ev.clientX, ev.clientY);
    return true;
  }

  function hideHover(host) {
    const xh = host?.querySelector?.(".q-xhair");
    if (xh) xh.style.display = "none";
  }

  function quotaLegendHtml(snap, prefs, mode = "compact") {
    const large = mode !== "compact";
    const buckets = bucketMapOf(snap);
    const used = prefs.valueMode === "used";
    const chips = QUOTA_LINES.map((l) => {
      const on = Boolean(prefs.series[l.key]);
      const b = buckets[l.bucket];
      const pct = b ? (used ? b.usedPct : b.remainingPct) : null;
      let meta = "";
      if (large && b) {
        const bits = [];
        const rate = b.burn?.pctPerHour;
        if (rate) bits.push(`${used ? "+" : "−"}${rate}%/ч`);
        const resetMs = b.resetTime ? Date.parse(b.resetTime) : NaN;
        if (Number.isFinite(resetMs) && resetMs > Date.now()) bits.push(`↻ ${hhmm(resetMs)}${resetMs - Date.now() > 20 * HOUR ? ` ${dayLabel(resetMs)}` : ""}`);
        if (b.burn?.hitsLimitBeforeReset && b.burn?.hoursToEmpty != null) bits.push(`<span class="q-chip-warn">хватит ~${b.burn.hoursToEmpty}ч</span>`);
        meta = bits.length ? `<span class="q-chip-meta">${bits.join(" · ")}</span>` : "";
      }
      return `<button class="q-chip ${on ? "on" : "off"}" data-action="toggle-qseries" data-key="${l.key}" style="--chip:${l.color}" title="${on ? "Скрыть" : "Показать"} линию «${esc(l.label)}»">
        <span class="q-chip-dot"></span><span class="q-chip-label">${esc(l.label)}</span>${pct != null ? `<strong class="q-chip-val">${Math.round(pct)}%</strong>` : ""}${meta}
      </button>`;
    }).join("");
    return `<div class="q-legend">${chips}<span class="q-legend-hint">${used ? "израсходовано" : "остаток"} · пунктир — пауза / прогноз</span></div>`;
  }

  // ---------------------------------------------------------------------------
  // Daily spend
  // ---------------------------------------------------------------------------

  function buildDailySvg(snap, { w, h: height, prefs, mode = "compact" }) {
    const series = snap.dailySeries || [];
    const metric = snap.settings?.metric || "usd";
    if (series.length === 0) {
      return { html: `<div class="chart-empty">Нет данных за выбранный период.</div>`, geom: null };
    }
    const large = mode !== "compact";
    const fs = large ? 12 : 11;
    const isTok = metric === "tokens";
    const val = (d) => (isTok ? d.totalTokens : d.usd) || 0;
    const gemOf = (d) => (isTok ? d.geminiTokens : d.geminiUsd) || 0;
    const tpOf = (d) => (isTok ? d.thirdPartyTokens : d.thirdPartyUsd) || 0;
    const fmtAxis = (v) => (isTok ? fmtTokens(v) : fmtUsdCompact(v));
    const fmtFull = (v) => (isTok ? fmtTokens(v) : fmtUsd(v));
    const uid = ++uidCounter;

    const vals = series.map(val);
    const total = vals.reduce((a, b) => a + b, 0);
    const maxV = Math.max(...vals, isTok ? 1000 : 0.05);
    const { max: yMax, step: yStep } = niceScale(maxV * 1.06, large ? 5 : 4);
    const avgVal = isTok ? snap.kpis?.period?.avgActiveDayTokens : snap.kpis?.period?.avgActiveDayUsd;

    let cum = 0;
    const cums = vals.map((v) => (cum += v));
    const cumScale = niceScale(Math.max(cum, 1e-9) * 1.04, large ? 5 : 4);

    const yLabelChars = Math.max(...[0, yStep, yMax].map((v) => fmtAxis(v).length));
    const padL = Math.max(34, Math.round(yLabelChars * fs * 0.62 + 12));
    const padR = prefs.showCumulative ? Math.max(38, Math.round(fmtAxis(cumScale.max).length * fs * 0.62 + 12)) : 10;
    const padT = large ? 20 : 14;
    const padB = large ? 36 : 24;
    const plotW = Math.max(60, w - padL - padR);
    const plotH = Math.max(50, height - padT - padB);
    const plotR = padL + plotW;
    const plotB = padT + plotH;
    const y = (v) => plotB - (v / yMax) * plotH;
    const yc = (v) => plotB - (v / cumScale.max) * plotH;
    const n = series.length;
    const stepW = plotW / n;
    const barW = Math.max(3, Math.min(38, stepW * 0.68));
    const rx = Math.min(3, barW / 4);

    const todayKey = (() => {
      const d = new Date();
      return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
    })();
    let peakIdx = 0;
    vals.forEach((v, i) => {
      if (v > vals[peakIdx]) peakIdx = i;
    });

    let s = `<svg class="chart-svg dchart" width="${w}" height="${height}" viewBox="0 0 ${w} ${height}" style="font-size:${fs}px">`;
    s += `<defs><linearGradient id="dgrad${uid}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" style="stop-color:#38bdf8"/><stop offset="1" style="stop-color:var(--c-gemini)"/></linearGradient></defs>`;

    // Weekend / today bands
    series.forEach((d, i) => {
      const bx = padL + i * stepW;
      if (d.date === todayKey) s += `<rect class="d-today" x="${f1(bx)}" y="${padT}" width="${f1(stepW)}" height="${plotH}"/>`;
      else if (d.isWeekend) s += `<rect class="d-weekend" x="${f1(bx)}" y="${padT}" width="${f1(stepW)}" height="${plotH}"/>`;
    });

    // Y grid
    for (let v = 0; v <= yMax + 1e-9; v += yStep) {
      const yy = y(v);
      s += `<line class="q-grid" x1="${padL}" y1="${f1(yy)}" x2="${plotR}" y2="${f1(yy)}"/>`;
      s += `<text class="q-axis" x="${padL - 7}" y="${f1(yy + fs * 0.35)}" text-anchor="end">${esc(fmtAxis(v))}</text>`;
    }
    if (prefs.showCumulative) {
      for (let v = 0; v <= cumScale.max + 1e-9; v += cumScale.step) {
        s += `<text class="q-axis d-cum-axis" x="${plotR + 6}" y="${f1(yc(v) + fs * 0.35)}" text-anchor="start">${esc(fmtAxis(v))}</text>`;
      }
    }

    // Bars
    const labelEvery = Math.max(1, Math.ceil((large ? 44 : 34) / stepW));
    const valueLabelFits = stepW >= fs * 3.2;
    series.forEach((d, i) => {
      const cx = padL + i * stepW + stepW / 2;
      const bx = cx - barW / 2;
      const tot = vals[i];
      if (prefs.stack === "total") {
        const hh = (tot / yMax) * plotH;
        if (hh > 0.4) s += `<rect x="${f1(bx)}" y="${f1(plotB - hh)}" width="${f1(barW)}" height="${f1(hh)}" rx="${rx}" fill="url(#dgrad${uid})"/>`;
      } else {
        const gem = gemOf(d);
        const tp = tpOf(d);
        const other = Math.max(0, tot - gem - tp);
        let cur = plotB;
        for (const [v, cls] of [
          [gem, "d-gem"],
          [tp, "d-3p"],
          [other, "d-other"],
        ]) {
          const hh = (v / yMax) * plotH;
          if (hh <= 0.4) continue;
          cur -= hh;
          s += `<rect class="${cls}" x="${f1(bx)}" y="${f1(cur)}" width="${f1(barW)}" height="${f1(hh)}" rx="${rx}"/>`;
        }
      }

      // Value labels: peak + today always (large), all when enabled and they fit
      const showVal =
        tot > 0 &&
        ((prefs.showLabels && (valueLabelFits || i % labelEvery === 0)) ||
          (large && (i === peakIdx || d.date === todayKey)) ||
          (!large && i === peakIdx && valueLabelFits));
      if (showVal) {
        s += `<text class="d-val${i === peakIdx ? " d-val-peak" : ""}" x="${f1(cx)}" y="${f1(y(tot) - 4)}" text-anchor="middle">${esc(fmtAxis(tot))}</text>`;
      }

      // X labels
      if (i % labelEvery === 0 || i === n - 1) {
        const dt = new Date(`${d.date}T12:00:00`);
        const day = dt.getDate();
        const txt = i === 0 || day === 1 ? `${day} ${RU_MON[dt.getMonth()]}` : String(day);
        const cls = d.date === todayKey ? "q-axis q-axis-strong" : d.isWeekend ? "q-axis d-axis-weekend" : "q-axis";
        s += `<text class="${cls}" x="${f1(cx)}" y="${large ? plotB + 15 : height - 8}" text-anchor="middle">${esc(d.date === todayKey && stepW > 40 ? "сегодня" : txt)}</text>`;
        if (large) {
          s += `<text class="${d.isWeekend ? "q-axis d-axis-weekend" : "q-axis q-axis-dim"}" x="${f1(cx)}" y="${plotB + 29}" text-anchor="middle">${esc(RU_WD[dt.getDay()])}</text>`;
        }
      }
    });

    // Average line
    if (prefs.showAvg && avgVal > 0 && avgVal < yMax) {
      const ay = y(avgVal);
      s += `<line class="d-avg" x1="${padL}" y1="${f1(ay)}" x2="${plotR}" y2="${f1(ay)}"/>`;
      s += `<text class="d-avg-cap" x="${padL + 4}" y="${f1(ay - 4)}" text-anchor="start">ср. ${esc(fmtAxis(avgVal))}/акт. день</text>`;
    }

    // Cumulative line (right axis)
    if (prefs.showCumulative) {
      const d = cums.map((v, i) => `${i ? "L" : "M"}${f1(padL + i * stepW + stepW / 2)},${f1(yc(v))}`).join(" ");
      s += `<path class="d-cum" d="${d}"/>`;
      const lx = padL + (n - 1) * stepW + stepW / 2;
      s += `<circle class="d-cum-dot" cx="${f1(lx)}" cy="${f1(yc(cum))}" r="3.4"/>`;
    }

    // Hover targets (tooltip via data-tt)
    series.forEach((d, i) => {
      const tt = encodeURIComponent(
        JSON.stringify({
          title: `${d.weekday}, ${d.label}${d.date === todayKey ? " · сегодня" : ""}`,
          rows: [
            ["API USD", fmtUsd(d.usd)],
            ["Токены", fmtTokens(d.totalTokens)],
            ["Gemini / Claude-GPT", isTok ? `${fmtTokens(d.geminiTokens)} / ${fmtTokens(d.thirdPartyTokens)}` : `${fmtUsd(d.geminiUsd)} / ${fmtUsd(d.thirdPartyUsd)}`],
            ["Доля периода", total > 0 ? `${((vals[i] / total) * 100).toFixed(1)}%` : "—"],
            ["Накопительно", fmtFull(cums[i])],
            ["Кэш-хит · шаги", `${d.cacheHitPct}% · ${d.steps}`],
            ...(d.topModel ? [["Топ модель", d.topModel]] : []),
          ],
        })
      );
      s += `<rect class="hit-target" data-tt="${tt}" x="${f1(padL + i * stepW)}" y="${padT}" width="${f1(stepW)}" height="${plotH}"/>`;
    });

    s += `</svg>`;
    return { html: s, geom: null };
  }

  function dailyLegendHtml(snap, prefs) {
    const metric = snap.settings?.metric || "usd";
    const isTok = metric === "tokens";
    const series = snap.dailySeries || [];
    const total = series.reduce((a, d) => a + ((isTok ? d.totalTokens : d.usd) || 0), 0);
    const active = series.filter((d) => (d.steps || 0) > 0).length;
    const items = [];
    if (prefs.stack === "total") {
      items.push(`<span class="legend-item"><span class="legend-swatch" style="background:var(--c-gemini)"></span>Сумма</span>`);
    } else {
      items.push(`<span class="legend-item"><span class="legend-swatch" style="background:var(--c-gemini)"></span>Gemini</span>`);
      items.push(`<span class="legend-item"><span class="legend-swatch" style="background:var(--c-3p)"></span>Claude / GPT</span>`);
    }
    if (prefs.showAvg) items.push(`<span class="legend-item"><span class="legend-line legend-dash" style="background:var(--c-ok)"></span>Среднее</span>`);
    if (prefs.showCumulative) items.push(`<span class="legend-item"><span class="legend-line" style="background:var(--fg-warn)"></span>Накопительно (правая ось)</span>`);
    items.push(`<span class="legend-item legend-total">Итого: <strong>${esc(isTok ? fmtTokens(total) : fmtUsd(total))}</strong> · ${active} акт. дн.</span>`);
    return `<div class="chart-legend">${items.join("")}</div>`;
  }

  // ---------------------------------------------------------------------------
  // Mounting: draw into .chart-host elements at their real size
  // ---------------------------------------------------------------------------

  function drawHost(host, snap, prefsFor) {
    const id = host.dataset.chart;
    const mode = host.dataset.mode || "compact";
    const w = Math.floor(host.clientWidth);
    if (w < 60) return;
    const fill = host.dataset.fill === "1";
    const height = fill ? Math.max(240, Math.floor(host.clientHeight)) : Number(host.dataset.h) || 220;
    host.dataset.size = `${w}x${height}`;
    const prefs = prefsFor(id);
    const out = id === "quota" ? buildQuotaSvg(snap, { w, h: height, prefs, mode }) : buildDailySvg(snap, { w, h: height, prefs, mode });
    host.innerHTML = out.html;
    if (out.geom) geomByHost.set(host, out.geom);
    else geomByHost.delete(host);
  }

  return { buildQuotaSvg, buildDailySvg, quotaHover, hideHover, quotaLegendHtml, dailyLegendHtml, drawHost, geomByHost };
}
