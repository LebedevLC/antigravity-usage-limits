/**
 * Model classification, quota pool mapping, and editable API USD pricing table
 * (prices are USD per 1,000,000 tokens: input, cacheRead, output).
 */

export const DEFAULT_PRICING = {
  // Gemini Models pool
  "gemini-4-neon": {
    label: "Gemini 4 Neon",
    pool: "gemini",
    input: 2.5,
    cacheRead: 0.25,
    output: 15.0,
    estimated: true,
  },
  "gemini-4-carbon": {
    label: "Gemini 4 Carbon",
    pool: "gemini",
    input: 2.0,
    cacheRead: 0.2,
    output: 12.0,
    estimated: true,
  },
  "gemini-4-argon": {
    label: "Gemini 4 Argon",
    pool: "gemini",
    input: 1.25,
    cacheRead: 0.125,
    output: 10.0,
    estimated: true,
  },
  "gemini-4-hydrogen": {
    label: "Gemini 4 Hydrogen",
    pool: "gemini",
    input: 0.5,
    cacheRead: 0.05,
    output: 3.0,
    estimated: true,
  },
  "gemini-orchestrator": {
    label: "Orchestrator",
    pool: "gemini",
    input: 2.0,
    cacheRead: 0.2,
    output: 12.0,
    estimated: true,
  },
  "gemini-pro": {
    label: "Gemini Pro (2.5 / 3.x)",
    pool: "gemini",
    input: 1.25,
    cacheRead: 0.125,
    output: 10.0,
    estimated: false,
  },
  "gemini-flash": {
    label: "Gemini Flash (2.5 / 3.x)",
    pool: "gemini",
    input: 0.3,
    cacheRead: 0.03,
    output: 2.5,
    estimated: false,
  },
  "gemini-flash-lite": {
    label: "Gemini Flash Lite",
    pool: "gemini",
    input: 0.1,
    cacheRead: 0.01,
    output: 0.4,
    estimated: false,
  },

  // Claude & GPT pool
  "claude-opus": {
    label: "Claude Opus",
    pool: "3p",
    input: 5.0,
    cacheRead: 0.5,
    output: 25.0,
    estimated: true,
  },
  "claude-sonnet": {
    label: "Claude Sonnet",
    pool: "3p",
    input: 3.0,
    cacheRead: 0.3,
    output: 15.0,
    estimated: false,
  },
  "claude-haiku": {
    label: "Claude Haiku",
    pool: "3p",
    input: 1.0,
    cacheRead: 0.1,
    output: 5.0,
    estimated: false,
  },
  "gpt-oss": {
    label: "GPT-OSS 120B",
    pool: "3p",
    input: 0.2,
    cacheRead: 0.05,
    output: 0.8,
    estimated: true,
  },
  "openai-gpt": {
    label: "OpenAI GPT / o-series",
    pool: "3p",
    input: 2.5,
    cacheRead: 0.25,
    output: 10.0,
    estimated: true,
  },

  // Fallback
  unknown: {
    label: "Прочие модели",
    pool: "other",
    input: 1.25,
    cacheRead: 0.125,
    output: 10.0,
    estimated: true,
  },
};

function capitalize(str) {
  if (!str) return "";
  return str.charAt(0).toUpperCase() + str.slice(1).toLowerCase();
}

function formatTier(raw) {
  if (!raw) return "";
  const map = {
    xhigh: "XHigh",
    high: "High",
    medium: "Medium",
    low: "Low",
    max: "Max",
    "tiered high": "Tiered High",
    "tiered medium": "Tiered Medium",
  };
  const key = raw.toLowerCase();
  if (map[key]) return map[key];
  return raw
    .split(/\s+/)
    .filter(Boolean)
    .map(capitalize)
    .join(" ");
}

