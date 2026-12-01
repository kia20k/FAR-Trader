// ======================================================
// FAROGH TRADER PRO — FINAL DEMO VERSION
// Bybit USDT Linear Perpetual
// 1H Trend | 15M Structure | 5M Closed Candle Entry
// PRO + AI IDEA
// DEMO ONLY — NO MAINNET FALLBACK
// ======================================================

"use strict";

const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const webpush = require("web-push");

const app = express();

app.use(express.json({ limit: "1mb" }));

// ======================================================
// CONFIGURATION
// ======================================================

const PORT = Number(process.env.PORT || 3000);

const BYBIT_BASE_URL = "https://api-demo.bybit.com";

const DEMO_TRADING =
  String(process.env.DEMO_TRADING || "false").toLowerCase() === "true";

const AUTO_TRADING =
  String(process.env.AUTO_TRADING || "false").toLowerCase() === "true";

const BYBIT_API_KEY = process.env.BYBIT_API_KEY || "";
const BYBIT_API_SECRET = process.env.BYBIT_API_SECRET || "";

const GROQ_API_KEY = process.env.GROQ_API_KEY || "";
const GROQ_MODEL =
  process.env.GROQ_MODEL || "llama-3.3-70b-versatile";

const SCAN_INTERVAL_MS = 60 * 1000;

const CATEGORY = "linear";
const SETTLE_COIN = "USDT";

const TOTAL_CAPITAL = 4000;

const ENGINES = {
  PRO: {
    capital: 2000,
    risk: 10,
    leverage: 2
  },

  AI_IDEA: {
    capital: 2000,
    risk: 10,
    leverage: 2
  }
};

const FIXED_SYMBOLS = [
  "BTCUSDT",
  "ETHUSDT",
  "SOLUSDT",
  "XRPUSDT"
];

const AI_TIMEOUT_MS = 15000;
const BYBIT_TIMEOUT_MS = 12000;

const RECV_WINDOW = "5000";

// ======================================================
// GLOBAL STATE
// ======================================================


let stats = {
  scans: 0,

  proSignals: 0,
  aiIdeas: 0,

  tradesOpened: 0,
  tradesSkipped: 0,

  aiErrors: 0,
  aiCalls: 0,
  aiSuccess: 0,

  apiErrors: 0,

  diagnostics: {
  symbolsScanned: 0,

  bullishTrend: 0,
  bearishTrend: 0,
  neutralTrend: 0,

  buyEntries: 0,
  sellEntries: 0,
  waitEntries: 0,

  bullishBOS: 0,
  bearishBOS: 0,
  noBOS: 0,

  technicalReady: 0,
  technicalRejected: 0,

  invalidLevels: 0,

  aiCalls: 0,
  aiSuccess: 0,

  proApproved: 0,
  proRejected: 0,

  aiIdeaTradable: 0,
  aiIdeaRejected: 0,

  analysisErrors: 0
}
// ======================================================
// DATA STORAGE
// ======================================================

const DATA_DIR = path.join(__dirname, "data");

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

const PRO_LEDGER_FILE = path.join(DATA_DIR, "pro-ledger.json");
const AI_LEDGER_FILE = path.join(DATA_DIR, "ai-ledger.json");

function loadJSON(file, fallback = []) {
  try {
    if (!fs.existsSync(file)) return fallback;

    const raw = fs.readFileSync(file, "utf8");

    return JSON.parse(raw);
  } catch (error) {
    console.error("JSON LOAD ERROR:", error.message);
    return fallback;
  }
}

function saveJSON(file, data) {
  try {
    fs.writeFileSync(
      file,
      JSON.stringify(data, null, 2),
      "utf8"
    );

    return true;
  } catch (error) {
    console.error("JSON SAVE ERROR:", error.message);
    return false;
  }
}

let proLedger = loadJSON(PRO_LEDGER_FILE, []);
let aiLedger = loadJSON(AI_LEDGER_FILE, []);

function saveLedgers() {
  saveJSON(PRO_LEDGER_FILE, proLedger);
  saveJSON(AI_LEDGER_FILE, aiLedger);
}

// ======================================================
// BASIC HELPERS
// ======================================================

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function now() {
  return Date.now();
}

function round(value, decimals = 8) {
  if (!Number.isFinite(Number(value))) return 0;

  return Number(Number(value).toFixed(decimals));
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function safeNumber(value, fallback = 0) {
  const n = Number(value);

  return Number.isFinite(n) ? n : fallback;
}

function isValidSide(side) {
  return side === "BUY" || side === "SELL";
}

function getEngineLedger(engine) {
  return engine === "PRO" ? proLedger : aiLedger;
}

function addLedgerEntry(engine, entry) {
  const ledger = getEngineLedger(engine);

  ledger.push({
    id: crypto.randomUUID(),
    engine,
    createdAt: new Date().toISOString(),
    ...entry
  });

  saveLedgers();
}

// ======================================================
// HTTP FETCH WITH TIMEOUT
// ======================================================

async function fetchJSON(url, options = {}, timeout = 12000) {
  const controller = new AbortController();

  const timer = setTimeout(
    () => controller.abort(),
    timeout
  );

  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal
    });

    const text = await response.text();

    let data;

    try {
      data = JSON.parse(text);
    } catch {
      throw new Error("INVALID_JSON_RESPONSE");
    }

    if (!response.ok) {
      throw new Error(
        `HTTP_${response.status}: ${text.slice(0, 200)}`
      );
    }

    return data;

  } finally {
    clearTimeout(timer);
  }
}

// ======================================================
// BYBIT PUBLIC API
// ======================================================

async function bybitPublicGET(endpoint, params = {}) {
  const query = new URLSearchParams(params).toString();

  const url =
    `${BYBIT_BASE_URL}${endpoint}` +
    (query ? `?${query}` : "");

  const result = await fetchJSON(
    url,
    { method: "GET" },
    BYBIT_TIMEOUT_MS
  );

  if (result.retCode !== 0) {
    throw new Error(
      `BYBIT_PUBLIC_ERROR_${result.retCode}: ${result.retMsg}`
    );
  }

  return result.result;
}

// ======================================================
// BYBIT PRIVATE API SIGNATURE
// ======================================================

function createBybitSignature(timestamp, queryOrBody) {
  const payload =
    timestamp +
    BYBIT_API_KEY +
    RECV_WINDOW +
    queryOrBody;

  return crypto
    .createHmac("sha256", BYBIT_API_SECRET)
    .update(payload)
    .digest("hex");
}

async function bybitPrivateGET(endpoint, params = {}) {
  if (!BYBIT_API_KEY || !BYBIT_API_SECRET) {
    throw new Error("BYBIT_API_CREDENTIALS_MISSING");
  }

  const timestamp = String(Date.now());

  const query = new URLSearchParams(params).toString();

  const signature = createBybitSignature(
    timestamp,
    query
  );

  const url =
    `${BYBIT_BASE_URL}${endpoint}` +
    (query ? `?${query}` : "");

  const response = await fetchJSON(
    url,
    {
      method: "GET",
      headers: {
        "X-BAPI-API-KEY": BYBIT_API_KEY,
        "X-BAPI-SIGN": signature,
        "X-BAPI-SIGN-TYPE": "2",
        "X-BAPI-TIMESTAMP": timestamp,
        "X-BAPI-RECV-WINDOW": RECV_WINDOW
      }
    },
    BYBIT_TIMEOUT_MS
  );

  if (response.retCode !== 0) {
    throw new Error(
      `BYBIT_PRIVATE_ERROR_${response.retCode}: ${response.retMsg}`
    );
  }

  return response.result;
}

