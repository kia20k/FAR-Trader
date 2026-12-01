// ======================================================
// FAROGH TRADER PRO V10.1 — OPTIMIZED AI-GATED SCANNER
// Bybit USDT Linear Perpetual | Top 50 by 24h turnover
// 1H trend | 15M BOS | 5M closed-candle entry
// PRO = technical READY + AI APPROVE
// AI IDEA = separate AI suggestion + technical/risk gates
// Signal only. No private exchange keys. No auto trading.
// Node.js 18+
// ======================================================

"use strict";

const express = require("express");
const cors = require("cors");
const webpush = require("web-push");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
require("dotenv").config();
const GROQ_API_KEY = process.env.GROQ_API_KEY;
const app = express();

const VERSION = "10.1";
const PORT = process.env.PORT || 3000;
const BYBIT = "https://api.bybit.com";
const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
const GROQ_MODEL = process.env.GROQ_MODEL || "openai/gpt-oss-20b";

const CFG = {
  MAX_SYMBOLS: 50,
  PINNED: ["BTCUSDT", "ETHUSDT", "SOLUSDT", "XRPUSDT"],

  SCAN_MS: 60000,

  MIN_SCORE: 85,
  SPECIAL_SCORE: 92,

  KLINE_LIMIT: 150,

  MIN_VOLUME_RATIO: 1.20,

  ATR_STOP: 1.5,
  TP_R: [1, 2, 3],

  MAX_ENTRY_DISTANCE_ATR: 0.35,
  BOS_BUFFER_ATR: 0.05,
  MAX_BOS_EXTENSION_ATR: 1.0,
  MAX_ENTRY_EXTENSION_ATR: 1.2,

  SWING_LEFT: 2,
  SWING_RIGHT: 2,
  MAX_SWING_AGE: 40,

  MIN_STRUCTURE_DISTANCE_ATR: 0.10,
  MAX_STRUCTURE_DISTANCE_ATR: 8,

  REQUEST_TIMEOUT: 12000,
  GROQ_TIMEOUT: 20000,
  
  RETRIES: 2,

  // Keep conservative Bybit request settings.
  CONCURRENCY: 2,
  REQUEST_SPACING_MS: 120,

  INSTRUMENT_CACHE_MS: 30 * 60 * 1000,

  ALERT_CACHE_LIMIT: 3000,

  MIN_TURNOVER: 1000000,

  MAX_ATR_PERCENT: 8,
  MIN_ATR_PERCENT: 0.10,

  // Separate AI budget:
  // Up to 4 PRO reviews + 2 AI IDEA reviews.
  PRO_MAX_CALLS_PER_SCAN: 4,
  AI_MAX_CALLS_PER_SCAN: 6,
  AI_MAX_IDEAS_PER_SCAN: 2,

  AI_CACHE_MS: 5 * 60 * 1000
};

const BLOCKED_BASES = new Set([
  "NVDA","TSLA","AAPL","AMZN","GOOGL","GOOG","MSFT","META","COIN",
  "MSTR","AMD","INTC","NFLX","QQQ","SPY","SOXL","SOXS","XAU","XAG",
  "GOLD","SILVER","HG","CL","USO","UNG","SLV","GLD","BABA","PLTR",
  "HOOD","ORCL","SKHYNIX","SNDK","CRCL","AVGO","COST","CRM","DIS",
  "JPM","LLY","NKE","PFE","WMT","TSM"
]);

app.use(cors());
app.use(express.json({ limit: "1mb" }));

const SUB_FILE = path.join(__dirname, "subscriptions.json");
const ALERT_FILE = path.join(__dirname, "sent-alerts.json");

function loadJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;

    const value = JSON.parse(
      fs.readFileSync(file, "utf8")
    );

    return value ?? fallback;

  } catch (e) {
    console.error("JSON LOAD ERROR:", e.message);
    return fallback;
  }
}

function saveJson(file, value) {
  try {
    const tmp = `${file}.tmp`;

    fs.writeFileSync(
      tmp,
      JSON.stringify(value, null, 2)
    );

    fs.renameSync(tmp, file);

  } catch (e) {
    console.error("JSON SAVE ERROR:", e.message);
  }
}

let subscriptions = loadJson(SUB_FILE, []);
let sentAlerts = loadJson(ALERT_FILE, []);

if (!Array.isArray(subscriptions)) subscriptions = [];
if (!Array.isArray(sentAlerts)) sentAlerts = [];

const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY;
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY;
const VAPID_EMAIL =
  process.env.VAPID_EMAIL || "mailto:admin@example.com";

let pushConfigured = false;

if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  try {
    webpush.setVapidDetails(
      VAPID_EMAIL,
      VAPID_PUBLIC_KEY,
      VAPID_PRIVATE_KEY
    );

    pushConfigured = true;

  } catch (e) {
    console.error("VAPID ERROR:", e.message);
  }
}

// ======================================================
// GLOBAL STATE
// ======================================================

let scanning = false;

let lastScan = null;
let lastSuccessfulScan = null;
let lastError = null;

let dataStale = true;

let scanCount = 0;
let scanDurationMs = 0;
let scanErrors = 0;
let selectedSymbolCount = 0;

let instrumentCache = null;
let instrumentCacheTime = 0;

let signals = [];
let aiIdeas = [];

let aiReviewed = 0;
let aiApproved = 0;
let aiRejected = 0;
let aiUnavailable = 0;

let aiCallsThisScan = 0;
let aiIdeaCount = 0;

const aiCache = new Map();

// This cache exists only during the current scan.
// It prevents duplicate 15m and 5m requests.
let scanKlineCache = new Map();

const sleep = ms =>
  new Promise(resolve => setTimeout(resolve, ms));

const num = v =>
  Number.isFinite(Number(v)) ? Number(v) : 0;

const avg = a =>
  a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0;

const clamp = (v, lo, hi) =>
  Math.max(lo, Math.min(hi, v));

const round = (v, d = 2) =>
  Number(num(v).toFixed(d));

const positive = v =>
  Number.isFinite(Number(v)) && Number(v) > 0;

const median = a => {
  if (!a.length) return 0;

  const s = [...a].sort((x, y) => x - y);
  const m = Math.floor(s.length / 2);

  return s.length % 2
    ? s[m]
    : (s[m - 1] + s[m]) / 2;
};

const intervalMs = i =>
  Number(i) * 60000;

// ======================================================
// BYBIT REQUEST QUEUE
// ======================================================

let bybitQueue = Promise.resolve();
let lastBybitAt = 0;

async function waitBybitSlot() {
  let release;

  const previous = bybitQueue;

  bybitQueue = new Promise(resolve => {
    release = resolve;
  });

  await previous;

  const delay = Math.max(
    0,
    CFG.REQUEST_SPACING_MS -
      (Date.now() - lastBybitAt)
  );

  if (delay) await sleep(delay);

  lastBybitAt = Date.now();

  release();
}