export function classifyModel(rawModel) {
  if (!rawModel || typeof rawModel !== "string") {
    return {
      raw: "unknown",
      priceKey: "unknown",
      pool: "other",
      displayName: "Неизвестная модель",
      shortName: "Unknown",
    };
  }

  const m = rawModel.trim();
  const lower = m.toLowerCase();

  // Orchestrator variants
  if (lower.startsWith("gemini-pro-orchestrator") || lower.includes("orchestrator")) {
    const rest = m.replace(/^gemini-pro-orchestrator-?/i, "").replace(/^orchestrator-?/i, "");
    const suffix = rest ? ` (${capitalize(rest)})` : "";
    let priceKey = "gemini-orchestrator";
    if (lower.includes("neon")) priceKey = "gemini-4-neon";
    else if (lower.includes("carbon")) priceKey = "gemini-4-carbon";
    else if (lower.includes("argon")) priceKey = "gemini-4-argon";
    else if (lower.includes("hydrogen")) priceKey = "gemini-4-hydrogen";
    return {
      raw: m,
      priceKey,
      pool: "gemini",
      displayName: `Orchestrator${suffix}`,
      shortName: `Orchestrator${rest ? " " + capitalize(rest) : ""}`,
    };
  }

  // Gemini 4 family
  if (lower.startsWith("gemini-4")) {
    const parts = m.split("-");
    const codename = parts[2] ? capitalize(parts[2]) : "";
    const tier = formatTier(parts.slice(3).join(" "));
    const base = codename ? `Gemini 4 ${codename}` : "Gemini 4";
    let priceKey = "gemini-4-carbon";
    if (lower.includes("neon")) priceKey = "gemini-4-neon";
    else if (lower.includes("carbon")) priceKey = "gemini-4-carbon";
    else if (lower.includes("argon")) priceKey = "gemini-4-argon";
    else if (lower.includes("hydrogen")) priceKey = "gemini-4-hydrogen";
    return {
      raw: m,
      priceKey,
      pool: "gemini",
      displayName: tier ? `${base} (${tier})` : base,
      shortName: base,
    };
  }

  // Gemini 3.x / 2.x / 1.5
  if (lower.startsWith("gemini-")) {
    const parts = m.split("-");
    const ver = parts[1] || "";
    const variant = parts[2] ? capitalize(parts[2]) : "";
    const tier = formatTier(parts.slice(3).join(" "));
    const base = `Gemini ${ver}${variant ? " " + variant : ""}`.trim();
    let priceKey = "gemini-pro";
    if (lower.includes("flash-lite") || lower.includes("lite")) {
      priceKey = "gemini-flash-lite";
    } else if (lower.includes("flash")) {
      priceKey = "gemini-flash";
    }
    return {
      raw: m,
      priceKey,
      pool: "gemini",
      displayName: tier ? `${base} (${tier})` : base,
      shortName: base,
    };
  }

  // Claude family
  if (lower.startsWith("claude-")) {
    const parts = m.split("-");
    const family = parts[1] ? capitalize(parts[1]) : "";
    const nums = [];
    const rest = [];
    for (const p of parts.slice(2)) {
      if (/^\d+$/.test(p) && rest.length === 0) {
        nums.push(p);
      } else {
        rest.push(p);
      }
    }
    const ver = nums.join(".");
    const tier = formatTier(rest.join(" "));
    const base = `Claude ${family}${ver ? " " + ver : ""}`.trim();
    let priceKey = "claude-sonnet";
    if (lower.includes("opus")) priceKey = "claude-opus";
    else if (lower.includes("haiku")) priceKey = "claude-haiku";
    return {
      raw: m,
      priceKey,
      pool: "3p",
      displayName: tier ? `${base} (${tier})` : base,
      shortName: base,
    };
  }

  // GPT-OSS family
  if (lower.startsWith("gpt-oss")) {
    const parts = m.split("-");
    const size = parts[2] ? parts[2].toUpperCase() : "";
    const tier = formatTier(parts.slice(3).join(" "));
    const base = `GPT-OSS${size ? " " + size : ""}`;
    return {
      raw: m,
      priceKey: "gpt-oss",
      pool: "3p",
      displayName: tier ? `${base} (${tier})` : base,
      shortName: base,
    };
  }

  // OpenAI GPT / o-series
  if (lower.startsWith("gpt-") || /^o[1-9]/.test(lower)) {
    return {
      raw: m,
      priceKey: "openai-gpt",
      pool: "3p",
      displayName: m.toUpperCase(),
      shortName: m.toUpperCase(),
    };
  }

  return {
    raw: m,
    priceKey: "unknown",
    pool: "other",
    displayName: m,
    shortName: m.length > 22 ? m.slice(0, 21) + "…" : m,
  };
}

export function getEffectivePricingTable(customPrices = {}) {
  const result = {};
  for (const [key, def] of Object.entries(DEFAULT_PRICING)) {
    const ov = customPrices && typeof customPrices === "object" ? customPrices[key] : null;
    result[key] = {
      key,
      label: def.label,
      pool: def.pool,
      estimated: def.estimated,
      input: isValidPrice(ov?.input) ? Number(ov.input) : def.input,
      cacheRead: isValidPrice(ov?.cacheRead) ? Number(ov.cacheRead) : def.cacheRead,
      output: isValidPrice(ov?.output) ? Number(ov.output) : def.output,
      isCustom: Boolean(ov && (isValidPrice(ov.input) || isValidPrice(ov.cacheRead) || isValidPrice(ov.output))),
    };
  }
  return result;
}

function isValidPrice(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n <= 1000;
}

export function calcStepCost(inTok, cacheTok, outTok, priceEntry) {
  const p = priceEntry || DEFAULT_PRICING.unknown;
  const inputUsd = (inTok / 1_000_000) * p.input;
  const cacheReadUsd = (cacheTok / 1_000_000) * p.cacheRead;
  const outputUsd = (outTok / 1_000_000) * p.output;
  const actualUsd = inputUsd + cacheReadUsd + outputUsd;
  const withoutCacheUsd = ((inTok + cacheTok) / 1_000_000) * p.input + outputUsd;
  const cacheSavingsUsd = Math.max(0, withoutCacheUsd - actualUsd);
  return {
    actualUsd,
    withoutCacheUsd,
    cacheSavingsUsd,
  };
}