async function bybitPrivatePOST(endpoint, body = {}) {
  if (!BYBIT_API_KEY || !BYBIT_API_SECRET) {
    throw new Error("BYBIT_API_CREDENTIALS_MISSING");
  }

  const timestamp = String(Date.now());

  const bodyString = JSON.stringify(body);

  const signature = createBybitSignature(
    timestamp,
    bodyString
  );

  const response = await fetchJSON(
    `${BYBIT_BASE_URL}${endpoint}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-BAPI-API-KEY": BYBIT_API_KEY,
        "X-BAPI-SIGN": signature,
        "X-BAPI-SIGN-TYPE": "2",
        "X-BAPI-TIMESTAMP": timestamp,
        "X-BAPI-RECV-WINDOW": RECV_WINDOW
      },
      body: bodyString
    },
    BYBIT_TIMEOUT_MS
  );

  if (response.retCode !== 0) {
    throw new Error(
      `BYBIT_PRIVATE_ERROR_${response.retCode}: ${response.retMsg}`
    );
  }

  return response.result;
}

// ======================================================
// DEMO SAFETY GUARD
// ======================================================

function isAutoTradingEnabled() {
  return (
    DEMO_TRADING === true &&
    AUTO_TRADING === true &&
    BYBIT_BASE_URL === "https://api-demo.bybit.com" &&
    Boolean(BYBIT_API_KEY) &&
    Boolean(BYBIT_API_SECRET)
  );
}

function assertDemoOnly() {
  if (BYBIT_BASE_URL !== "https://api-demo.bybit.com") {
    throw new Error("SAFETY_ERROR_NON_DEMO_ENDPOINT");
  }

  if (!DEMO_TRADING) {
    throw new Error("DEMO_TRADING_NOT_ENABLED");
  }

  if (!BYBIT_API_KEY || !BYBIT_API_SECRET) {
    throw new Error("BYBIT_API_CREDENTIALS_MISSING");
  }
}

// ======================================================
// END OF PART 1
// ادامه کد در بخش ۲
// ======================================================
// ======================================================
// PART 2 — MARKET DATA & TECHNICAL ANALYSIS
// ======================================================

// ======================================================
// GET TOP 50 SYMBOLS BY TURNOVER
// ======================================================

async function getTopSymbols() {
  const result = await bybitPublicGET(
    "/v5/market/tickers",
    {
      category: CATEGORY
    }
  );

  const list = result.list || [];

  const valid = list
    .filter(item =>
      item.symbol.endsWith("USDT") &&
      safeNumber(item.turnover24h) > 0
    )
    .sort((a, b) =>
      safeNumber(b.turnover24h) -
      safeNumber(a.turnover24h)
    )
    .slice(0, 50)
    .map(item => item.symbol);

  return [...new Set([
    ...FIXED_SYMBOLS,
    ...valid
  ])];
}

// ======================================================
// GET INSTRUMENT INFORMATION
// ======================================================

async function getInstrumentInfo(symbol) {
  if (instrumentCache.has(symbol)) {
    const cached = instrumentCache.get(symbol);

    if (now() - cached.time < 60 * 60 * 1000) {
      return cached.data;
    }
  }

  const result = await bybitPublicGET(
    "/v5/market/instruments-info",
    {
      category: CATEGORY,
      symbol
    }
  );

  const item = result.list?.[0];

  if (!item || item.status !== "Trading") {
    throw new Error(`INVALID_INSTRUMENT_${symbol}`);
  }

  const lot = item.lotSizeFilter || {};
  const price = item.priceFilter || {};

  const info = {
    symbol: item.symbol,
    status: item.status,
    tickSize: safeNumber(price.tickSize),
    qtyStep: safeNumber(lot.qtyStep),
    minOrderQty: safeNumber(lot.minOrderQty),
    maxMktOrderQty: safeNumber(lot.maxMktOrderQty),
    maxOrderQty: safeNumber(lot.maxOrderQty),
    minNotionalValue: safeNumber(lot.minNotionalValue)
  };

  if (
    info.tickSize <= 0 ||
    info.qtyStep <= 0 ||
    info.minOrderQty <= 0
  ) {
    throw new Error(`INVALID_INSTRUMENT_FILTERS_${symbol}`);
  }

  instrumentCache.set(symbol, {
    time: now(),
    data: info
  });

  return info;
}

// ======================================================
// GET KLINE DATA
// ======================================================

async function getKlines(symbol, interval, limit = 200) {
  const result = await bybitPublicGET(
    "/v5/market/kline",
    {
      category: CATEGORY,
      symbol,
      interval,
      limit: String(limit)
    }
  );

  const rows = result.list || [];

  const candles = rows
    .map(row => ({
      time: safeNumber(row[0]),
      open: safeNumber(row[1]),
      high: safeNumber(row[2]),
      low: safeNumber(row[3]),
      close: safeNumber(row[4]),
      volume: safeNumber(row[5]),
      turnover: safeNumber(row[6])
    }))
    .filter(c =>
      c.time > 0 &&
      c.open > 0 &&
      c.high > 0 &&
      c.low > 0 &&
      c.close > 0
    )
    .sort((a, b) => a.time - b.time);

  // آخرین کندل ممکن است هنوز باز باشد.
  // برای تحلیل فقط کندل‌های بسته‌شده استفاده می‌شوند.
  const currentBucket = Math.floor(
    now() / (Number(interval) * 60 * 1000)
  );

  const closed = candles.filter(c =>
    Math.floor(c.time / (Number(interval) * 60 * 1000))
      < currentBucket
  );

  if (closed.length < 60) {
    throw new Error(
      `NOT_ENOUGH_CLOSED_CANDLES_${symbol}_${interval}`
    );
  }

  return closed;
}

// ======================================================
// INDICATORS
// ======================================================

function ema(values, period) {
  if (!Array.isArray(values) || values.length < period) {
    return [];
  }

  const multiplier = 2 / (period + 1);

  const result = [];

  let previous = values
    .slice(0, period)
    .reduce((a, b) => a + b, 0) / period;

  result.push(previous);

  for (let i = period; i < values.length; i++) {
    previous =
      values[i] * multiplier +
      previous * (1 - multiplier);

    result.push(previous);
  }

  return result;
}

function calculateRSI(values, period = 14) {
  if (values.length <= period) return 50;

  let gains = 0;
  let losses = 0;

  for (let i = 1; i <= period; i++) {
    const difference = values[i] - values[i - 1];

    if (difference > 0) gains += difference;
    else losses += Math.abs(difference);
  }

  let averageGain = gains / period;
  let averageLoss = losses / period;

  for (let i = period + 1; i < values.length; i++) {
    const difference = values[i] - values[i - 1];

    const gain = Math.max(0, difference);
    const loss = Math.max(0, -difference);

    averageGain =
      (averageGain * (period - 1) + gain) / period;

    averageLoss =
      (averageLoss * (period - 1) + loss) / period;
  }

  if (averageLoss === 0) return 100;

  const rs = averageGain / averageLoss;

  return 100 - 100 / (1 + rs);
}

// ======================================================
// ATR
// ======================================================

function calculateATR(candles, period = 14) {
  if (candles.length < period + 1) return 0;

  const ranges = [];

  for (let i = 1; i < candles.length; i++) {
    const current = candles[i];
    const previous = candles[i - 1];

    const range = Math.max(
      current.high - current.low,
      Math.abs(current.high - previous.close),
      Math.abs(current.low - previous.close)
    );

    ranges.push(range);
  }

  const recent = ranges.slice(-period);

  return recent.reduce((a, b) => a + b, 0) / recent.length;
}

// ======================================================
// SUPPORT / RESISTANCE
// ======================================================

function calculateSupportResistance(candles, lookback = 40) {
  const recent = candles.slice(-lookback);

  const lows = recent.map(c => c.low);
  const highs = recent.map(c => c.high);

  return {
    support: Math.min(...lows),
    resistance: Math.max(...highs)
  };
}

// ======================================================
// SWING POINTS
// ======================================================

function findSwingHighs(candles, left = 2, right = 2) {
  const result = [];

  for (
    let i = left;
    i < candles.length - right;
    i++
  ) {
    const value = candles[i].high;

    let valid = true;

    for (let j = 1; j <= left; j++) {
      if (candles[i - j].high >= value) valid = false;
    }

    for (let j = 1; j <= right; j++) {
      if (candles[i + j].high > value) valid = false;
    }

    if (valid) {
      result.push({
        index: i,
        price: value
      });
    }
  }

  return result;
}

function findSwingLows(candles, left = 2, right = 2) {
  const result = [];

  for (
    let i = left;
    i < candles.length - right;
    i++
  ) {
    const value = candles[i].low;

    let valid = true;

    for (let j = 1; j <= left; j++) {
      if (candles[i - j].low <= value) valid = false;
    }

    for (let j = 1; j <= right; j++) {
      if (candles[i + j].low < value) valid = false;
    }

    if (valid) {
      result.push({
        index: i,
        price: value
      });
    }
  }

  return result;
}

// ======================================================
// 1H TREND ANALYSIS
// ======================================================

function analyzeTrend1H(candles) {
  const closes = candles.map(c => c.close);

  const ema20Values = ema(closes, 20);
  const ema50Values = ema(closes, 50);

  const ema20 = ema20Values.at(-1);
  const ema50 = ema50Values.at(-1);

  const price = closes.at(-1);

  const rsi = calculateRSI(closes);

  const previousEma20 = ema20Values.at(-2);
  const previousEma50 = ema50Values.at(-2);

  let trend = "NEUTRAL";

  if (
    price > ema20 &&
    ema20 > ema50 &&
    previousEma20 >= previousEma50
  ) {
    trend = "BULLISH";
  }

  if (
    price < ema20 &&
    ema20 < ema50 &&
    previousEma20 <= previousEma50
  ) {
    trend = "BEARISH";
  }

  return {
    trend,
    price,
    ema20,
    ema50,
    rsi,
    candleTime: candles.at(-1).time
  };
}

// ======================================================
// 15M STRUCTURE / BOS
// ======================================================

function analyzeStructure15M(candles) {
  const price = candles.at(-1).close;

  const swingsHigh = findSwingHighs(candles);
  const swingsLow = findSwingLows(candles);

  const lastHigh = swingsHigh.at(-1)?.price || 0;
  const lastLow = swingsLow.at(-1)?.price || 0;

  const previousHigh =
    swingsHigh.at(-2)?.price || lastHigh;

  const previousLow =
    swingsLow.at(-2)?.price || lastLow;

  const recent = candles.slice(-40);

  const support = Math.min(
    ...recent.map(c => c.low)
  );

  const resistance = Math.max(
    ...recent.map(c => c.high)
  );

  const lastCandle = candles.at(-1);

  const bullishBOS =
    lastHigh > 0 &&
    lastCandle.close > lastHigh &&
    candles.at(-2).close <= lastHigh;

  const bearishBOS =
    lastLow > 0 &&
    lastCandle.close < lastLow &&
    candles.at(-2).close >= lastLow;

  let structure = "NEUTRAL";

  if (bullishBOS) structure = "BULLISH_BOS";
  else if (bearishBOS) structure = "BEARISH_BOS";

  return {
    price,
    structure,
    bullishBOS,
    bearishBOS,
    support,
    resistance,
    lastHigh,
    lastLow,
    previousHigh,
    previousLow,
    candleTime: lastCandle.time
  };
}

// ======================================================
// 5M ENTRY CONFIRMATION
// ======================================================

function analyzeEntry5M(candles, trend) {
  const last = candles.at(-1);
  const previous = candles.at(-2);

  const closes = candles.map(c => c.close);

  const rsi = calculateRSI(closes);

  const atr = calculateATR(candles);

  const bullishCandle =
    last.close > last.open &&
    last.close > previous.high;

  const bearishCandle =
    last.close < last.open &&
    last.close < previous.low;

  let side = "WAIT";

  if (
    trend === "BULLISH" &&
    bullishCandle &&
    rsi >= 50 &&
    rsi <= 70
  ) {
    side = "BUY";
  }

  if (
    trend === "BEARISH" &&
    bearishCandle &&
    rsi >= 30 &&
    rsi <= 50
  ) {
    side = "SELL";
  }

  return {
    side,
    rsi,
    atr,
    bullishCandle,
    bearishCandle,
    entry: last.close,
    candleTime: last.time
  };
}

// ======================================================
// TECHNICAL ANALYSIS COMBINER
// ======================================================

async function analyzeSymbol(symbol) {
  const d = stats.diagnostics;

  // شمارش نمادهای بررسی‌شده
  d.symbolsScanned++;

  try {
    const [
      candles1H,
      candles15M,
      candles5M,
      instrument
    ] = await Promise.all([
      getKlines(symbol, "60", 200),
      getKlines(symbol, "15", 200),
      getKlines(symbol, "5", 200),
      getInstrumentInfo(symbol)
    ]);

    // تحلیل روند یک‌ساعته
    const trend = analyzeTrend1H(candles1H);

    if (trend.trend === "BULLISH") {
      d.bullishTrend++;
    } else if (trend.trend === "BEARISH") {
      d.bearishTrend++;
    } else {
      d.neutralTrend++;
    }

    // تحلیل ساختار ۱۵ دقیقه
    const structure = analyzeStructure15M(candles15M);

    if (structure.bullishBOS) {
      d.bullishBOS++;
    } else if (structure.bearishBOS) {
      d.bearishBOS++;
    } else {
      d.noBOS++;
    }

    // تحلیل نقطه ورود ۵ دقیقه
    const entry = analyzeEntry5M(
      candles5M,
      trend.trend
    );

    const side = entry.side;

    if (side === "BUY") {
      d.buyEntries++;
    } else if (side === "SELL") {
      d.sellEntries++;
    } else {
      d.waitEntries++;
    }

    // بررسی هماهنگی روند و جهت معامله
    const trendMatches =
      (side === "BUY" && trend.trend === "BULLISH") ||
      (side === "SELL" && trend.trend === "BEARISH");

    // بررسی شکست ساختار
    const structureMatches =
      (side === "BUY" && structure.bullishBOS) ||
      (side === "SELL" && structure.bearishBOS);

    // تأیید اولیه شرایط تکنیکال
    const technicalCondition =
      isValidSide(side) &&
      trendMatches &&
      structureMatches &&
      entry.atr > 0;

    // محاسبه حد ضرر و حد سود
    const levels = calculateTradeLevels({
      side,
      entry: entry.entry,
      atr: entry.atr,
      structure,
      instrument
    });

    // بررسی نهایی شرایط ورود
    const technicalReady =
      technicalCondition &&
      levels.valid === true;

    if (technicalReady) {
      d.technicalReady++;
    } else {
      d.technicalRejected++;
    }

    // شمارش سطوح نامعتبر
    if (technicalCondition && !levels.valid) {
      d.invalidLevels++;
    }

    // دلیل رد شدن نماد
    let rejectionReason = null;

    if (!isValidSide(side)) {
      rejectionReason = "NO_VALID_ENTRY";
    } else if (!trendMatches) {
      rejectionReason = "TREND_MISMATCH";
    } else if (!structureMatches) {
      rejectionReason = "BOS_NOT_CONFIRMED";
    } else if (!(entry.atr > 0)) {
      rejectionReason = "INVALID_ATR";
    } else if (!levels.valid) {
      rejectionReason = levels.reason || "INVALID_LEVELS";
    }

    const result = {
      symbol,
      side,
      price: entry.entry,

      trend: trend.trend,
      trendData: trend,

      structure: structure.structure,
      structureData: structure,

      entryData: entry,

      technicalReady,

      rejectionReason,

      levels,

      instrument,

      candleTimes: {
        h1: trend.candleTime,
        m15: structure.candleTime,
        m5: entry.candleTime
      },

      updatedAt: new Date().toISOString()
    };

    return result;

  } catch (error) {
    d.analysisErrors++;

    return {
      symbol,
      side: "WAIT",
      technicalReady: false,
      rejectionReason: "ANALYSIS_ERROR",
      error: error.message,
      updatedAt: new Date().toISOString()
    };
  }
}
// ======================================================
// TRADE LEVELS
// ======================================================

function calculateTradeLevels({
  side,
  entry,
  atr,
  structure,
  instrument
}) {
  if (
    !isValidSide(side) ||
    !Number.isFinite(entry) ||
    entry <= 0 ||
    !Number.isFinite(atr) ||
    atr <= 0
  ) {
    return {
      valid: false,
      reason: "INVALID_INPUT"
    };
  }

  const tick = instrument.tickSize;

  if (tick <= 0) {
    return {
      valid: false,
      reason: "INVALID_TICK_SIZE"
    };
  }

  let sl;
  let riskDistance;

  if (side === "BUY") {
    const structuralSL =
      structure.lastLow > 0
        ? structure.lastLow - atr * 0.15
        : entry - atr * 1.5;

    sl = Math.min(
      entry - atr * 0.8,
      structuralSL
    );

    riskDistance = entry - sl;

  } else {
    const structuralSL =
      structure.lastHigh > 0
        ? structure.lastHigh + atr * 0.15
        : entry + atr * 1.5;

    sl = Math.max(
      entry + atr * 0.8,
      structuralSL
    );

    riskDistance = sl - entry;
  }

  if (
    !Number.isFinite(riskDistance) ||
    riskDistance <= 0 ||
    riskDistance / entry > 0.05
  ) {
    return {
      valid: false,
      reason: "INVALID_STOP_DISTANCE"
    };
  }

  const direction = side === "BUY" ? 1 : -1;

  const tp1 = entry + direction * riskDistance;
  const tp2 = entry + direction * riskDistance * 2;
  const tp3 = entry + direction * riskDistance * 3;

  const roundToTick = value =>
    round(
      Math.round(value / tick) * tick,
      10
    );

  const levels = {
    entry: roundToTick(entry),
    sl: roundToTick(sl),
    tp1: roundToTick(tp1),
    tp2: roundToTick(tp2),
    tp3: roundToTick(tp3),
    riskDistance: round(riskDistance),
    rewardRisk: 2,
    valid: true
  };

  if (side === "BUY") {
    if (
      levels.sl >= levels.entry ||
      levels.tp1 <= levels.entry ||
      levels.tp2 <= levels.entry
    ) {
      return {
        valid: false,
        reason: "INVALID_BUY_LEVELS"
      };
    }
  } else {
    if (
      levels.sl <= levels.entry ||
      levels.tp1 >= levels.entry ||
      levels.tp2 >= levels.entry
    ) {
      return {
        valid: false,
        reason: "INVALID_SELL_LEVELS"
      };
    }
  }

  return levels;
}

// ======================================================
// END OF PART 2
// ======================================================
// ======================================================
// PART 3 — AI + RISK MANAGEMENT + DEMO TRADING
// ======================================================

// ======================================================
// GROQ AI REQUEST
// ======================================================

async function callAI(prompt) {
  if (!GROQ_API_KEY) {
    stats.aiErrors++;
    stats.diagnostics.aiErrors++;

    console.error("AI ERROR: GROQ_API_KEY_MISSING");

    return {
      ok: false,
      error: "GROQ_API_KEY_MISSING"
    };
  }

  try {
    const response = await fetchJSON(
      "https://api.groq.com/openai/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${GROQ_API_KEY}`
        },
        body: JSON.stringify({
          model: "openai/gpt-oss-120b",
          temperature: 0.1,
          max_tokens: 500,
          response_format: {
            type: "json_object"
          },
          messages: [
            {
              role: "system",
              content: `
You are a conservative cryptocurrency futures analysis assistant.

Analyze only the supplied market data.
Never invent missing data.
Never guarantee profits.
If the evidence is unclear, choose WAIT.

Return JSON only:
{
  "decision": "BUY | SELL | WAIT",
  "confidence": 0,
  "reason": "short explanation"
}

Confidence must be an integer from 0 to 100.
`
            },
            {
              role: "user",
              content: prompt
            }
          ]
        })
      },
      AI_TIMEOUT_MS
    );

    const content =
      response.choices?.[0]?.message?.content;

    if (!content) {
      throw new Error("EMPTY_AI_RESPONSE");
    }

    const parsed = JSON.parse(content);

    const decision = String(
      parsed.decision || "WAIT"
    ).toUpperCase();

    if (!["BUY", "SELL", "WAIT"].includes(decision)) {
      throw new Error("INVALID_AI_DECISION");
    }

    return {
      ok: true,
      decision,
      confidence: clamp(
        Math.round(safeNumber(parsed.confidence)),
        0,
        100
      ),
      reason: String(parsed.reason || "").slice(0, 500)
    };

  } catch (error) {
    stats.aiErrors++;
    stats.diagnostics.aiErrors++;

    console.error("AI ERROR:", error.message);

    return {
      ok: false,
      error: error.message
    };
  }
}