async function requestJson(endpoint, params = {}) {
  const url =
    `${BYBIT}${endpoint}?${new URLSearchParams(params)}`;

  let last;

  for (
    let attempt = 0;
    attempt <= CFG.RETRIES;
    attempt++
  ) {
    try {
      await waitBybitSlot();

      const controller = new AbortController();

      const timer = setTimeout(
        () => controller.abort(),
        CFG.REQUEST_TIMEOUT
      );

      let response;
      let data;

      try {
        response = await fetch(url, {
          signal: controller.signal,
          headers: {
            "User-Agent": `FAROGH-Trader/${VERSION}`
          }
        });

        if (!response.ok) {
          const e = new Error(
            `HTTP ${response.status}`
          );

          e.retryable =
            response.status === 429 ||
            response.status >= 500;

          e.rateLimit = response.status === 429;

          throw e;
        }

        data = await response.json();

      } finally {
        clearTimeout(timer);
      }

      if (
        !data ||
        typeof data.retCode === "undefined"
      ) {
        throw new Error("INVALID BYBIT RESPONSE");
      }

      if (Number(data.retCode) !== 0) {
        const e = new Error(
          `BYBIT ${data.retCode}: ${data.retMsg}`
        );

        e.rateLimit =
          Number(data.retCode) === 10006;

        e.retryable = e.rateLimit;

        throw e;
      }

      return data.result || {};

    } catch (e) {
      last =
        e.name === "AbortError"
          ? new Error("BYBIT REQUEST TIMEOUT")
          : e;

      const retryable =
        last.rateLimit ||
        last.retryable ||
        last.message === "BYBIT REQUEST TIMEOUT" ||
        last.name === "TypeError";

      if (!retryable || attempt >= CFG.RETRIES) {
        break;
      }

      await sleep(
        last.rateLimit
          ? Math.min(2000 * 2 ** attempt, 8000)
          : 1000 * (attempt + 1)
      );
    }
  }

  throw last || new Error("BYBIT REQUEST FAILED");
}

// ======================================================
// SYMBOL SELECTION
// ======================================================

async function getValidSymbols() {
  if (
    instrumentCache &&
    Date.now() - instrumentCacheTime <
      CFG.INSTRUMENT_CACHE_MS
  ) {
    return instrumentCache;
  }

  const valid = new Map();

  let cursor = "";

  for (let page = 0; page < 10; page++) {
    const p = {
      category: "linear",
      limit: "1000"
    };

    if (cursor) p.cursor = cursor;

    const result = await requestJson(
      "/v5/market/instruments-info",
      p
    );

    for (const x of result.list || []) {
      const base = String(
        x.baseCoin || ""
      ).toUpperCase();

      if (
        x.status !== "Trading" ||
        x.contractType !== "LinearPerpetual" ||
        x.quoteCoin !== "USDT" ||
        x.settleCoin !== "USDT" ||
        !String(x.symbol || "").endsWith("USDT") ||
        !positive(x.priceFilter?.tickSize) ||
        !base ||
        BLOCKED_BASES.has(base)
      ) {
        continue;
      }

      valid.set(x.symbol, x);
    }

    cursor = result.nextPageCursor || "";

    if (!cursor) break;
  }

  if (!valid.size) {
    throw new Error(
      "NO_VALID_LINEAR_PERPETUAL_SYMBOLS"
    );
  }

  instrumentCache = valid;
  instrumentCacheTime = Date.now();

  return valid;
}

async function getTopSymbols() {
  const valid = await getValidSymbols();

  const result = await requestJson(
    "/v5/market/tickers",
    { category: "linear" }
  );

  const eligible = (result.list || [])
    .filter(x =>
      valid.has(x.symbol) &&
      num(x.turnover24h) >= CFG.MIN_TURNOVER &&
      positive(x.lastPrice)
    )
    .sort(
      (a, b) =>
        num(b.turnover24h) -
        num(a.turnover24h)
    );

  const map = new Map(
    eligible.map(x => [
      x.symbol,
      {
        ...x,
        instrument: valid.get(x.symbol)
      }
    ])
  );

  const selected = [];
  const seen = new Set();

  for (const s of CFG.PINNED) {
    const x = map.get(s);

    if (x && !seen.has(s)) {
      selected.push(x);
      seen.add(s);
    }
  }

  for (const x of eligible) {
    if (selected.length >= CFG.MAX_SYMBOLS) {
      break;
    }

    if (!seen.has(x.symbol)) {
      selected.push(x);
      seen.add(x.symbol);
    }
  }

  return selected.slice(0, CFG.MAX_SYMBOLS);
}

// ======================================================
// KLINE DATA — SCAN CACHE
// ======================================================

async function getKlines(symbol, interval) {
  const cacheKey = `${symbol}:${interval}`;

  // Reuse already requested candles in this scan.
  if (scanKlineCache.has(cacheKey)) {
    return scanKlineCache.get(cacheKey);
  }

  const task = (async () => {
    const r = await requestJson(
      "/v5/market/kline",
      {
        category: "linear",
        symbol,
        interval: String(interval),
        limit: String(CFG.KLINE_LIMIT)
      }
    );

    const duration = intervalMs(interval);
    const now = Date.now();

    return (r.list || [])
      .map(c => ({
        time: num(c[0]),
        open: num(c[1]),
        high: num(c[2]),
        low: num(c[3]),
        close: num(c[4]),
        volume: num(c[5]),
        turnover: num(c[6])
      }))
      .filter(c =>
        c.time > 0 &&
        c.time + duration <= now &&
        c.open > 0 &&
        c.close > 0 &&
        c.low > 0 &&
        c.high >= c.low &&
        c.high >= c.open &&
        c.high >= c.close &&
        c.low <= c.open &&
        c.low <= c.close
      )
      .sort((a, b) => a.time - b.time);
  })();

  scanKlineCache.set(cacheKey, task);

  try {
    return await task;

  } catch (e) {
    scanKlineCache.delete(cacheKey);
    throw e;
  }
}

// ======================================================
// TECHNICAL INDICATORS
// ======================================================

function EMA(values, period) {
  if (
    !Array.isArray(values) ||
    values.length < period ||
    period <= 0
  ) {
    return [];
  }

  const k = 2 / (period + 1);

  let v = avg(values.slice(0, period));

  const out = [v];

  for (let i = period; i < values.length; i++) {
    v = values[i] * k + v * (1 - k);
    out.push(v);
  }

  return out;
}

function RSI(values, period = 14) {
  if (values.length < period + 1) return 50;

  let g = 0;
  let l = 0;

  for (let i = 1; i <= period; i++) {
    const d = values[i] - values[i - 1];

    g += Math.max(d, 0);
    l += Math.max(-d, 0);
  }

  let ag = g / period;
  let al = l / period;

  for (let i = period + 1; i < values.length; i++) {
    const d = values[i] - values[i - 1];

    ag =
      (ag * (period - 1) + Math.max(d, 0)) /
      period;

    al =
      (al * (period - 1) + Math.max(-d, 0)) /
      period;
  }

  if (ag === 0 && al === 0) return 50;
  if (al === 0) return 100;
  if (ag === 0) return 0;

  return 100 - 100 / (1 + ag / al);
}

function ATR(candles, period = 14) {
  if (candles.length < period + 1) return 0;

  const tr = [];

  for (let i = 1; i < candles.length; i++) {
    const c = candles[i];
    const p = candles[i - 1];

    tr.push(
      Math.max(
        c.high - c.low,
        Math.abs(c.high - p.close),
        Math.abs(c.low - p.close)
      )
    );
  }

  let v = avg(tr.slice(0, period));

  for (let i = period; i < tr.length; i++) {
    v =
      (v * (period - 1) + tr[i]) /
      period;
  }

  return v;
}

function volumeRatio(c) {
  if (c.length < 22) return 0;

  const base = median(
    c.slice(-21, -1)
      .map(x => x.volume)
      .filter(x => x > 0)
  );

  return base > 0
    ? c.at(-1).volume / base
    : 0;
}

function candleQuality(c, side) {
  const range = c.high - c.low;

  if (range <= 0) return false;

  const body =
    Math.abs(c.close - c.open) / range;

  const pos =
    (c.close - c.low) / range;

  return side === "BUY"
    ? c.close > c.open &&
      body >= 0.5 &&
      pos >= 0.72
    : side === "SELL"
      ? c.close < c.open &&
        body >= 0.5 &&
        pos <= 0.28
      : false;
}

// ======================================================
// 1H TREND
// ======================================================

