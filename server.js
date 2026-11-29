// ======================================================
// FAROGH TRADER PRO V9.1 — QUANT INTELLIGENCE
// BYBIT USDT LINEAR PERPETUAL | TOP 50 BY 24H TURNOVER
// 1H TREND | 15M STRUCTURE | 5M CLOSED-CANDLE ENTRY
// Rule-based analysis; signal-only, no auto trading.
// Requires Node.js 18+
// ======================================================

const express = require("express");
const cors = require("cors");
const webpush = require("web-push");
const fs = require("fs");
const path = require("path");
require("dotenv").config();

const app = express();

const VERSION = "9.1";
const PORT = process.env.PORT || 3000;
const BYBIT = "https://api.bybit.com";

const CONFIG = {
  MAX_SYMBOLS: 50,
  PINNED_SYMBOLS: ["BTCUSDT", "ETHUSDT", "SOLUSDT", "XRPUSDT"],
  SCAN_INTERVAL: 60_000,

  MIN_READY_SCORE: 85,
  SPECIAL_SCORE: 92,

  KLINE_LIMIT: 150,
  MIN_VOLUME_RATIO: 1.20,

  ATR_STOP_MULTIPLIER: 1.5,
  TP_R: [1, 2, 3],

  // A signal is rejected if the live market price has moved too far
  // from the closed 5m entry candle before the scan completes.
  MAX_ENTRY_DISTANCE_ATR: 0.35,

  // Structure breakout must clear the swing by this ATR fraction.
  BOS_BUFFER_ATR: 0.05,
  MAX_BOS_EXTENSION_ATR: 1.0,

  REQUEST_TIMEOUT: 12_000,
  RETRIES: 2,
  CONCURRENCY: 2,
  REQUEST_SPACING_MS: 120,

  INSTRUMENT_CACHE_MS: 30 * 60 * 1000,
  ALERT_CACHE_LIMIT: 3000,

  MIN_24H_TURNOVER: 1_000_000,
  MAX_ATR_PERCENT: 8,
  MIN_ATR_PERCENT: 0.10
};

// Known tokenized equities, commodities and index bases.
// The linear category alone does not guarantee that a contract is crypto.
const BLOCKED_BASES = new Set([
  "NVDA","TSLA","AAPL","AMZN","GOOGL","GOOG","MSFT","META",
  "COIN","MSTR","AMD","INTC","NFLX","QQQ","SPY","SOXL","SOXS",
  "XAU","XAG","GOLD","SILVER","HG","CL","USO","UNG","SLV","GLD",
  "BABA","PLTR","HOOD","ORCL","SKHYNIX","SNDK","CRCL","AVGO",
  "COST","CRM","DIS","JPM","LLY","NKE","PFE","WMT","TSM"
]);

app.use(cors());
app.use(express.json({ limit: "1mb" }));

const SUB_FILE = path.join(__dirname, "subscriptions.json");
const ALERT_FILE = path.join(__dirname, "sent-alerts.json");

// ======================================================
// PERSISTENCE
// ======================================================

function loadJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;

    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    return value ?? fallback;
  } catch (e) {
    console.error("JSON LOAD ERROR:", e.message);
    return fallback;
  }
}