// =======================

// ======================================================
// AI PROMPT
// ======================================================

function buildAIPrompt(analysis) {
  return JSON.stringify({
    symbol: analysis.symbol,
    price: analysis.price,

    technicalSide: analysis.side,

    trend1H: analysis.trend,

    structure15M: analysis.structure,

    rsi5M: analysis.entryData?.rsi,

    atr5M: analysis.entryData?.atr,

    entry: analysis.levels?.entry,
    stopLoss: analysis.levels?.sl,

    takeProfit1: analysis.levels?.tp1,
    takeProfit2: analysis.levels?.tp2,
    takeProfit3: analysis.levels?.tp3,

    technicalReady: analysis.technicalReady
  });
}

// ======================================================
// SCORE SYSTEM
// ======================================================

function calculateTechnicalScore(analysis) {
  if (!analysis || !analysis.technicalReady) {
    return 0;
  }

  let score = 0;

  const side = analysis.side;
  const rsi = analysis.entryData?.rsi;

  if (
    side === "BUY" &&
    analysis.trend === "BULLISH"
  ) {
    score += 25;
  }

  if (
    side === "SELL" &&
    analysis.trend === "BEARISH"
  ) {
    score += 25;
  }

  if (
    side === "BUY" &&
    analysis.structureData?.bullishBOS
  ) {
    score += 25;
  }

  if (
    side === "SELL" &&
    analysis.structureData?.bearishBOS
  ) {
    score += 25;
  }

  if (
    side === "BUY" &&
    rsi >= 50 &&
    rsi <= 68
  ) {
    score += 20;
  }

  if (
    side === "SELL" &&
    rsi >= 32 &&
    rsi <= 50
  ) {
    score += 20;
  }

  const candleConfirmed =
    side === "BUY"
      ? analysis.entryData?.bullishCandle
      : analysis.entryData?.bearishCandle;

  if (candleConfirmed) {
    score += 15;
  }

  if (analysis.levels?.valid) {
    score += 15;
  }

  return clamp(score, 0, 100);
}