function analyzeTrend(c) {
  const closes = c.map(x => x.close);

  const e20 = EMA(closes, 20);
  const e50 = EMA(closes, 50);

  if (e20.length < 6 || e50.length < 6) {
    return {
      side: "WAIT",
      bias: "NEUTRAL",
      score: 0,
      ema20: 0,
      ema50: 0,
      slope: 0,
      separation: 0
    };
  }

  const a = e20.at(-1);
  const b = e50.at(-1);

  const slope = a / e20.at(-5) - 1;
  const p = closes.at(-1);

  const bull =
    p > a &&
    a > b &&
    slope > 0.0003;

  const bear =
    p < a &&
    a < b &&
    slope < -0.0003;

  return {
    side: bull ? "BUY" : bear ? "SELL" : "WAIT",

    bias:
      bull
        ? "BULLISH"
        : bear
          ? "BEARISH"
          : p > a && a > b
            ? "BULLISH"
            : p < a && a < b
              ? "BEARISH"
              : "NEUTRAL",

    score: bull || bear ? 25 : 0,

    ema20: a,
    ema50: b,
    slope,

    separation:
      b > 0
        ? Math.abs(a - b) / b
        : 0
  };
}

// ======================================================
// SWINGS AND 15M STRUCTURE
// ======================================================

function findSwings(c) {
  const highs = [];
  const lows = [];

  for (
    let i = CFG.SWING_LEFT;
    i < c.length - CFG.SWING_RIGHT;
    i++
  ) {
    let hi = true;
    let lo = true;

    for (
      let j = i - CFG.SWING_LEFT;
      j <= i + CFG.SWING_RIGHT;
      j++
    ) {
      if (j === i) continue;

      if (c[j].high >= c[i].high) hi = false;
      if (c[j].low <= c[i].low) lo = false;
    }

    if (hi) {
      highs.push({
        price: c[i].high,
        index: i,
        time: c[i].time
      });
    }

    if (lo) {
      lows.push({
        price: c[i].low,
        index: i,
        time: c[i].time
      });
    }
  }

  return { highs, lows };
}

function analyzeStructure(c, side) {
  if (c.length < 30 || side === "WAIT") {
    return {
      confirmed: false,
      score: 0,
      support: 0,
      resistance: 0,
      bos: false,
      reason: "INSUFFICIENT_STRUCTURE"
    };
  }

  const current = c.at(-1);
  const history = c.slice(0, -1);

  const price = current.close;
  const atr = ATR(c, 14);

  if (!atr || !positive(price)) {
    return {
      confirmed: false,
      score: 0,
      support: 0,
      resistance: 0,
      bos: false
    };
  }

  const ema =
    EMA(c.map(x => x.close), 20).at(-1) || 0;

  const sw = findSwings(history);

  const fresh = a =>
    a.filter(
      x =>
        history.length - 1 - x.index <=
        CFG.MAX_SWING_AGE
    );

  const highs = fresh(sw.highs);
  const lows = fresh(sw.lows);

  const supports = lows
    .filter(x =>
      price - x.price >=
        atr * CFG.MIN_STRUCTURE_DISTANCE_ATR &&
      price - x.price <=
        atr * CFG.MAX_STRUCTURE_DISTANCE_ATR
    )
    .sort((a, b) => b.price - a.price);

  const resistances = highs
    .filter(x =>
      x.price - price >=
        atr * CFG.MIN_STRUCTURE_DISTANCE_ATR &&
      x.price - price <=
        atr * CFG.MAX_STRUCTURE_DISTANCE_ATR
    )
    .sort((a, b) => a.price - b.price);

  let broken = 0;
  let dist = 0;
  let quality = false;
  let bos = false;

  if (side === "BUY") {
    const x = highs
      .filter(x =>
        x.index >=
          history.length - CFG.MAX_SWING_AGE &&
        current.close > x.price
      )
      .sort((a, b) => b.index - a.index)[0];

    if (x) {
      broken = x.price;
      dist = current.close - x.price;

      quality =
        current.close > current.open &&
        current.close > ema &&
        candleQuality(current, "BUY");

      bos =
        dist >= atr * CFG.BOS_BUFFER_ATR &&
        dist <= atr * CFG.MAX_BOS_EXTENSION_ATR &&
        quality;
    }

  } else {
    const x = lows
      .filter(x =>
        x.index >=
          history.length - CFG.MAX_SWING_AGE &&
        current.close < x.price
      )
      .sort((a, b) => b.index - a.index)[0];

    if (x) {
      broken = x.price;
      dist = x.price - current.close;

      quality =
        current.close < current.open &&
        current.close < ema &&
        candleQuality(current, "SELL");

      bos =
        dist >= atr * CFG.BOS_BUFFER_ATR &&
        dist <= atr * CFG.MAX_BOS_EXTENSION_ATR &&
        quality;
    }
  }

  return {
    confirmed: bos,
    score: bos ? 20 : 0,
    bos,

    support: supports[0]?.price || 0,
    resistance: resistances[0]?.price || 0,

    ema20: ema,
    atr15m: atr,

    lastSwingHigh: highs.at(-1)?.price || 0,
    lastSwingLow: lows.at(-1)?.price || 0,

    brokenLevel: broken,
    breakoutDistance: dist,

    quality,

    swingHighCount: highs.length,
    swingLowCount: lows.length
  };
}

// ======================================================
// 5M ENTRY
// ======================================================

function analyzeEntry(c, side) {
  const last = c.at(-1);
  const time = last?.time || 0;

  if (c.length < 22 || !last || side === "WAIT") {
    return {
      confirmed: false,
      score: 0,
      candleTime: time,
      entry: 0,
      extensionOK: false
    };
  }

  const prev = c.slice(-6, -1);

  const ph = Math.max(
    ...prev.map(x => x.high)
  );

  const pl = Math.min(
    ...prev.map(x => x.low)
  );

  const atr = ATR(c, 14);

  if (!atr) {
    return {
      confirmed: false,
      score: 0,
      candleTime: time,
      entry: 0,
      extensionOK: false
    };
  }

  const level =
    side === "BUY" ? ph : pl;

  const breakout =
    side === "BUY"
      ? last.close > ph &&
        candleQuality(last, side)
      : last.close < pl &&
        candleQuality(last, side);

  const extension =
    Math.abs(last.close - level);

  const extensionOK =
    extension <=
    atr * CFG.MAX_ENTRY_EXTENSION_ATR;

  const confirmed =
    breakout && extensionOK;

  return {
    confirmed,
    score: confirmed ? 20 : 0,

    candleTime: time,

    entry: confirmed ? last.close : 0,

    previousHigh: ph,
    previousLow: pl,

    breakoutLevel: level,

    extension,
    atr5m: atr,

    extensionOK
  };
}

// ======================================================
// SCORE AND RISK
// ======================================================

function rsiScore(r, side) {
  return side === "BUY"
    ? r >= 50 && r <= 68
      ? 10
      : 0
    : side === "SELL"
      ? r >= 32 && r <= 50
        ? 10
        : 0
      : 0;
}

function priceDecimals(t) {
  const s = String(t).toLowerCase();

  return s.includes("e-")
    ? Number(s.split("e-")[1])
    : s.includes(".")
      ? s.split(".")[1].length
      : 0;
}

function roundPrice(p, t, mode = "nearest") {
  const step = num(t);

  if (!step || !Number.isFinite(p)) {
    return p;
  }

  const u = p / step;

  const ru =
    mode === "floor"
      ? Math.floor(u + 1e-10)
      : mode === "ceil"
        ? Math.ceil(u - 1e-10)
        : Math.round(u);

  return Number(
    (ru * step).toFixed(priceDecimals(t))
  );
}