function saveJson(file, value) {
  try {
    const temp = `${file}.tmp`;

    fs.writeFileSync(
      temp,
      JSON.stringify(value, null, 2)
    );

    fs.renameSync(temp, file);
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
// SERVER STATE
// ======================================================

let scanning = false;
let lastScan = null;
let lastError = null;
let scanCount = 0;
let scanDurationMs = 0;
let scanErrors = 0;
let selectedSymbolCount = 0;

let instrumentCache = null;
let instrumentCacheTime = 0;

let signals = [];

// ======================================================
// HELPERS
// ======================================================

const sleep = ms =>
  new Promise(resolve => setTimeout(resolve, ms));

const num = value => {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
};

const avg = values =>
  values.length
    ? values.reduce((a, b) => a + b, 0) / values.length
    : 0;

const clamp = (v, min, max) =>
  Math.max(min, Math.min(max, v));

const round = (v, d = 2) =>
  Number(num(v).toFixed(d));

const intervalMs = interval =>
  Number(interval) * 60_000;

function isFinitePositive(value) {
  return Number.isFinite(Number(value)) && Number(value) > 0;
}

// ======================================================
// BYBIT REQUEST QUEUE / THROTTLE
// ======================================================

let bybitRequestQueue = Promise.resolve();
let lastBybitRequestAt = 0;

async function waitForBybitSlot() {
  let release;

  const previous = bybitRequestQueue;

  bybitRequestQueue = new Promise(resolve => {
    release = resolve;
  });

  await previous;

  const delay = Math.max(
    0,
    CONFIG.REQUEST_SPACING_MS -
      (Date.now() - lastBybitRequestAt)
  );

  if (delay > 0) {
    await sleep(delay);
  }

  lastBybitRequestAt = Date.now();
  release();
}

async function requestJson(endpoint, params = {}) {
  const query = new URLSearchParams(params).toString();
  const url = `${BYBIT}${endpoint}?${query}`;

  let lastError;

  for (
    let attempt = 0;
    attempt <= CONFIG.RETRIES;
    attempt++
  ) {
    let controller;

    try {
      // Wait first, then start the request timeout.
      await waitForBybitSlot();

      controller = new AbortController();

      const timeout = setTimeout(
        () => controller.abort(),
        CONFIG.REQUEST_TIMEOUT
      );

      let response;

      try {
        response = await fetch(url, {
          method: "GET",
          signal: controller.signal,
          headers: {
            "User-Agent": `FAROGH-Trader/${VERSION}`
          }
        });
      } finally {
        clearTimeout(timeout);
      }

      if (!response.ok) {
        const error = new Error(`HTTP ${response.status}`);

        error.rateLimit = response.status === 429;
        error.retryable =
          response.status === 429 ||
          response.status >= 500;

        throw error;
      }

      const data = await response.json();

      if (
        !data ||
        typeof data.retCode === "undefined"
      ) {
        throw new Error("INVALID BYBIT RESPONSE");
      }

      if (Number(data.retCode) !== 0) {
        const error = new Error(
          `BYBIT ${data.retCode}: ${data.retMsg}`
        );

        error.rateLimit =
          Number(data.retCode) === 10006;

        error.retryable = error.rateLimit;

        throw error;
      }

      return data.result || {};

    } catch (e) {
      lastError =
        e.name === "AbortError"
          ? new Error("BYBIT REQUEST TIMEOUT")
          : e;

      const retryable =
        lastError.rateLimit ||
        lastError.retryable ||
        lastError.message === "BYBIT REQUEST TIMEOUT" ||
        lastError.name === "TypeError";

      if (
        !retryable ||
        attempt >= CONFIG.RETRIES
      ) {
        break;
      }

      const delay = lastError.rateLimit
        ? Math.min(2000 * (2 ** attempt), 8000)
        : 1000 * (attempt + 1);

      await sleep(delay);
    }
  }

  throw lastError || new Error("REQUEST FAILED");
}

// ======================================================
// VALID USDT LINEAR PERPETUAL CONTRACTS
// ======================================================

async function getValidSymbols() {
  const now = Date.now();

  if (
    instrumentCache &&
    now - instrumentCacheTime <
      CONFIG.INSTRUMENT_CACHE_MS
  ) {
    return instrumentCache;
  }

  const valid = new Map();
  let cursor = "";

  for (let page = 0; page < 10; page++) {
    const params = {
      category: "linear",
      limit: "1000"
    };

    if (cursor) {
      params.cursor = cursor;
    }

    const result = await requestJson(
      "/v5/market/instruments-info",
      params
    );

    for (const item of result.list || []) {
      const base = String(item.baseCoin || "").toUpperCase();

      if (
        item.status !== "Trading" ||
        item.contractType !== "LinearPerpetual" ||
        item.quoteCoin !== "USDT" ||
        item.settleCoin !== "USDT" ||
        !String(item.symbol || "").endsWith("USDT") ||
        !isFinitePositive(item.priceFilter?.tickSize) ||
        !base ||
        BLOCKED_BASES.has(base)
      ) {
        continue;
      }

      valid.set(item.symbol, item);
    }

    cursor = result.nextPageCursor || "";

    if (!cursor) break;
  }

  // Cache only after a successful complete fetch.
  if (valid.size === 0) {
    throw new Error("NO_VALID_LINEAR_PERPETUAL_SYMBOLS");
  }

  instrumentCache = valid;
  instrumentCacheTime = Date.now();

  return valid;
}

// ======================================================
// TOP 50 BY 24H TURNOVER
// Pinned major symbols are retained when valid and liquid.
// ======================================================

async function getTopSymbols() {
  const valid = await getValidSymbols();

  const result = await requestJson(
    "/v5/market/tickers",
    { category: "linear" }
  );

  const eligible = (result.list || [])
    .filter(x =>
      valid.has(x.symbol) &&
      num(x.turnover24h) >=
        CONFIG.MIN_24H_TURNOVER &&
      isFinitePositive(x.lastPrice)
    )
    .sort((a, b) =>
      num(b.turnover24h) -
      num(a.turnover24h)
    );

  const bySymbol = new Map(
    eligible.map(x => [
      x.symbol,
      {
        ...x,
        instrument: valid.get(x.symbol)
      }
    ])
  );

  const selected = [];
  const selectedSet = new Set();

  // Keep BTC, ETH, SOL and XRP in the scan when eligible.
  for (const symbol of CONFIG.PINNED_SYMBOLS) {
    const item = bySymbol.get(symbol);

    if (item && !selectedSet.has(symbol)) {
      selected.push(item);
      selectedSet.add(symbol);
    }
  }

  // Fill the remaining slots by 24h turnover ranking.
  for (const item of eligible) {
    if (selected.length >= CONFIG.MAX_SYMBOLS) break;
    if (selectedSet.has(item.symbol)) continue;

    selected.push({
      ...item,
      instrument: valid.get(item.symbol)
    });

    selectedSet.add(item.symbol);
  }

  return selected.slice(0, CONFIG.MAX_SYMBOLS);
}

// ======================================================
// CLOSED CANDLES ONLY
// ======================================================

async function getKlines(symbol, interval) {
  const result = await requestJson(
    "/v5/market/kline",
    {
      category: "linear",
      symbol,
      interval: String(interval),
      limit: String(CONFIG.KLINE_LIMIT)
    }
  );

  const now = Date.now();
  const duration = intervalMs(interval);

  return (result.list || [])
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
}

// ======================================================
// EMA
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

  let current = avg(values.slice(0, period));
  const out = [current];

  for (let i = period; i < values.length; i++) {
    current =
      values[i] * k +
      current * (1 - k);

    out.push(current);
  }

  return out;
}

// ======================================================
// RSI WILDER
// Flat market returns 50, not 100.
// ======================================================

function RSI(values, period = 14) {
  if (
    !Array.isArray(values) ||
    values.length < period + 1
  ) {
    return 50;
  }

  let gains = 0;
  let losses = 0;

  for (let i = 1; i <= period; i++) {
    const d = values[i] - values[i - 1];

    gains += Math.max(d, 0);
    losses += Math.max(-d, 0);
  }

  let ag = gains / period;
  let al = losses / period;

  for (
    let i = period + 1;
    i < values.length;
    i++
  ) {
    const d = values[i] - values[i - 1];

    ag =
      (ag * (period - 1) +
        Math.max(d, 0)) /
      period;

    al =
      (al * (period - 1) +
        Math.max(-d, 0)) /
      period;
  }

  if (ag === 0 && al === 0) return 50;
  if (al === 0) return 100;
  if (ag === 0) return 0;

  return 100 - 100 / (1 + ag / al);
}

// ======================================================
// ATR WILDER
// ======================================================

function ATR(candles, period = 14) {
  if (
    !Array.isArray(candles) ||
    candles.length < period + 1
  ) {
    return 0;
  }

  const ranges = [];

  for (let i = 1; i < candles.length; i++) {
    const c = candles[i];
    const p = candles[i - 1];

    ranges.push(Math.max(
      c.high - c.low,
      Math.abs(c.high - p.close),
      Math.abs(c.low - p.close)
    ));
  }

  let value = avg(ranges.slice(0, period));

  for (let i = period; i < ranges.length; i++) {
    value =
      (value * (period - 1) +
        ranges[i]) /
      period;
  }

  return value;
}

// ======================================================
// VOLUME RATIO
// ======================================================

function volumeRatio(candles) {
  if (candles.length < 22) return 0;

  const current = candles[candles.length - 1];

  const baseline = avg(
    candles
      .slice(-21, -1)
      .map(c => c.volume)
  );

  return baseline > 0
    ? current.volume / baseline
    : 0;
}

// ======================================================
// CANDLE QUALITY
// ======================================================

function candleQuality(c, side) {
  const range = c.high - c.low;

  if (range <= 0) return false;

  const bodyRatio =
    Math.abs(c.close - c.open) / range;

  const closePos =
    (c.close - c.low) / range;

  return side === "BUY"
    ? c.close > c.open &&
      bodyRatio >= 0.50 &&
      closePos >= 0.72
    : c.close < c.open &&
      bodyRatio >= 0.50 &&
      closePos <= 0.28;
}

// ======================================================
// 1H TREND
// ======================================================

function analyzeTrend(candles) {
  const closes = candles.map(c => c.close);

  const e20s = EMA(closes, 20);
  const e50s = EMA(closes, 50);

  if (
    e20s.length < 6 ||
    e50s.length < 6
  ) {
    return {
      side: "WAIT",
      bias: "NEUTRAL",
      score: 0,
      ema20: 0,
      ema50: 0,
      slope: 0
    };
  }

  const ema20 = e20s.at(-1);
  const ema50 = e50s.at(-1);

  const slope =
    e20s.at(-1) / e20s.at(-5) - 1;

  const price = closes.at(-1);

  const bullish =
    price > ema20 &&
    ema20 > ema50 &&
    slope > 0.0003;

  const bearish =
    price < ema20 &&
    ema20 < ema50 &&
    slope < -0.0003;

  const side = bullish
    ? "BUY"
    : bearish
      ? "SELL"
      : "WAIT";

  const partialBull =
    price > ema20 &&
    ema20 > ema50;

  const partialBear =
    price < ema20 &&
    ema20 < ema50;

  return {
    side,

    bias: bullish || partialBull
      ? "BULLISH"
      : bearish || partialBear
        ? "BEARISH"
        : "NEUTRAL",

    score: side === "WAIT" ? 0 : 25,

    ema20,
    ema50,
    slope
  };
}

// ======================================================
// SWING HIGH / LOW DETECTION
// ======================================================

function findSwings(
  candles,
  left = 2,
  right = 2
) {
  const highs = [];
  const lows = [];

  for (
    let i = left;
    i < candles.length - right;
    i++
  ) {
    let high = true;
    let low = true;

    for (
      let j = i - left;
      j <= i + right;
      j++
    ) {
      if (j === i) continue;

      if (
        candles[j].high >=
        candles[i].high
      ) {
        high = false;
      }

      if (
        candles[j].low <=
        candles[i].low
      ) {
        low = false;
      }
    }

    if (high) {
      highs.push({
        price: candles[i].high,
        index: i,
        time: candles[i].time
      });
    }

    if (low) {
      lows.push({
        price: candles[i].low,
        index: i,
        time: candles[i].time
      });
    }
  }

  return { highs, lows };
}

// ======================================================
// 15M MARKET STRUCTURE + QUALITY BOS
// ======================================================

function analyzeStructure(
  candles,
  side,
  price
) {
  if (candles.length < 30) {
    return {
      confirmed: false,
      score: 0,
      support: 0,
      resistance: 0,
      bos: false,
      reason: "INSUFFICIENT_STRUCTURE_DATA"
    };
  }

  // All candles supplied here are already closed.
  const current = candles.at(-1);
  const history = candles.slice(0, -1);

  const ema =
    EMA(
      candles.map(c => c.close),
      20
    ).at(-1) || 0;

  const atr = ATR(candles, 14);
  const swings = findSwings(history);

  const supports = swings.lows
    .filter(x => x.price < price)
    .sort((a, b) => b.price - a.price);

  const resistances = swings.highs
    .filter(x => x.price > price)
    .sort((a, b) => a.price - b.price);

  const latestHigh = swings.highs.at(-1);
  const latestLow = swings.lows.at(-1);

  let bos = false;
  let breakoutDistance = 0;
  let quality = false;

  if (
    side === "BUY" &&
    latestHigh &&
    atr > 0
  ) {
    breakoutDistance =
      current.close - latestHigh.price;

    quality =
      current.close > current.open &&
      current.close > ema &&
      candleQuality(current, "BUY");

    bos =
      breakoutDistance >=
        atr * CONFIG.BOS_BUFFER_ATR &&
      breakoutDistance <=
        atr * CONFIG.MAX_BOS_EXTENSION_ATR &&
      quality;

  } else if (
    side === "SELL" &&
    latestLow &&
    atr > 0
  ) {
    breakoutDistance =
      latestLow.price - current.close;

    quality =
      current.close < current.open &&
      current.close < ema &&
      candleQuality(current, "SELL");

    bos =
      breakoutDistance >=
        atr * CONFIG.BOS_BUFFER_ATR &&
      breakoutDistance <=
        atr * CONFIG.MAX_BOS_EXTENSION_ATR &&
      quality;
  }

  return {
    confirmed: bos,
    score: bos ? 20 : 0,
    bos,

    support: supports[0]?.price || 0,
    resistance: resistances[0]?.price || 0,

    ema20: ema,
    atr15m: atr,

    lastSwingHigh:
      latestHigh?.price || 0,

    lastSwingLow:
      latestLow?.price || 0,

    breakoutDistance,
    quality
  };
}

// ======================================================
// 5M ENTRY + BREAKOUT / EXTENSION FILTER
// ======================================================

function analyzeEntry(candles, side) {
  const last = candles.at(-1);
  const candleTime = last?.time || 0;

  if (
    candles.length < 22 ||
    !last ||
    side === "WAIT"
  ) {
    return {
      confirmed: false,
      score: 0,
      candleTime,
      entry: 0,
      extensionOK: false
    };
  }

  const previous = candles.slice(-6, -1);

  const prevHigh = Math.max(
    ...previous.map(c => c.high)
  );

  const prevLow = Math.min(
    ...previous.map(c => c.low)
  );

  const breakout =
    side === "BUY"
      ? last.close > prevHigh &&
        candleQuality(last, "BUY")
      : last.close < prevLow &&
        candleQuality(last, "SELL");

  const atr = ATR(candles, 14);

  const breakoutLevel =
    side === "BUY"
      ? prevHigh
      : prevLow;

  const extension =
    Math.abs(last.close - breakoutLevel);

  const extensionOK =
    atr > 0 &&
    extension <= atr * 1.2;

  const confirmed =
    breakout &&
    extensionOK;

  return {
    confirmed,
    score: confirmed ? 20 : 0,

    candleTime,
    entry: last.close,

    previousHigh: prevHigh,
    previousLow: prevLow,

    breakoutLevel,
    extension,
    atr5m: atr,
    extensionOK
  };
}

// ======================================================
// RSI FILTER
// ======================================================

function rsiScore(rsi, side) {
  if (side === "BUY") {
    return rsi >= 50 && rsi <= 68
      ? 10
      : 0;
  }

  if (side === "SELL") {
    return rsi >= 32 && rsi <= 50
      ? 10
      : 0;
  }

  return 0;
}

// ======================================================
// TICK-SIZE PRICE ROUNDING
// ======================================================

function priceDecimals(tick) {
  const s = String(tick).toLowerCase();

  if (s.includes("e-")) {
    return Number(s.split("e-")[1]);
  }

  return s.includes(".")
    ? s.split(".")[1].length
    : 0;
}

function roundPrice(price, tick, mode = "nearest") {
  const step = num(tick);

  if (
    !step ||
    !Number.isFinite(price)
  ) {
    return price;
  }

  const units = price / step;
  let roundedUnits;

  if (mode === "floor") {
    roundedUnits = Math.floor(units + 1e-10);
  } else if (mode === "ceil") {
    roundedUnits = Math.ceil(units - 1e-10);
  } else {
    roundedUnits = Math.round(units);
  }

  return Number(
    (roundedUnits * step).toFixed(
      priceDecimals(tick)
    )
  );
}

// ======================================================
// SCORE ENGINE
// Maximum: 100
// Trend 25 + Structure 20 + Entry 20
// + Volume 15 + RSI 10 + Volatility 10
// ======================================================

function calculateScore(
  trend,
  structure,
  entry,
  volume,
  rsi,
  atrPct,
  side
) {
  let score =
    trend.score +
    structure.score +
    entry.score;

  if (
    volume >= CONFIG.MIN_VOLUME_RATIO
  ) {
    score += 15;
  }

  score += rsiScore(rsi, side);

  if (
    atrPct >= CONFIG.MIN_ATR_PERCENT &&
    atrPct <= CONFIG.MAX_ATR_PERCENT
  ) {
    score += 10;
  }

  return clamp(
    Math.round(score),
    0,
    100
  );
}

// ======================================================
// EMPTY / WAIT SIGNAL
// ======================================================

function emptySignal(
  item,
  status,
  reason,
  extra = {}
) {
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
// COMPLETE SYMBOL ANALYSIS
// ======================================================

async function analyzeSymbol(item) {
  const symbol = item.symbol;

  try {
    const [h1, m15, m5] = await Promise.all([
      getKlines(symbol, "60"),
      getKlines(symbol, "15"),
      getKlines(symbol, "5")
    ]);

    if (
      h1.length < 60 ||
      m15.length < 30 ||
      m5.length < 30
    ) {
      return emptySignal(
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
    const livePrice = num(item.lastPrice) || closedPrice;

    const trend = analyzeTrend(h1);

    const structure = analyzeStructure(
      m15,
      trend.side,
      closedPrice
    );

    const entrySignal = analyzeEntry(
      m5,
      trend.side
    );

    const closes = m5.map(c => c.close);

    const rsi = RSI(closes, 14);
    const atr = ATR(m5, 14);
    const volume = volumeRatio(m5);

    const atrPct =
      closedPrice > 0
        ? atr / closedPrice * 100
        : 0;

    const score = calculateScore(
      trend,
      structure,
      entrySignal,
      volume,
      rsi,
      atrPct,
      trend.side
    );

    // Reject stale/late entries using the current ticker price.
    const entryDistance =
      atr > 0
        ? Math.abs(
            livePrice - entrySignal.entry
          ) / atr
        : Infinity;

    const entryFresh =
      entrySignal.confirmed &&
      entryDistance <=
        CONFIG.MAX_ENTRY_DISTANCE_ATR;

    const ready =
      trend.side !== "WAIT" &&
      structure.confirmed &&
      entrySignal.confirmed &&
      entryFresh &&
      volume >= CONFIG.MIN_VOLUME_RATIO &&
      score >= CONFIG.MIN_READY_SCORE &&
      atr > 0 &&
      atrPct >= CONFIG.MIN_ATR_PERCENT &&
      atrPct <= CONFIG.MAX_ATR_PERCENT;

    const tick =
      item.instrument.priceFilter.tickSize;

    let entry = 0;
    let stopLoss = 0;
    let tp1 = 0;
    let tp2 = 0;
    let tp3 = 0;

    if (ready) {
      entry = roundPrice(
        entrySignal.entry,
        tick,
        "nearest"
      );

      const risk =
        atr * CONFIG.ATR_STOP_MULTIPLIER;

      if (trend.side === "BUY") {
        // BUY: SL rounds down; targets round up.
        stopLoss = roundPrice(
          entry - risk,
          tick,
          "floor"
        );

        tp1 = roundPrice(
          entry + risk * CONFIG.TP_R[0],
          tick,
          "ceil"
        );

        tp2 = roundPrice(
          entry + risk * CONFIG.TP_R[1],
          tick,
          "ceil"
        );

        tp3 = roundPrice(
          entry + risk * CONFIG.TP_R[2],
          tick,
          "ceil"
        );

        if (!(
          stopLoss < entry &&
          entry < tp1 &&
          tp1 < tp2 &&
          tp2 < tp3
        )) {
          return emptySignal(
            item,
            "WAIT_RISK",
            "اعتبارسنجی حد ضرر و اهداف نامعتبر بود"
          );
        }

      } else {
        // SELL: SL rounds up; targets round down.
        stopLoss = roundPrice(
          entry + risk,
          tick,
          "ceil"
        );

        tp1 = roundPrice(
          entry - risk * CONFIG.TP_R[0],
          tick,
          "floor"
        );

        tp2 = roundPrice(
          entry - risk * CONFIG.TP_R[1],
          tick,
          "floor"
        );

        tp3 = roundPrice(
          entry - risk * CONFIG.TP_R[2],
          tick,
          "floor"
        );

        if (!(
          stopLoss > entry &&
          entry > tp1 &&
          tp1 > tp2 &&
          tp2 > tp3 &&
          tp3 > 0
        )) {
          return emptySignal(
            item,
            "WAIT_RISK",
            "اعتبارسنجی حد ضرر و اهداف نامعتبر بود"
          );
        }
      }
    }

    let status = "WAIT_SCORE";
    let reason =
      "امتیاز همگرایی به حداقل لازم نرسیده است";

    if (trend.side === "WAIT") {
      status = "WAIT_TREND";
      reason =
        "روند یک‌ساعته هم‌جهت و شفاف نیست";

    } else if (!structure.confirmed) {
      status = "WAIT_STRUCTURE";
      reason =
        "در انتظار شکست معتبر ساختار ۱۵ دقیقه";

    } else if (!entrySignal.confirmed) {
      status = "WAIT_ENTRY";
      reason =
        "در انتظار شکست تأییدشده ۵ دقیقه";

    } else if (!entryFresh) {
      status = "WAIT_LATE";
      reason =
        "قیمت از محدوده مناسب ورود فاصله گرفته است";

    } else if (
      volume < CONFIG.MIN_VOLUME_RATIO
    ) {
      status = "WAIT_VOLUME";
      reason =
        "حجم معاملات نسبت به میانگین کافی نیست";

    } else if (
      atrPct < CONFIG.MIN_ATR_PERCENT ||
      atrPct > CONFIG.MAX_ATR_PERCENT
    ) {
      status = "WAIT_VOLATILITY";
      reason =
        "نوسان بازار خارج از محدوده فیلتر است";

    } else if (score < CONFIG.MIN_READY_SCORE) {
      status = "WAIT_SCORE";
      reason =
        "امتیاز همگرایی به حداقل لازم نرسیده است";

    } else if (ready) {
      status = "READY";
      reason =
        "تمام فیلترهای ورود تأیید شده‌اند";
    }

    return {
      symbol,

      side: ready ? trend.side : "WAIT",
      signal: ready ? trend.side : "WAIT",

      candidateSide: trend.side,

      status,
      reason,

      score,
      ready,

      special:
        ready &&
        score >= CONFIG.SPECIAL_SCORE,

      price: livePrice,
      closedPrice,

      entry,
      stopLoss,
      sl: stopLoss,

      tp1,
      tp2,
      tp3,

      rsi: round(rsi, 2),

      atr: Number(atr.toPrecision(7)),

      atrPercent: round(atrPct, 3),

      volumeRatio: round(volume, 2),

      entryDistanceAtr:
        Number.isFinite(entryDistance)
          ? round(entryDistance, 3)
          : null,

      entryFresh,

      trend: trend.side,
      trendBias: trend.bias,
      trendScore: trend.score,

      trendSlope: round(
        trend.slope * 100,
        4
      ),

      ema20_1h: trend.ema20,
      ema50_1h: trend.ema50,

      structureConfirmed:
        structure.confirmed,

      entryConfirmed:
        entrySignal.confirmed,

      bos: structure.bos,

      support: structure.support,
      resistance: structure.resistance,

      lastSwingHigh:
        structure.lastSwingHigh,

      lastSwingLow:
        structure.lastSwingLow,

      candleTime:
        entrySignal.candleTime,

      turnover24h:
        num(item.turnover24h),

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
      `ANALYSIS ERROR ${symbol}:`,
      e.message
    );

    return emptySignal(
      item,
      "WAIT_ERROR",
      "خطا در دریافت یا تحلیل داده",
      { detail: e.message }
    );
  }
}

// ======================================================
// CONCURRENCY CONTROL
// ======================================================

async function mapLimit(
  items,
  limit,
  worker
) {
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

        results[i] = emptySignal(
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
        length: Math.min(
          limit,
          items.length
        )
      },
      runner
    )
  );

  return results;
}

// ======================================================
// PUSH ALERT DEDUPLICATION
// ======================================================

function alertKey(signal) {
  return [
    signal.symbol,
    signal.side,
    signal.candleTime
  ].join("_");
}

async function sendPush(signal) {
  if (
    !pushConfigured ||
    !subscriptions.length
  ) {
    return;
  }

  const key = alertKey(signal);

  if (sentAlerts.includes(key)) return;

  const payload = JSON.stringify({
    title: `FAROGH Trader | ${signal.side}`,

    body:
      `${signal.symbol} | Score ${signal.score}/100\n` +
      `Entry: ${signal.entry}\n` +
      `SL: ${signal.stopLoss}\n` +
      `TP1: ${signal.tp1}`,

    tag: key,

    url:
      "https://kia20k.github.io/FAR-Trader/"
  });

  const remaining = [];
  let sent = 0;

  for (const sub of subscriptions) {
    try {
      await webpush.sendNotification(
        sub,
        payload
      );

      sent++;
      remaining.push(sub);

    } catch (e) {
      if (
        e.statusCode !== 404 &&
        e.statusCode !== 410
      ) {
        remaining.push(sub);

        console.error(
          "PUSH ERROR:",
          e.message
        );
      }
    }
  }

  subscriptions = remaining;
  saveJson(SUB_FILE, subscriptions);

  if (sent > 0) {
    sentAlerts.push(key);

    sentAlerts = sentAlerts.slice(
      -CONFIG.ALERT_CACHE_LIMIT
    );

    saveJson(ALERT_FILE, sentAlerts);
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
  scanErrors = 0;

  try {
    const top = await getTopSymbols();

    selectedSymbolCount = top.length;

    const results = await mapLimit(
      top,
      CONFIG.CONCURRENCY,
      analyzeSymbol
    );

    signals = results
      .filter(Boolean)
      .sort((a, b) => {
        if (a.ready !== b.ready) {
          return a.ready ? -1 : 1;
        }

        if (a.score !== b.score) {
          return b.score - a.score;
        }

        return (
          num(b.turnover24h) -
          num(a.turnover24h)
        );
      });

    for (
      const signal of signals.filter(
        x => x.ready
      )
    ) {
      await sendPush(signal);
    }

    lastScan = new Date().toISOString();

    scanCount++;
    scanDurationMs = Date.now() - started;
    lastError = null;

    console.log(
      `SCAN ${scanCount} | ` +
      `selected ${selectedSymbolCount} | ` +
      `analyzed ${signals.length} | ` +
      `ready ${signals.filter(x => x.ready).length} | ` +
      `errors ${scanErrors} | ` +
      `${scanDurationMs}ms`
    );

    return {
      success: true,
      count: signals.length,
      selectedSymbols: selectedSymbolCount
    };

  } catch (e) {
    lastError = e.message;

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
    s => s.ready
  );

  const counts = {};

  for (const signal of signals) {
    counts[signal.status] =
      (counts[signal.status] || 0) + 1;
  }

  return {
    online: true,

    name: "FAROGH Trader PRO",
    version: VERSION,

    scanning,
    lastScan,
    error: lastError,
    scanErrors,

    signalCount: signals.length,
    tradableSignals: ready.length,
    watchSignals:
      signals.length - ready.length,

    strongSignals: ready.filter(
      s =>
        s.score >= CONFIG.MIN_READY_SCORE
    ).length,

    specialSignals: ready.filter(
      s => s.special
    ).length,

    symbols: selectedSymbolCount,
    maxSymbols: CONFIG.MAX_SYMBOLS,

    scanCount,
    scanDurationMs,

    pushConfigured,
    subscriptions: subscriptions.length,

    interval: CONFIG.SCAN_INTERVAL,

    minScore: CONFIG.MIN_READY_SCORE,
    specialScore: CONFIG.SPECIAL_SCORE,

    maxEntryDistanceAtr:
      CONFIG.MAX_ENTRY_DISTANCE_ATR,

    statusCounts: counts,

    engine: "RULE_BASED_QUANT_V9_1",
    autoTrading: false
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
    signals
  });
});

app.get("/api/ready", (req, res) => {
  const ready = signals.filter(
    s => s.ready
  );

  res.json({
    success: true,
    version: VERSION,
    count: ready.length,
    signals: ready
  });
});

app.get("/api/vapid-public-key", (req, res) => {
  res.json({
    success: Boolean(VAPID_PUBLIC_KEY),
    publicKey: VAPID_PUBLIC_KEY || null
  });
});

// ======================================================
// PUSH SUBSCRIBE
// ======================================================

app.post("/api/subscribe", (req, res) => {
  const sub = req.body;

  if (
    !sub?.endpoint ||
    !sub?.keys?.p256dh ||
    !sub?.keys?.auth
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

  saveJson(SUB_FILE, subscriptions);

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
  const remaining = [];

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
      remaining.push(sub);

    } catch (e) {
      if (
        e.statusCode !== 404 &&
        e.statusCode !== 410
      ) {
        remaining.push(sub);
      }

      console.error(
        "TEST PUSH ERROR:",
        e.message
      );
    }
  }

  subscriptions = remaining;
  saveJson(SUB_FILE, subscriptions);

  res.json({
    success: sent > 0,
    sent,
    total: subscriptions.length
  });
});

// ======================================================
// MANUAL SCAN
// ======================================================

app.get("/api/scan", async (req, res) => {
  res.json({
    ...(await runScan()),
    status: getStatus()
  });
});

app.post("/api/scan", async (req, res) => {
  res.json({
    ...(await runScan()),
    status: getStatus()
  });
});

// ======================================================
// START SERVER
// ======================================================

app.listen(PORT, () => {
  console.log("====================================");
  console.log(`FAROGH TRADER PRO V${VERSION}`);
  console.log("TOP 50 BYBIT USDT PERPETUAL TURNOVER");
  console.log("1H TREND | 15M STRUCTURE | 5M ENTRY");
  console.log("CLOSED CANDLES | LATE ENTRY FILTER");
  console.log("SIGNAL ONLY — NO AUTO TRADING");
  console.log("====================================");

  runScan();

  setInterval(
    runScan,
    CONFIG.SCAN_INTERVAL
  );
});