// ======================================================
// PRO AI REVIEW
// ======================================================

async function reviewPro(analysis) {
  if (!analysis.technicalReady) {
    return {
      status: "NOT_READY",
      decision: "WAIT",
      confidence: 0,
      reason: "TECHNICAL_FILTER_FAILED"
    };
  }

  // شمارش درخواست هوش مصنوعی
  stats.diagnostics.aiCalls++;

  const ai = await callAI(
    buildAIPrompt(analysis)
  );

  if (!ai.ok) {
    return {
      status: "AI_UNAVAILABLE",
      decision: "WAIT",
      confidence: 0,
      reason: ai.error
    };
  }

  // پاسخ موفق هوش مصنوعی
  stats.diagnostics.aiSuccess++;

  const approved =
    ai.decision === analysis.side &&
    ai.confidence >= 75;

  // شمارش نتیجه موتور PRO
  if (approved) {
    stats.diagnostics.proApproved++;
  } else {
    stats.diagnostics.proRejected++;
  }

  return {
    status: approved ? "APPROVED" : "REJECTED",
    decision: ai.decision,
    confidence: ai.confidence,
    reason: ai.reason,
    approved
  };
}

// ======================================================
// AI IDEA REVIEW
// ======================================================

async function reviewIdea(analysis) {
  if (!analysis.technicalReady) {
    return {
      status: "NOT_READY",
      decision: "WAIT",
      confidence: 0,
      tradable: false,
      reason: "TECHNICAL_FILTER_FAILED"
    };
  }

  stats.diagnostics.aiCalls++;

  const ai = await callAI(
    buildAIPrompt(analysis)
  );

  if (!ai.ok) {
    return {
      status: "AI_UNAVAILABLE",
      decision: "WAIT",
      confidence: 0,
      tradable: false,
      reason: ai.error
    };
  }

  stats.diagnostics.aiSuccess++;

  const matchingSide =
    ai.decision === analysis.side;

  const tradable =
    matchingSide &&
    ai.confidence >= 75 &&
    analysis.levels?.valid === true;

  if (tradable) {
    stats.diagnostics.aiIdeaTradable++;
  } else {
    stats.diagnostics.aiIdeaRejected++;
  }

  return {
    status: tradable ? "READY" : "WAIT",
    decision: ai.decision,
    confidence: ai.confidence,
    tradable,
    reason: ai.reason
  };
}