function buildRisk(side, entry, atr, tick) {
  if (
    !positive(entry) ||
    !positive(atr) ||
    !positive(tick)
  ) {
    return null;
  }

  const risk = atr * CFG.ATR_STOP;

  let sl;
  let t1;
  let t2;
  let t3;

  if (side === "BUY") {
    sl = roundPrice(entry - risk, tick, "floor");

    t1 = roundPrice(entry + risk, tick, "ceil");
    t2 = roundPrice(entry + 2 * risk, tick, "ceil");
    t3 = roundPrice(entry + 3 * risk, tick, "ceil");

    if (
      !(
        sl > 0 &&
        sl < entry &&
        entry < t1 &&
        t1 < t2 &&
        t2 < t3
      )
    ) {
      return null;
    }

  } else if (side === "SELL") {
    sl = roundPrice(entry + risk, tick, "ceil");

    t1 = roundPrice(entry - risk, tick, "floor");
    t2 = roundPrice(entry - 2 * risk, tick, "floor");
    t3 = roundPrice(entry - 3 * risk, tick, "floor");

    if (
      !(
        sl > entry &&
        entry > t1 &&
        t1 > t2 &&
        t2 > t3 &&
        t3 > 0
      )
    ) {
      return null;
    }

  } else {
    return null;
  }

  return {
    entry,
    stopLoss: sl,
    tp1: t1,
    tp2: t2,
    tp3: t3,
    risk
  };
}

function scoreFor(
  t,
  s,
  e,
  v,
  r,
  atrPct,
  side
) {
  let n = t.score + s.score + e.score;

  if (v >= CFG.MIN_VOLUME_RATIO) {
    n += 15;
  }

  n += rsiScore(r, side);

  if (
    atrPct >= CFG.MIN_ATR_PERCENT &&
    atrPct <= CFG.MAX_ATR_PERCENT
  ) {
    n += 10;
  }

  return clamp(Math.round(n), 0, 100);
}

// ======================================================
// BLANK SIGNAL
// ======================================================

function blank(item, status, reason, extra = {}) {
  return {
    symbol: item.symbol,

    side: "WAIT",
    signal: "WAIT",
    candidateSide: "WAIT",

    trend: "WAIT",
    trendBias: "NEUTRAL",

    status,
    reason,

    score: 0,

    ready: false,
    special: false,

    price: num(item.lastPrice),

    entry: 0,
    stopLoss: 0,
    sl: 0,

    tp1: 0,
    tp2: 0,
    tp3: 0,

    rsi: 0,
    atr: 0,
    atrPercent: 0,
    volumeRatio: 0,

    trendScore: 0,

    structureConfirmed: false,
    entryConfirmed: false,
    bos: false,

    support: 0,
    resistance: 0,

    candleTime: 0,

    turnover24h: num(item.turnover24h),

    updatedAt: new Date().toISOString(),

    ...extra
  };
}

// ======================================================
// MAIN TECHNICAL ANALYSIS
// ======================================================

async function analyzeSymbol(item) {
  try {
    const [h1, m15, m5] = await Promise.all([
      getKlines(item.symbol, "60"),
      getKlines(item.symbol, "15"),
      getKlines(item.symbol, "5")
    ]);

    if (
      h1.length < 60 ||
      m15.length < 30 ||
      m5.length < 30
    ) {
      return blank(
        item,
        "WAIT_DATA",
        "داده کافی از کندل‌های بسته‌شده دریافت نشد",
        {
          candles: {
            h1: h1.length,
            m15: m15.length,
            m5: m5.length
          }
        }
      );
    }

    const closedPrice = m5.at(-1).close;

    const livePrice =
      num(item.lastPrice) || closedPrice;

    const trend = analyzeTrend(h1);

    const side = trend.side;

    const structure =
      analyzeStructure(m15, side);

    const entrySig =
      analyzeEntry(m5, side);

    const rsi =
      RSI(m5.map(x => x.close), 14);

    const atr = ATR(m5, 14);

    const vol = volumeRatio(m5);

    const atrPct =
      closedPrice > 0
        ? atr / closedPrice * 100
        : 0;

    const score = scoreFor(
      trend,
      structure,
      entrySig,
      vol,
      rsi,
      atrPct,
      side
    );

    const dist =
      entrySig.confirmed && atr > 0
        ? Math.abs(
            livePrice - entrySig.entry
          ) / atr
        : null;

    const fresh =
      entrySig.confirmed &&
      dist !== null &&
      dist <= CFG.MAX_ENTRY_DISTANCE_ATR;

    const volOK =
      vol >= CFG.MIN_VOLUME_RATIO;

    const atrOK =
      atrPct >= CFG.MIN_ATR_PERCENT &&
      atrPct <= CFG.MAX_ATR_PERCENT;

    let ready =
      side !== "WAIT" &&
      structure.confirmed &&
      entrySig.confirmed &&
      fresh &&
      volOK &&
      atrOK &&
      score >= CFG.MIN_SCORE;

    let levels = null;

    if (ready) {
      const tick = num(
        item.instrument?.priceFilter?.tickSize
      );

      const entry = roundPrice(
        entrySig.entry,
        tick
      );

      levels = buildRisk(
        side,
        entry,
        atr,
        tick
      );

      if (!levels) ready = false;
    }

    let status = "WAIT_SCORE";

    let reason =
      "امتیاز همگرایی به حداقل لازم نرسیده است";

    if (side === "WAIT") {
      status = "WAIT_TREND";
      reason =
        "روند یک‌ساعته هم‌جهت و شفاف نیست";

    } else if (!structure.confirmed) {
      status = "WAIT_STRUCTURE";
      reason =
        "در انتظار شکست معتبر ساختار ۱۵ دقیقه";

    } else if (!entrySig.confirmed) {
      status = "WAIT_ENTRY";
      reason =
        "در انتظار شکست تأییدشده ۵ دقیقه";

    } else if (!fresh) {
      status = "WAIT_LATE";
      reason =
        "قیمت از محدوده مناسب ورود فاصله گرفته است";

    } else if (!volOK) {
      status = "WAIT_VOLUME";
      reason =
        "حجم معاملات نسبت به میانگین کافی نیست";

    } else if (!atrOK) {
      status = "WAIT_VOLATILITY";
      reason =
        "نوسان بازار خارج از محدوده فیلتر است";

    } else if (score < CFG.MIN_SCORE) {
      status = "WAIT_SCORE";
      reason =
        "امتیاز همگرایی به حداقل لازم نرسیده است";

    } else if (!levels) {
      status = "WAIT_RISK";
      reason =
        "اعتبارسنجی حد ضرر و اهداف نامعتبر بود";

    } else if (ready) {
      status = "TECH_READY";
      reason =
        "فیلترهای فنی تأیید شده‌اند؛ در انتظار بررسی AI";
    }

    return {
      symbol: item.symbol,

      side: "WAIT",
      signal: "WAIT",

      candidateSide: side,

      status,
      reason,

      score,

      ready: false,
      technicalReady: ready,

      special: false,

      price: livePrice,
      closedPrice,

      entry: levels?.entry || 0,

      stopLoss: levels?.stopLoss || 0,
      sl: levels?.stopLoss || 0,

      tp1: levels?.tp1 || 0,
      tp2: levels?.tp2 || 0,
      tp3: levels?.tp3 || 0,

      rsi: round(rsi, 2),

      atr: Number(atr.toPrecision(7)),

      atrPercent: round(atrPct, 3),

      volumeRatio: round(vol, 2),

      entryDistanceAtr:
        dist === null ? null : round(dist, 3),

      entryFresh: fresh,

      trend: side,
      trendBias: trend.bias,

      trendScore: trend.score,

      trendSlope: round(
        trend.slope * 100,
        4
      ),

      trendSeparation: round(
        trend.separation * 100,
        4
      ),

      ema20_1h: trend.ema20,
      ema50_1h: trend.ema50,

      structureConfirmed: structure.confirmed,
      entryConfirmed: entrySig.confirmed,

      bos: structure.bos,

      support: structure.support,
      resistance: structure.resistance,

      lastSwingHigh: structure.lastSwingHigh,
      lastSwingLow: structure.lastSwingLow,

      brokenLevel: structure.brokenLevel,

      structureBreakoutDistance:
        structure.breakoutDistance,

      structureQuality: structure.quality,

      candleTime: entrySig.candleTime,

      turnover24h: num(item.turnover24h),

      tickSize: num(
        item.instrument?.priceFilter?.tickSize
      ),

      candles: {
        h1: h1.length,
        m15: m15.length,
        m5: m5.length
      },

      updatedAt: new Date().toISOString()
    };

  } catch (e) {
    scanErrors++;

    console.error(
      `ANALYSIS ERROR ${item.symbol}:`,
      e.message
    );

    return blank(
      item,
      "WAIT_ERROR",
      "خطا در دریافت یا تحلیل داده",
      { detail: e.message }
    );
  }
}

// ======================================================
// INDEPENDENT AI IDEA TECHNICAL CANDIDATES
// Uses cached 15m and 5m data.
// No duplicate Bybit candle requests.
// ======================================================

async function buildIdeaCandidates(
  item,
  baseSignal
) {
  if (
    !baseSignal ||
    !baseSignal.candles ||
    baseSignal.candles.m15 < 30
  ) {
    return [];
  }

  const [m15, m5] = await Promise.all([
    getKlines(item.symbol, "15"),
    getKlines(item.symbol, "5")
  ]);

  if (m15.length < 30 || m5.length < 30) {
    return [];
  }

  const out = [];

  const h1Side = baseSignal.trend;

  for (const side of ["BUY", "SELL"]) {
    const st = analyzeStructure(m15, side);

    const en = analyzeEntry(m5, side);

    const atr = ATR(m5, 14);

    const rsi =
      RSI(m5.map(x => x.close), 14);

    const vr = volumeRatio(m5);

    const price =
      num(item.lastPrice) ||
      m5.at(-1)?.close ||
      0;

    const atrPct =
      price > 0
        ? atr / price * 100
        : 0;

    const dist =
      en.confirmed && atr > 0
        ? Math.abs(price - en.entry) / atr
        : Infinity;

    const tick = num(
      item.instrument?.priceFilter?.tickSize
    );

    const levels =
      en.confirmed
        ? buildRisk(
            side,
            roundPrice(en.entry, tick),
            atr,
            tick
          )
        : null;

    const aligned = h1Side === side;

    const volOK =
      vr >= CFG.MIN_VOLUME_RATIO;

    const atrOK =
      atrPct >= CFG.MIN_ATR_PERCENT &&
      atrPct <= CFG.MAX_ATR_PERCENT;

    const tradable =
      aligned &&
      st.confirmed &&
      en.confirmed &&
      dist <= CFG.MAX_ENTRY_DISTANCE_ATR &&
      volOK &&
      atrOK &&
      !!levels;

    out.push({
      side,

      aligned,

      structureConfirmed: st.confirmed,
      entryConfirmed: en.confirmed,

      volumeOK: volOK,
      volatilityOK: atrOK,

      entryFresh:
        dist <= CFG.MAX_ENTRY_DISTANCE_ATR,

      rsi: round(rsi, 2),

      volumeRatio: round(vr, 2),

      atrPercent: round(atrPct, 3),

      candleTime: en.candleTime,

      entry: levels?.entry || 0,

      stopLoss: levels?.stopLoss || 0,

      tp1: levels?.tp1 || 0,
      tp2: levels?.tp2 || 0,
      tp3: levels?.tp3 || 0,

      tradable,
      watchOnly: !tradable,

      reasonFlags: [
        !aligned ? "OPPOSITE_TO_1H" : null,
        !st.confirmed ? "NO_15M_BOS" : null,
        !en.confirmed ? "NO_5M_TRIGGER" : null,
        !volOK ? "LOW_VOLUME" : null,
        !atrOK ? "ATR_OUT_OF_RANGE" : null,
        dist > CFG.MAX_ENTRY_DISTANCE_ATR
          ? "ENTRY_TOO_LATE"
          : null,
        !levels ? "INVALID_RISK" : null
      ].filter(Boolean)
    });
  }

  return out;
}

// ======================================================
// CONCURRENCY CONTROL
// ======================================================

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);

  let index = 0;

  async function runner() {
    while (true) {
      const i = index++;

      if (i >= items.length) return;

      try {
        results[i] = await worker(items[i]);

      } catch (e) {
        scanErrors++;

        results[i] = blank(
          items[i],
          "WAIT_ERROR",
          e.message
        );
      }
    }
  }

  await Promise.all(
    Array.from(
      {
        length: Math.min(limit, items.length)
      },
      runner
    )
  );

    return results;
}

  // ======================================================
// GROQ CHAT COMPLETIONS API
// ======================================================

const AI_SCHEMA = {
  type: "object",
  additionalProperties: false,

  properties: {
    decision: {
      type: "string",
      enum: [
        "APPROVE",
        "REJECT",
        "BUY",
        "SELL",
        "WAIT"
      ]
    },

    reason_fa: {
      type: "string"
    },

    risk_flags: {
      type: "array",
      items: {
        type: "string"
      }
    }
  },

  required: [
    "decision",
    "reason_fa",
    "risk_flags"
  ]
};