// ======================================================
// DEMO ACCOUNT VALIDATION
// ======================================================

let demoAccountVerifiedAt = 0;

async function verifyDemoAccount(force = false) {
  assertDemoOnly();

  if (
    !force &&
    demoAccountVerifiedAt &&
    now() - demoAccountVerifiedAt < 60 * 1000
  ) {
    return true;
  }

  const result = await bybitPrivateGET(
    "/v5/account/wallet-balance",
    {
      accountType: "UNIFIED",
      coin: "USDT"
    }
  );

  if (!result || !Array.isArray(result.list)) {
    throw new Error("DEMO_ACCOUNT_VALIDATION_FAILED");
  }

  if (result.list.length === 0) {
    throw new Error("DEMO_ACCOUNT_EMPTY_RESPONSE");
  }

  demoAccountVerifiedAt = now();

  return true;
}

// ======================================================
// GET OPEN POSITIONS
// ======================================================

async function getOpenPositions() {
  const result = await bybitPrivateGET(
    "/v5/position/list",
    {
      category: CATEGORY,
      settleCoin: SETTLE_COIN
    }
  );

  return (result.list || []).filter(position =>
    safeNumber(position.size) > 0
  );
}

// ======================================================
// GET OPEN ORDERS
// ======================================================

async function getOpenOrders() {
  const result = await bybitPrivateGET(
    "/v5/order/realtime",
    {
      category: CATEGORY,
      settleCoin: SETTLE_COIN,
      openOnly: "0",
      limit: "50"
    }
  );

  return result.list || [];
}

// ======================================================
// GLOBAL SYMBOL CHECK
// ======================================================

async function isSymbolBusy(symbol) {
  if (symbolLocks.has(symbol)) {
    return true;
  }

  const [positions, orders] = await Promise.all([
    getOpenPositions(),
    getOpenOrders()
  ]);

  const positionExists = positions.some(p =>
    p.symbol === symbol &&
    safeNumber(p.size) > 0
  );

  const orderExists = orders.some(o =>
    o.symbol === symbol &&
    ["New", "PartiallyFilled", "Untriggered"].includes(
      o.orderStatus
    )
  );

  return positionExists || orderExists;
}

// ======================================================
// QUANTITY PRECISION
// ======================================================

function getDecimalPlaces(step) {
  const text = String(step);

  if (!text.includes(".")) return 0;

  return text.split(".")[1].length;
}

function floorToStep(value, step) {
  if (value <= 0 || step <= 0) return 0;

  const result =
    Math.floor((value + step * 1e-9) / step) * step;

  return Number(
    result.toFixed(getDecimalPlaces(step))
  );
}

// ======================================================
// RISK-BASED POSITION SIZE
// ======================================================

function calculateOrderQuantity(
  engine,
  analysis
) {
  const config = ENGINES[engine];

  if (!config || !analysis?.levels?.valid) {
    return {
      valid: false,
      reason: "INVALID_ENGINE_OR_LEVELS"
    };
  }

  const entry = safeNumber(analysis.levels.entry);
  const sl = safeNumber(analysis.levels.sl);

  const distance = Math.abs(entry - sl);

  const riskBudget = config.risk;

  if (
    entry <= 0 ||
    distance <= 0 ||
    riskBudget <= 0
  ) {
    return {
      valid: false,
      reason: "INVALID_RISK_INPUT"
    };
  }

  // مقدار ریسک دلاری تقسیم بر فاصله ورود تا حد ضرر
  const riskQuantity = riskBudget / distance;

  // سقف ارزش موقعیت بر اساس سرمایه و اهرم
  const maxNotional =
    config.capital * config.leverage;

  const marginQuantity =
    maxNotional / entry;

  let quantity = Math.min(
    riskQuantity,
    marginQuantity
  );

  const instrument = analysis.instrument;

  if (!instrument) {
    return {
      valid: false,
      reason: "INSTRUMENT_INFO_MISSING"
    };
  }

  if (
    instrument.maxMktOrderQty > 0
  ) {
    quantity = Math.min(
      quantity,
      instrument.maxMktOrderQty
    );
  }

  quantity = floorToStep(
    quantity,
    instrument.qtyStep
  );

  if (quantity < instrument.minOrderQty) {
    return {
      valid: false,
      reason: "BELOW_MINIMUM_ORDER_QTY"
    };
  }

  const notional = quantity * entry;

  if (
    instrument.minNotionalValue > 0 &&
    notional < instrument.minNotionalValue
  ) {
    return {
      valid: false,
      reason: "BELOW_MINIMUM_NOTIONAL"
    };
  }

  const actualRisk = quantity * distance;

  if (actualRisk > riskBudget * 1.001) {
    return {
      valid: false,
      reason: "RISK_LIMIT_EXCEEDED"
    };
  }

  return {
    valid: true,
    quantity: String(quantity),
    notional: round(notional, 4),
    estimatedMargin: round(
      notional / config.leverage,
      4
    ),
    estimatedRisk: round(actualRisk, 4),
    riskBudget
  };
}

// ======================================================
// SET LEVERAGE
// ======================================================

async function setSymbolLeverage(symbol, leverage) {
  try {
    await bybitPrivatePOST(
      "/v5/position/set-leverage",
      {
        category: CATEGORY,
        symbol,
        buyLeverage: String(leverage),
        sellLeverage: String(leverage)
      }
    );

    return true;

  } catch (error) {
    // Bybit may report that leverage is already set.
    if (
      String(error.message).includes("110043")
    ) {
      return true;
    }

    throw error;
  }
}

// ======================================================
// PLACE DEMO MARKET ORDER
// ======================================================

async function placeDemoOrder(engine, analysis) {
  assertDemoOnly();

  if (!isAutoTradingEnabled()) {
    return {
      ok: false,
      status: "AUTO_TRADING_DISABLED"
    };
  }

  if (
    !analysis ||
    !analysis.technicalReady ||
    !isValidSide(analysis.side) ||
    !analysis.levels?.valid
  ) {
    return {
      ok: false,
      status: "INVALID_TRADE_SIGNAL"
    };
  }

  await verifyDemoAccount();

  const busy = await isSymbolBusy(analysis.symbol);

  if (busy) {
    stats.tradesSkipped++;

    return {
      ok: false,
      status: "SYMBOL_ALREADY_HAS_POSITION_OR_ORDER"
    };
  }

  const config = ENGINES[engine];

  const sizing = calculateOrderQuantity(
    engine,
    analysis
  );

  if (!sizing.valid) {
    stats.tradesSkipped++;

    return {
      ok: false,
      status: sizing.reason
    };
  }

  const symbol = analysis.symbol;

  const positionIdx =
    analysis.side === "BUY" ? 1 : 2;

  const orderLinkId =
    `FAR-${engine}-${Date.now()}-${crypto
      .randomBytes(3)
      .toString("hex")}`.slice(0, 36);

  // قفل سراسری نماد پیش از ارسال سفارش
  if (symbolLocks.has(symbol)) {
    return {
      ok: false,
      status: "SYMBOL_LOCKED"
    };
  }

  symbolLocks.add(symbol);

  try {
    await setSymbolLeverage(
      symbol,
      config.leverage
    );

    // بررسی مجدد برای جلوگیری از تداخل دو موتور
    if (await isSymbolBusy(symbol)) {
      stats.tradesSkipped++;

      return {
        ok: false,
        status: "SYMBOL_BECAME_BUSY"
      };
    }

    const order = await bybitPrivatePOST(
      "/v5/order/create",
      {
        category: CATEGORY,
        symbol,
        side: analysis.side === "BUY" ? "Buy" : "Sell",
        orderType: "Market",
        qty: sizing.quantity,
        timeInForce: "IOC",
        positionIdx,
        reduceOnly: false,
        orderLinkId,

        stopLoss: String(analysis.levels.sl),
        slTriggerBy: "MarkPrice",
        tpslMode: "Full",
        tpOrderType: "Market",
        slOrderType: "Market",

        takeProfit: String(analysis.levels.tp2),
        tpTriggerBy: "MarkPrice"
      }
    );

    const entry = {
      engine,
      symbol,
      side: analysis.side,
      orderLinkId,
      orderId: order.orderId || null,
      orderStatus: "SUBMITTED",
      quantity: sizing.quantity,
      estimatedRisk: sizing.estimatedRisk,
      leverage: config.leverage,
      capitalAllocation: config.capital,
      entryPriceRequested: analysis.levels.entry,
      stopLoss: analysis.levels.sl,
      takeProfit1: analysis.levels.tp1,
      takeProfit2: analysis.levels.tp2,
      takeProfit3: analysis.levels.tp3,
      positionIdx,
      createdAt: new Date().toISOString()
    };

    addLedgerEntry(engine, entry);

    stats.tradesOpened++;

    return {
      ok: true,
      status: "ORDER_SUBMITTED",
      orderId: order.orderId || null,
      orderLinkId,
      sizing
    };

  } finally {
    // وضعیت واقعی سفارش در اسکن بعدی از Bybit بررسی می‌شود.
    symbolLocks.delete(symbol);
  }
}

// ======================================================
// END OF PART 3
// ======================================================
// ======================================================
// PART 4 — SCANNER + PUSH + API + SERVER
// ======================================================

// ======================================================
// EXCHANGE SYMBOL LOCK CHECK
// ======================================================

async function isExchangeSymbolBusy(symbol) {
  const [positions, orders] = await Promise.all([
    getOpenPositions(),
    getOpenOrders()
  ]);

  const positionExists = positions.some(p =>
    p.symbol === symbol &&
    safeNumber(p.size) > 0
  );

  const orderExists = orders.some(o =>
    o.symbol === symbol &&
    ["New", "PartiallyFilled", "Untriggered"].includes(
      o.orderStatus
    )
  );

  return positionExists || orderExists;
}

// ======================================================
// REPLACEMENT: SAFE DEMO ORDER
// ======================================================