async function callAI(reviewType, payload) {
  if (!GROQ_API_KEY) {
    return {
      ok: false,
      error: "GROQ_NOT_CONFIGURED"
    };
  }

  const allowedDecisions =
    reviewType === "PRO"
      ? ["APPROVE", "REJECT"]
      : ["BUY", "SELL", "WAIT"];

  const cacheKey = crypto
    .createHash("sha256")
    .update(
      reviewType +
      JSON.stringify(payload)
    )
    .digest("hex");

  // استفاده از پاسخ ذخیره‌شده
  const cached = aiCache.get(cacheKey);

  if (
    cached &&
    Date.now() - cached.time < CFG.AI_CACHE_MS
  ) {
    return cached.data;
  }

  // کنترل تعداد درخواست‌های واقعی AI
  if (
    aiCallsThisScan >= CFG.AI_MAX_CALLS_PER_SCAN
  ) {
    return {
      ok: false,
      error: "AI_BUDGET_EXHAUSTED"
    };
  }

  aiCallsThisScan++;

  const instruction =
    reviewType === "PRO"
      ? `
You are a strict crypto futures risk reviewer.

Review the technical trading candidate.

Return APPROVE only when:
- Trend and market structure agree.
- Entry is not extended.
- Stop loss is valid.
- Risk and reward are reasonable.
- No major warning exists.

Otherwise return REJECT.

Return JSON only:
{
  "decision": "APPROVE or REJECT",
  "reason_fa": "دلیل کوتاه فارسی",
  "risk_flags": []
}
`
      : `
You are a crypto futures opportunity analyst.

Choose the best decision:
BUY, SELL, or WAIT.

Do not invent prices.
Do not approve incomplete setups.
Be conservative.

Return JSON only:
{
  "decision": "BUY or SELL or WAIT",
  "reason_fa": "دلیل کوتاه فارسی",
  "risk_flags": []
}
`;

  const controller = new AbortController();

  const timer = setTimeout(
    () => controller.abort(),
    CFG.GROQ_TIMEOUT
  );

  try {
    const response = await fetch(
      GROQ_URL,
      {
        method: "POST",

        headers: {
          "Authorization": `Bearer ${GROQ_API_KEY}`,
          "Content-Type": "application/json"
        },

        body: JSON.stringify({
          model: GROQ_MODEL,

          temperature: 0,

          max_tokens: 1000,
reasoning_effort: "low",

          response_format: {
  type: "json_schema",
  json_schema: {
    name: "farogh_ai_decision",
    strict: true,
    schema: AI_SCHEMA
  }
},

          messages: [
            {
              role: "system",
              content: instruction
            },
            {
              role: "user",
              content: JSON.stringify(payload)
            }
          ]
        }),

        signal: controller.signal
      }
    );

    if (!response.ok) {
  const errorBody = await response.text();

  console.error(
    "GROQ HTTP ERROR:",
    response.status,
    errorBody.slice(0, 1500)
  );

  return {
    ok: false,
    error: `GROQ_HTTP_${response.status}`
  };
}

    const raw = await response.json();

    let content =
      raw?.choices?.[0]?.message?.content;

    // پشتیبانی از پاسخ متنی یا آرایه‌ای
    if (Array.isArray(content)) {
      content = content
        .map(item => {
          if (typeof item === "string") {
            return item;
          }

          return item?.text || "";
        })
        .join("");
    }

    if (typeof content !== "string" || !content.trim()) {
      return {
        ok: false,
        error: "GROQ_EMPTY_RESPONSE"
      };
    }

    // حذف علامت‌های احتمالی Markdown
    content = content
      .trim()
      .replace(/^```json\s*/i, "")
      .replace(/^```\s*/i, "")
      .replace(/\s*```$/, "");

    let parsed;

    try {
      parsed = JSON.parse(content);
    } catch (error) {
      console.error("GROQ JSON PARSE ERROR");

      return {
        ok: false,
        error: "GROQ_INVALID_JSON"
      };
    }

    const decision =
      String(parsed.decision || "")
        .trim()
        .toUpperCase();

    if (!allowedDecisions.includes(decision)) {
      return {
        ok: false,
        error: "GROQ_INVALID_DECISION"
      };
    }

    const reason =
      typeof parsed.reason_fa === "string"
        ? parsed.reason_fa.slice(0, 500)
        : "";

    const riskFlags =
      Array.isArray(parsed.risk_flags)
        ? parsed.risk_flags
            .filter(item => typeof item === "string")
            .slice(0, 10)
            .map(item => item.slice(0, 120))
        : [];

    const result = {
      ok: true,
      decision,
      reason_fa: reason,
      risk_flags: riskFlags
    };

    // ذخیره پاسخ معتبر
    aiCache.set(cacheKey, {
      time: Date.now(),
      data: result
    });

    return result;

  } catch (error) {

    if (error.name === "AbortError") {
      console.error("GROQ TIMEOUT");

      return {
        ok: false,
        error: "GROQ_TIMEOUT"
      };
    }

    console.error(
      "GROQ NETWORK ERROR:",
      error.message
    );

    return {
      ok: false,
      error: "GROQ_NETWORK_ERROR"
    };

  } finally {

    clearTimeout(timer);

  }
}



// ======================================================
// PRO REVIEW
// ======================================================

async function reviewPro(s) {
  if (!s.technicalReady) return s;

  try {
    const ai = await callAI("PRO", {
      type: "PRO_SIGNAL",

      symbol: s.symbol,
      side: s.candidateSide,

      score: s.score,

      trend: s.trend,
      trendBias: s.trendBias,

      structureConfirmed:
        s.structureConfirmed,

      entryConfirmed:
        s.entryConfirmed,

      entryFresh:
        s.entryFresh,

      entryDistanceAtr:
        s.entryDistanceAtr,

      volumeRatio:
        s.volumeRatio,

      atrPercent:
        s.atrPercent,

      rsi: s.rsi,

      entry: s.entry,
      stopLoss: s.stopLoss,

      tp1: s.tp1,
      tp2: s.tp2,
      tp3: s.tp3,

      candleTime: s.candleTime
    });

    aiReviewed++;

    if (ai.decision === "APPROVE") {
      aiApproved++;

      return {
        ...s,

        side: s.candidateSide,
        signal: s.candidateSide,

        status: "READY",
        ready: true,

        special:
          s.score >= CFG.SPECIAL_SCORE,

        ai: {
          decision: "APPROVE",
          reason_fa: ai.reason_fa,
          risk_flags: ai.risk_flags
        }
      };
    }

    aiRejected++;

    return {
      ...s,

      status: "AI_REJECTED",

      reason:
        "فیلتر فنی برقرار بود اما هوش مصنوعی تأیید نکرد",

      ai
    };

  } catch (e) {
    aiUnavailable++;

    console.error(
      "PRO AI REVIEW:",
      e.message
    );

    return {
      ...s,

      status: "AI_UNAVAILABLE",

      reason:
        "هوش مصنوعی در دسترس نیست؛ سیگنال قابل معامله نیست",

      ai: safeNoAI(e.message)
    };
  }
}

// ======================================================
// AI IDEA REVIEW
// ======================================================

async function reviewIdea(item, base) {
  try {
    // Uses scanKlineCache; no duplicate 15m/5m requests.
    const candidates =
      await buildIdeaCandidates(item, base);

    const candleTime = Math.max(
      0,
      ...candidates.map(
        x => x.candleTime || 0
      )
    );

    const ai = await callAI("IDEA", {
      type: "AI_IDEA",

      symbol: item.symbol,

      price: num(item.lastPrice),

      oneHourTrend: base.trend,
      oneHourBias: base.trendBias,

      candidates: candidates.map(x => ({
        side: x.side,

        aligned: x.aligned,

        structureConfirmed:
          x.structureConfirmed,

        entryConfirmed:
          x.entryConfirmed,

        volumeOK: x.volumeOK,
        volatilityOK: x.volatilityOK,

        entryFresh: x.entryFresh,

        rsi: x.rsi,
        volumeRatio: x.volumeRatio,
        atrPercent: x.atrPercent,

        reasonFlags: x.reasonFlags
      })),

      candleTime
    });

    aiReviewed++;

    const chosen = candidates.find(
      x => x.side === ai.decision
    );

    const tradable = !!chosen?.tradable;

    if (
      ai.decision === "BUY" ||
      ai.decision === "SELL"
    ) {
      aiIdeaCount++;
    }

    return {
      symbol: item.symbol,

      type: "AI_IDEA",

      decision: ai.decision,

      side:
        ai.decision === "BUY" ||
        ai.decision === "SELL"
          ? ai.decision
          : "WAIT",

      status:
        tradable ? "READY" : "WATCH",

      tradable,
      watchOnly: !tradable,

      reason_fa: ai.reason_fa,

      risk_flags: [
        ...(ai.risk_flags || []),
        ...(chosen?.reasonFlags || [])
      ],

      entry:
        tradable ? chosen.entry : 0,

      stopLoss:
        tradable ? chosen.stopLoss : 0,

      tp1:
        tradable ? chosen.tp1 : 0,

      tp2:
        tradable ? chosen.tp2 : 0,

      tp3:
        tradable ? chosen.tp3 : 0,

      candleTime:
        chosen?.candleTime || candleTime,

      technical: chosen
        ? {
            aligned: chosen.aligned,

            structureConfirmed:
              chosen.structureConfirmed,

            entryConfirmed:
              chosen.entryConfirmed,

            volumeOK:
              chosen.volumeOK,

            volatilityOK:
              chosen.volatilityOK,

            entryFresh:
              chosen.entryFresh
          }
        : null,

      updatedAt: new Date().toISOString()
    };

  } catch (e) {
    aiUnavailable++;

    console.error(
      "AI IDEA ERROR:",
      item.symbol,
      e.message
    );

    return {
      symbol: item.symbol,

      type: "AI_IDEA",

      decision: "WAIT",
      side: "WAIT",

      status: "UNAVAILABLE",

      tradable: false,
      watchOnly: true,

      reason_fa:
        "تحلیل مستقل هوش مصنوعی انجام نشد",

      risk_flags: [e.message],

      entry: 0,
      stopLoss: 0,

      tp1: 0,
      tp2: 0,
      tp3: 0
    };
  }
}

// ======================================================
// PUSH NOTIFICATIONS
// ======================================================

function alertKey(s) {
  return [
    s.symbol,
    s.side,
    s.candleTime
  ].join("_");
}

async function sendPush(s) {
  if (
    !pushConfigured ||
    !subscriptions.length ||
    !s.ready ||
    s.status !== "READY" ||
    s.ai?.decision !== "APPROVE"
  ) {
    return;
  }

  const key = alertKey(s);

  if (sentAlerts.includes(key)) return;

  const payload = JSON.stringify({
    title: `FAROGH Trader PRO | ${s.side}`,

    body:
      `${s.symbol} | Score ${s.score}/100\n` +
      `Entry: ${s.entry}\n` +
      `SL: ${s.stopLoss}\n` +
      `TP1: ${s.tp1}`,

    tag: key,

    url: "https://kia20k.github.io/FAR-Trader/"
  });

  const keep = [];

  let sent = 0;

  for (const sub of subscriptions) {
    try {
      await webpush.sendNotification(
        sub,
        payload
      );

      sent++;

      keep.push(sub);

    } catch (e) {
      if (
        e.statusCode !== 404 &&
        e.statusCode !== 410
      ) {
        keep.push(sub);
      }
    }
  }

  subscriptions = keep;

  saveJson(
    SUB_FILE,
    subscriptions
  );

  if (sent) {
    sentAlerts.push(key);

    sentAlerts = sentAlerts.slice(
      -CFG.ALERT_CACHE_LIMIT
    );

    saveJson(
      ALERT_FILE,
      sentAlerts
    );
  }
}

// ======================================================
// MAIN SCAN
// ======================================================

async function runScan() {
  if (scanning) {
    return {
      success: false,
      message: "SCAN_ALREADY_RUNNING"
    };
  }

  scanning = true;

  const started = Date.now();

  // Reset scan-specific cache.
  scanKlineCache = new Map();

  scanErrors = 0;

  aiReviewed = 0;
  aiApproved = 0;
  aiRejected = 0;
  aiUnavailable = 0;

  aiCallsThisScan = 0;
  aiIdeaCount = 0;

  try {
    const top = await getTopSymbols();

    selectedSymbolCount = top.length;

    // Technical analysis of selected symbols.
    const results = await mapLimit(
      top,
      CFG.CONCURRENCY,
      analyzeSymbol
    );

    const technical = results.filter(Boolean);

    // --------------------------------------------------
    // PRO: maximum 4 AI reviews per scan.
    // --------------------------------------------------

    const proCandidates = technical
      .filter(x => x.technicalReady)
      .sort((a, b) => b.score - a.score)
      .slice(0, CFG.PRO_MAX_CALLS_PER_SCAN);

    const proSet = new Set(
      proCandidates.map(x => x.symbol)
    );

    const reviewedPro = [];

    // Keep AI calls sequential to avoid request bursts.
    for (const s of proCandidates) {
      reviewedPro.push(
        await reviewPro(s)
      );
    }

    signals = technical
      .map(s =>
        proSet.has(s.symbol)
          ? reviewedPro.find(
              x => x.symbol === s.symbol
            )
          : s
      )
      .map(s =>
        s.status === "TECH_READY" && !s.ready
          ? {
              ...s,

              status: "AI_PENDING",

              reason:
                "در انتظار بررسی هوش مصنوعی در نوبت بعدی",

              ready: false
            }
          : s
      )
      .sort((a, b) =>
        (b.ready ? 1 : 0) -
          (a.ready ? 1 : 0) ||
        b.score - a.score ||
        num(b.turnover24h) -
          num(a.turnover24h)
      );

    // --------------------------------------------------
    // AI IDEA: reserve up to 2 remaining AI calls.
    // Total AI budget is 6.
    // --------------------------------------------------

    const remaining = Math.max(
      0,
      CFG.AI_MAX_CALLS_PER_SCAN -
        aiCallsThisScan
    );

    const ideaPool = technical
      .filter(x =>
        x.status !== "WAIT_ERROR" &&
        x.status !== "WAIT_DATA"
      )
      .sort((a, b) => b.score - a.score)
      .slice(
        0,
        Math.min(
          CFG.AI_MAX_IDEAS_PER_SCAN,
          remaining
        )
      );

    aiIdeas = [];

    for (const base of ideaPool) {
      const item = top.find(
        x => x.symbol === base.symbol
      );

      if (item) {
        aiIdeas.push(
          await reviewIdea(item, base)
        );
      }
    }

    // Send notifications only for AI-approved PRO signals.
    for (const s of signals.filter(x => x.ready)) {
      await sendPush(s);
    }

    lastScan = new Date().toISOString();

    lastSuccessfulScan = lastScan;

    scanCount++;

    scanDurationMs = Date.now() - started;

    lastError = null;
    dataStale = false;

    console.log(
      `SCAN ${scanCount} | ` +
      `symbols ${selectedSymbolCount} | ` +
      `PRO READY ${signals.filter(x => x.ready).length} | ` +
      `AI calls ${aiCallsThisScan} | ` +
      `KLINE CACHE ${scanKlineCache.size} | ` +
      `${scanDurationMs}ms`
    );

    return {
      success: true,

      count: signals.length,

      selectedSymbols: selectedSymbolCount
    };

  } catch (e) {
    lastError = e.message;

    dataStale = true;

    console.error(
      "SCAN ERROR:",
      e.message
    );

    return {
      success: false,
      error: e.message
    };

  } finally {
    scanning = false;
  }
}

// ======================================================
// STATUS
// ======================================================

function getStatus() {
  const ready = signals.filter(
    x => x.ready
  );

  const counts = {};

  for (const s of signals) {
    counts[s.status] =
      (counts[s.status] || 0) + 1;
  }

  return {
    online: true,

    name: "FAROGH Trader PRO",

    version: VERSION,

    scanning,

    lastScan,
    lastSuccessfulScan,

    error: lastError,

    dataStale,

    scanErrors,

    signalCount: signals.length,

    tradableSignals: ready.length,

    watchSignals:
      signals.length - ready.length,

    strongSignals: ready.filter(
      x => x.score >= CFG.MIN_SCORE
    ).length,

    specialSignals: ready.filter(
      x => x.special
    ).length,

    symbols: selectedSymbolCount,

    maxSymbols: CFG.MAX_SYMBOLS,

    scanCount,

    scanDurationMs,

    pushConfigured,

    subscriptions: subscriptions.length,

    interval: CFG.SCAN_MS,

    minScore: CFG.MIN_SCORE,

    specialScore: CFG.SPECIAL_SCORE,

    statusCounts: counts,

    engine: "RULE_BASED_PLUS_GROQ",

    autoTrading: false,

    aiConfigured:
      Boolean(process.env.GROQ_API_KEY),

    aiEnabled:
      Boolean(process.env.GROQ_API_KEY),

    aiProvider: "GROQ",

    aiModel: GROQ_MODEL,

    aiReviewed,
    aiApproved,
    aiRejected,
    aiUnavailable,

    aiCallsThisScan,

    aiIdeaCount,

    aiIdeaSignals: aiIdeas.length,

    aiBudget: {
      total: CFG.AI_MAX_CALLS_PER_SCAN,
      proMaximum: CFG.PRO_MAX_CALLS_PER_SCAN,
      ideaMaximum: CFG.AI_MAX_IDEAS_PER_SCAN
    },

    cachedKlineSets: scanKlineCache.size
  };
}

// ======================================================
// API ROUTES
// ======================================================

app.get("/", (req, res) => {
  res.json({
    name: "FAROGH Trader PRO",

    version: VERSION,

    online: true,

    message:
      "Bybit USDT Perpetual Futures Scanner",

    aiProvider: "GROQ",

    autoTrading: false
  });
});

app.get("/api/status", (req, res) => {
  res.json(getStatus());
});

app.get("/api/signals", (req, res) => {
  res.json({
    success: true,

    name: "FAROGH Trader PRO",

    version: VERSION,

    updatedAt: lastScan,

    count: signals.length,

    signals,

    aiIdeas
  });
});

app.get("/api/ready", (req, res) => {
  const a = signals.filter(
    s =>
      s.ready &&
      s.ai?.decision === "APPROVE"
  );

  res.json({
    success: true,

    version: VERSION,

    count: a.length,

    signals: a
  });
});

app.get("/api/ai-ideas", (req, res) => {
  res.json({
    success: true,

    count: aiIdeas.length,

    ideas: aiIdeas
  });
});

app.get("/api/vapid-public-key", (req, res) => {
  res.json({
    success: Boolean(VAPID_PUBLIC_KEY),

    publicKey: VAPID_PUBLIC_KEY || null
  });
});

// ======================================================
// SUBSCRIBE
// ======================================================

app.post("/api/subscribe", (req, res) => {
  const sub = req.body;

  if (
    !sub ||
    typeof sub.endpoint !== "string" ||
    sub.endpoint.length > 2048 ||
    !/^https:\/\//i.test(sub.endpoint) ||
    typeof sub.keys?.p256dh !== "string" ||
    typeof sub.keys?.auth !== "string"
  ) {
    return res.status(400).json({
      success: false,
      error: "INVALID_SUBSCRIPTION"
    });
  }

  const i = subscriptions.findIndex(
    x => x.endpoint === sub.endpoint
  );

  if (i >= 0) {
    subscriptions[i] = sub;

  } else {
    subscriptions.push(sub);
  }

  saveJson(
    SUB_FILE,
    subscriptions
  );

  return res.json({
    success: true,

    subscriptions: subscriptions.length
  });
});

// ======================================================
// TEST PUSH
// ======================================================

app.post("/api/test-push", async (req, res) => {
  if (!pushConfigured) {
    return res.status(400).json({
      success: false,
      error: "VAPID_NOT_CONFIGURED"
    });
  }

  if (!subscriptions.length) {
    return res.status(400).json({
      success: false,
      error: "NO_SUBSCRIPTIONS"
    });
  }

  let sent = 0;

  const keep = [];

  for (const sub of subscriptions) {
    try {
      await webpush.sendNotification(
        sub,
        JSON.stringify({
          title: "FAROGH Trader PRO",

          body:
            "اعلان آزمایشی با موفقیت ارسال شد 🚀",

          tag: "farogh-test",

          url:
            "https://kia20k.github.io/FAR-Trader/"
        })
      );

      sent++;

      keep.push(sub);

    } catch (e) {
      if (
        e.statusCode !== 404 &&
        e.statusCode !== 410
      ) {
        keep.push(sub);
      }
    }
  }

  subscriptions = keep;

  saveJson(
    SUB_FILE,
    subscriptions
  );

  res.json({
    success: sent > 0,

    sent,

    total: subscriptions.length
  });
});

// ======================================================
// MANUAL SCAN
// ======================================================

async function manualScan(req, res) {
  const result = await runScan();

  res.json({
    ...result,

    status: getStatus()
  });
}

app.post("/api/scan", manualScan);

// Keep GET compatibility with the existing mobile UI.
app.get("/api/scan", manualScan);

// ======================================================
// SERVER START
// ======================================================

app.listen(PORT, () => {
  console.log("====================================");

  console.log(
    `FAROGH TRADER PRO V${VERSION}`
  );

  console.log(
    "BYBIT USDT LINEAR PERPETUAL | TOP 50 TURNOVER"
  );

  console.log(
    "1H TREND | 15M BOS | 5M CLOSED-CANDLE ENTRY"
  );

  console.log(
    "PRO AI-GATED | SEPARATE AI IDEA | NO AUTO TRADING"
  );

  console.log(
    `Groq: ${
      process.env.GROQ_API_KEY
        ? "CONFIGURED"
        : "NOT CONFIGURED (PRO will fail closed)"
    }`
  );

  console.log(
    `AI MODEL: ${GROQ_MODEL}`
  );

  console.log("====================================");

  runScan();

  setInterval(
    runScan,
    CFG.SCAN_MS
  );
});

// ======================================================
// API ROUTES
// ======================================================

app.get("/", (req, res) => {
  res.json({
    name: "FAROGH Trader PRO",

    version: VERSION,

    online: true,

    message:
      "Bybit USDT Perpetual Futures Scanner",

    autoTrading: false
  });
});

app.get("/api/status", (req, res) => {
  res.json(getStatus());
});

app.get("/api/signals", (req, res) => {
  res.json({
    success: true,

    name: "FAROGH Trader PRO",

    version: VERSION,

    updatedAt: lastScan,

    count: signals.length,

    signals,

    aiIdeas
  });
});

app.get("/api/ready", (req, res) => {
  const a = signals.filter(
    s =>
      s.ready &&
      s.ai?.decision === "APPROVE"
  );

  res.json({
    success: true,

    version: VERSION,

    count: a.length,

    signals: a
  });
});

app.get("/api/ai-ideas", (req, res) => {
  res.json({
    success: true,

    count: aiIdeas.length,

    ideas: aiIdeas
  });
});

app.get("/api/vapid-public-key", (req, res) => {
  res.json({
    success: Boolean(VAPID_PUBLIC_KEY),

    publicKey: VAPID_PUBLIC_KEY || null
  });
});

// ======================================================
// SUBSCRIBE
// ======================================================

app.post("/api/subscribe", (req, res) => {
  const sub = req.body;

  if (
    !sub ||
    typeof sub.endpoint !== "string" ||
    sub.endpoint.length > 2048 ||
    !/^https:\/\//i.test(sub.endpoint) ||
    typeof sub.keys?.p256dh !== "string" ||
    typeof sub.keys?.auth !== "string"
  ) {
    return res.status(400).json({
      success: false,
      error: "INVALID_SUBSCRIPTION"
    });
  }

  const i = subscriptions.findIndex(
    x => x.endpoint === sub.endpoint
  );

  if (i >= 0) {
    subscriptions[i] = sub;

  } else {
    subscriptions.push(sub);
  }

  saveJson(
    SUB_FILE,
    subscriptions
  );

  return res.json({
    success: true,

    subscriptions: subscriptions.length
  });
});

// ======================================================
// TEST PUSH
// ======================================================

app.post("/api/test-push", async (req, res) => {
  if (!pushConfigured) {
    return res.status(400).json({
      success: false,
      error: "VAPID_NOT_CONFIGURED"
    });
  }

  if (!subscriptions.length) {
    return res.status(400).json({
      success: false,
      error: "NO_SUBSCRIPTIONS"
    });
  }

  let sent = 0;

  const keep = [];

  for (const sub of subscriptions) {
    try {
      await webpush.sendNotification(
        sub,
        JSON.stringify({
          title: "FAROGH Trader PRO",

          body:
            "اعلان آزمایشی با موفقیت ارسال شد 🚀",

          tag: "farogh-test",

          url:
            "https://kia20k.github.io/FAR-Trader/"
        })
      );

      sent++;

      keep.push(sub);

    } catch (e) {
      if (
        e.statusCode !== 404 &&
        e.statusCode !== 410
      ) {
        keep.push(sub);
      }
    }
  }

  subscriptions = keep;

  saveJson(
    SUB_FILE,
    subscriptions
  );

  res.json({
    success: sent > 0,

    sent,

    total: subscriptions.length
  });
});

// ======================================================
// MANUAL SCAN
// ======================================================

async function manualScan(req, res) {
  const result = await runScan();

  res.json({
    ...result,

    status: getStatus()
  });
}

app.post("/api/scan", manualScan);

// Keep GET compatibility with the existing mobile UI.
app.get("/api/scan", manualScan);