async function placeDemoOrder(engine, analysis) {
  assertDemoOnly();

  if (!isAutoTradingEnabled()) {
    return {
      ok: false,
      status: "AUTO_TRADING_DISABLED"
    };
  }

  if (
    !analysis ||
    !analysis.technicalReady ||
    !isValidSide(analysis.side) ||
    !analysis.levels?.valid
  ) {
    return {
      ok: false,
      status: "INVALID_TRADE_SIGNAL"
    };
  }

  const symbol = analysis.symbol;

  // قفل هم‌زمانی قبل از هر درخواست غیرهم‌زمان
  if (symbolLocks.has(symbol)) {
    return {
      ok: false,
      status: "SYMBOL_LOCKED"
    };
  }

  symbolLocks.add(symbol);

  try {
    await verifyDemoAccount();

    // بررسی پوزیشن و سفارش واقعی در صرافی
    if (await isExchangeSymbolBusy(symbol)) {
      stats.tradesSkipped++;

      return {
        ok: false,
        status: "SYMBOL_ALREADY_BUSY"
      };
    }

    const config = ENGINES[engine];

    if (!config) {
      return {
        ok: false,
        status: "INVALID_ENGINE"
      };
    }

    const sizing = calculateOrderQuantity(
      engine,
      analysis
    );

    if (!sizing.valid) {
      stats.tradesSkipped++;

      return {
        ok: false,
        status: sizing.reason
      };
    }

    const positionIdx =
      analysis.side === "BUY" ? 1 : 2;

    const orderLinkId =
      `FAR-${engine}-${Date.now()}-${crypto
        .randomBytes(3)
        .toString("hex")}`.slice(0, 36);

    await setSymbolLeverage(
      symbol,
      config.leverage
    );

    // بررسی مجدد درست قبل از سفارش
    if (await isExchangeSymbolBusy(symbol)) {
      stats.tradesSkipped++;

      return {
        ok: false,
        status: "SYMBOL_BECAME_BUSY"
      };
    }

    const order = await bybitPrivatePOST(
      "/v5/order/create",
      {
        category: CATEGORY,
        symbol,
        side: analysis.side === "BUY" ? "Buy" : "Sell",
        orderType: "Market",
        qty: sizing.quantity,
        timeInForce: "IOC",
        positionIdx,
        reduceOnly: false,
        orderLinkId,

        tpslMode: "Full",
        stopLoss: String(analysis.levels.sl),
        slTriggerBy: "MarkPrice",
        slOrderType: "Market",

        takeProfit: String(analysis.levels.tp2),
        tpTriggerBy: "MarkPrice",
        tpOrderType: "Market"
      }
    );

    addLedgerEntry(engine, {
      symbol,
      side: analysis.side,
      orderLinkId,
      orderId: order.orderId || null,
      orderStatus: "SUBMITTED",
      quantity: sizing.quantity,
      estimatedRisk: sizing.estimatedRisk,
      leverage: config.leverage,
      capitalAllocation: config.capital,
      entryPriceRequested: analysis.levels.entry,
      stopLoss: analysis.levels.sl,
      takeProfit1: analysis.levels.tp1,
      takeProfit2: analysis.levels.tp2,
      takeProfit3: analysis.levels.tp3,
      positionIdx
    });

    stats.tradesOpened++;

    return {
      ok: true,
      status: "ORDER_SUBMITTED",
      orderId: order.orderId || null,
      orderLinkId,
      sizing
    };

  } catch (error) {
    stats.apiErrors++;

    console.error(
      "DEMO ORDER ERROR:",
      symbol,
      error.message
    );

    return {
      ok: false,
      status: "ORDER_ERROR",
      error: error.message
    };

  } finally {
    symbolLocks.delete(symbol);
  }
}

// ======================================================
// LEDGER RECONCILIATION
// ======================================================

async function reconcileLedgers() {
  if (!DEMO_TRADING || !BYBIT_API_KEY || !BYBIT_API_SECRET) {
    return;
  }

  try {
    await verifyDemoAccount();

    const [positions, orders] = await Promise.all([
      getOpenPositions(),
      getOpenOrders()
    ]);

    const openOrderIds = new Set(
      orders.map(o => o.orderId)
    );

    const openPositionSymbols = new Set(
      positions
        .filter(p => safeNumber(p.size) > 0)
        .map(p => p.symbol)
    );

    for (const ledger of [proLedger, aiLedger]) {
      for (const trade of ledger) {
        if (!trade.orderId) continue;

        if (
          trade.orderStatus === "SUBMITTED" &&
          openOrderIds.has(trade.orderId)
        ) {
          trade.orderStatus = "ORDER_OPEN";
        }

        if (
          trade.orderStatus === "SUBMITTED" &&
          openPositionSymbols.has(trade.symbol)
        ) {
          trade.orderStatus = "POSITION_OPEN";
        }
      }
    }

    saveLedgers();

  } catch (error) {
    console.error(
      "RECONCILIATION ERROR:",
      error.message
    );
  }
}

// ======================================================
// PUSH NOTIFICATIONS
// ======================================================

const VAPID_PUBLIC_KEY =
  process.env.VAPID_PUBLIC_KEY || "";

const VAPID_PRIVATE_KEY =
  process.env.VAPID_PRIVATE_KEY || "";

if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  try {
    webpush.setVapidDetails(
      "mailto:admin@example.com",
      VAPID_PUBLIC_KEY,
      VAPID_PRIVATE_KEY
    );
  } catch (error) {
    console.error("VAPID ERROR:", error.message);
  }
}

async function sendPush(subscription, payload) {
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) {
    return false;
  }

  try {
    await webpush.sendNotification(
      subscription,
      JSON.stringify(payload)
    );

    return true;

  } catch (error) {
    console.error("PUSH ERROR:", error.message);

    return false;
  }
}

async function notifyProSignal(signal) {
  const payload = {
    title: "FAROGH TRADER PRO",
    body:
      `${signal.symbol} ${signal.side} | ` +
      `Confidence: ${signal.ai.confidence}%`,
    data: {
      symbol: signal.symbol,
      side: signal.side,
      entry: signal.levels.entry,
      sl: signal.levels.sl,
      tp1: signal.levels.tp1,
      tp2: signal.levels.tp2,
      tp3: signal.levels.tp3
    }
  };

  for (const subscription of subscriptions) {
    await sendPush(subscription, payload);
  }
}

// ======================================================
// SCAN ONE SYMBOL
// ======================================================

async function scanOneSymbol(symbol) {
  const analysis = await analyzeSymbol(symbol);

  const technicalScore =
    calculateTechnicalScore(analysis);

  const result = {
    ...analysis,
    technicalScore,
    pro: null,
    aiIdea: null,
    tradeResults: []
  };

  if (!analysis.technicalReady) {
    return result;
  }

  // فقط سیگنال‌های دارای شرایط فنی بررسی می‌شوند.
  const pro = await reviewPro(analysis);

  result.pro = pro;

  if (
    pro.status === "APPROVED" &&
    pro.approved === true
  ) {
    const proSignal = {
      ...result,
      engine: "PRO",
      status: "READY",
      ai: pro
    };

    proSignals.push(proSignal);

    stats.proSignals++;

    await notifyProSignal(proSignal);

    if (isAutoTradingEnabled()) {
      const trade = await placeDemoOrder(
        "PRO",
        analysis
      );

      result.tradeResults.push({
        engine: "PRO",
        ...trade
      });
    }
  }

  // موتور مستقل AI IDEA
  const idea = await reviewIdea(analysis);

  result.aiIdea = idea;

  if (
    idea.tradable === true &&
    isValidSide(idea.decision)
  ) {
    const ideaSignal = {
      ...result,
      engine: "AI_IDEA",
      status: "READY",
      ai: idea
    };

    aiIdeas.push(ideaSignal);

    stats.aiIdeas++;

    if (isAutoTradingEnabled()) {
      const trade = await placeDemoOrder(
        "AI_IDEA",
        analysis
      );

      result.tradeResults.push({
        engine: "AI_IDEA",
        ...trade
      });
    }
  }

  return result;
}

// ======================================================
// MAIN SCANNER
// ======================================================

async function runScan() {
  if (isScanning) {
    return {
      ok: false,
      status: "SCAN_ALREADY_RUNNING"
    };
  }

  isScanning = true;

  const startedAt = now();

  try {
    // صفر کردن آمار تشخیصی برای اسکن جدید
    for (const key of Object.keys(stats.diagnostics)) {
      stats.diagnostics[key] = 0;
    }

    const symbols = await getTopSymbols();

    signals = [];
    proSignals = [];
    aiIdeas = [];

    // برای جلوگیری از فشار بیش از حد به API
    const batchSize = 5;

    for (
      let i = 0;
      i < symbols.length;
      i += batchSize
    ) {
      const batch = symbols.slice(
        i,
        i + batchSize
      );

      const results = await Promise.all(
        batch.map(symbol =>
          scanOneSymbol(symbol).catch(error => ({
            symbol,
            side: "WAIT",
            technicalReady: false,
            rejectionReason: "SCAN_ERROR",
            error: error.message
          }))
        )
      );

      signals.push(...results);
    }

    stats.scans++;

    lastScanTime = new Date().toISOString();

    lastScanError = null;

    await reconcileLedgers();

    // گزارش تشخیصی همین اسکن
    const diagnosticReport = {
      ...stats.diagnostics,
      aiErrors: stats.aiErrors
    };

    return {
      ok: true,

      symbolsScanned: symbols.length,

      signals: signals.length,

      proSignals: proSignals.length,

      aiIdeas: aiIdeas.length,

      diagnostics: diagnosticReport,

      durationMs: now() - startedAt,

      time: lastScanTime
    };

  } catch (error) {
    lastScanError = error.message;

    stats.apiErrors++;

    console.error("SCAN ERROR:", error.message);

    return {
      ok: false,
      error: error.message,
      diagnostics: {
        ...stats.diagnostics,
        aiErrors: stats.aiErrors
      }
    };

  } finally {
    isScanning = false;
  }
}

// ======================================================
// AUTO SCAN TIMER
// ======================================================

let scanTimer = null;

function startScanner() {
  if (scanTimer) {
    clearInterval(scanTimer);
  }

  runScan().catch(error => {
    console.error("INITIAL SCAN ERROR:", error.message);
  });

  scanTimer = setInterval(() => {
    runScan().catch(error => {
      console.error("SCHEDULED SCAN ERROR:", error.message);
    });
  }, SCAN_INTERVAL_MS);

  console.log("SCANNER STARTED — 60 SECOND INTERVAL");
}

// ======================================================
// API ROUTES
// ======================================================

app.get("/", (req, res) => {
  res.json({
    name: "FAROGH TRADER PRO",
    version: "FINAL DEMO",
    status: "ONLINE",
    market: "Bybit USDT Linear",
    demoEndpoint: BYBIT_BASE_URL,
    autoTrading: isAutoTradingEnabled(),
    scanInterval: 60
  });
});

// ------------------------------------------------------
// STATUS
// ------------------------------------------------------

app.get("/api/status", (req, res) => {
  res.json({
    ok: true,
    status: isScanning ? "SCANNING" : "ONLINE",
    lastScanTime,
    lastScanError,
    autoTrading: isAutoTradingEnabled(),
    demoTrading: DEMO_TRADING,
    capital: TOTAL_CAPITAL,
    engines: ENGINES,
    stats
  });
});

// ------------------------------------------------------
// ALL SIGNALS
// ------------------------------------------------------

app.get("/api/signals", (req, res) => {
  res.json({
    ok: true,
    count: signals.length,
    signals
  });
});

// ------------------------------------------------------
// PRO SIGNALS
// ------------------------------------------------------

app.get("/api/ready", (req, res) => {
  res.json({
    ok: true,
    count: proSignals.length,
    signals: proSignals
  });
});

// ------------------------------------------------------
// AI IDEAS
// ------------------------------------------------------

app.get("/api/ai-ideas", (req, res) => {
  res.json({
    ok: true,
    count: aiIdeas.length,
    ideas: aiIdeas
  });
});

// ------------------------------------------------------
// MANUAL SCAN
// ------------------------------------------------------

app.get("/api/scan", async (req, res) => {
  const result = await runScan();

  res.json(result);
});

// ------------------------------------------------------
// LEDGERS
// ------------------------------------------------------

app.get("/api/ledger/pro", (req, res) => {
  res.json({
    ok: true,
    engine: "PRO",
    capital: ENGINES.PRO.capital,
    trades: proLedger
  });
});

app.get("/api/ledger/ai-idea", (req, res) => {
  res.json({
    ok: true,
    engine: "AI_IDEA",
    capital: ENGINES.AI_IDEA.capital,
    trades: aiLedger
  });
});

// ------------------------------------------------------
// VAPID PUBLIC KEY
// ------------------------------------------------------

app.get("/api/vapid-public-key", (req, res) => {
  res.json({
    publicKey: VAPID_PUBLIC_KEY
  });
});

// سازگاری با نام مسیر نسخه‌های قبلی
app.get("/api/vapid", (req, res) => {
  res.json({
    publicKey: VAPID_PUBLIC_KEY
  });
});

// ------------------------------------------------------
// PUSH SUBSCRIPTION
// ------------------------------------------------------

app.post("/api/subscribe", (req, res) => {
  const subscription = req.body;

  if (
    !subscription ||
    !subscription.endpoint ||
    !subscription.keys
  ) {
    return res.status(400).json({
      ok: false,
      error: "INVALID_SUBSCRIPTION"
    });
  }

  const exists = subscriptions.some(s =>
    s.endpoint === subscription.endpoint
  );

  if (!exists) {
    subscriptions.push(subscription);
  }

  res.json({
    ok: true,
    subscribed: true
  });
});

// ------------------------------------------------------
// TEST PUSH
// ------------------------------------------------------

app.post("/api/test-push", async (req, res) => {
  let sent = 0;

  for (const subscription of subscriptions) {
    const ok = await sendPush(subscription, {
      title: "FAROGH TRADER PRO",
      body: "Push notification test",
      data: {}
    });

    if (ok) sent++;
  }

  res.json({
    ok: true,
    sent,
    total: subscriptions.length
  });
});

// ------------------------------------------------------
// DEMO ACCOUNT STATUS
// ------------------------------------------------------

app.get("/api/demo-status", async (req, res) => {
  if (!DEMO_TRADING) {
    return res.json({
      ok: false,
      demoTrading: false,
      message: "DEMO_TRADING_DISABLED"
    });
  }

  try {
    await verifyDemoAccount(true);

    const positions = await getOpenPositions();

    const orders = await getOpenOrders();

    res.json({
      ok: true,
      demoTrading: true,
      verified: true,
      openPositions: positions.length,
      openOrders: orders.length
    });

  } catch (error) {
    res.status(503).json({
      ok: false,
      verified: false,
      error: error.message
    });
  }
});

// ======================================================
// SERVER START
// ======================================================

app.listen(PORT, () => {
  console.log("====================================");
  console.log(" FAROGH TRADER PRO");
  console.log(" FINAL DEMO VERSION");
  console.log("====================================");

  console.log("PORT:", PORT);
  console.log("ENDPOINT:", BYBIT_BASE_URL);
  console.log("SCAN INTERVAL:", SCAN_INTERVAL_MS);
  console.log("TOTAL CAPITAL:", TOTAL_CAPITAL);
  console.log("PRO CAPITAL:", ENGINES.PRO.capital);
  console.log("AI IDEA CAPITAL:", ENGINES.AI_IDEA.capital);
  console.log("PRO RISK:", ENGINES.PRO.risk);
  console.log("AI IDEA RISK:", ENGINES.AI_IDEA.risk);
  console.log("LEVERAGE:", ENGINES.PRO.leverage);
  console.log("AUTO TRADING:", isAutoTradingEnabled());

  startScanner();
});

// ======================================================
// END OF PART 4
// FAROGH TRADER PRO
// ======================================================
