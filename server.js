// ======================================================
// FAROGH TRADER PRO V8.9
// BYBIT USDT PERPETUAL FUTURES
// TOP 50 CRYPTO TURNOVER SCANNER
//
// 1H TREND | 15M MARKET STRUCTURE | 5M ENTRY
// CLOSED CANDLE ANALYSIS
// EMA + RSI WILDER + ATR WILDER + VOLUME
// SWING HIGH / LOW + BOS
// BREAKOUT QUALITY FILTER
// ATR STOP LOSS + 3 TAKE PROFITS
// PUSH NOTIFICATIONS
// SIGNAL ONLY - NO AUTO TRADING
// ======================================================

const express = require("express");
const cors = require("cors");
const webpush = require("web-push");
const fs = require("fs");
const path = require("path");
require("dotenv").config();

const app = express();

const VERSION = "8.9";
const PORT = process.env.PORT || 3000;
const BYBIT = "https://api.bybit.com";

const CONFIG = {
  MAX_SYMBOLS: 50,
  SCAN_INTERVAL: 60000,

  MIN_READY_SCORE: 85,
  SPECIAL_SCORE: 92,

  KLINE_LIMIT: 120,
  MIN_VOLUME_RATIO: 1.20,

  ATR_STOP_MULTIPLIER: 1.5,

  TP1_R: 1,
  TP2_R: 2,
  TP3_R: 3,

  REQUEST_TIMEOUT: 15000,
  RETRIES: 2,
  CONCURRENCY: 6,

  INSTRUMENT_CACHE_MS: 30 * 60 * 1000,
  ALERT_CACHE_LIMIT: 3000
};

// نمادهای غیررمزارزی شناخته‌شده
const BLOCKED_BASES = new Set([
  "NVDA", "TSLA", "AAPL", "AMZN", "GOOGL",
  "MSFT", "META", "COIN", "MSTR", "AMD",
  "INTC", "NFLX", "QQQ", "SPY", "SOXL",
  "SOXS", "XAU", "XAG", "GOLD", "SILVER",
  "HG", "CL", "USO", "UNG", "SLV",
  "GLD", "BABA", "PLTR", "HOOD", "ORCL"
]);

app.use(cors());
app.use(express.json({ limit: "1mb" }));

// ======================================================
// FILE STORAGE
// ======================================================

const SUB_FILE = path.join(__dirname, "subscriptions.json");
const ALERT_FILE = path.join(__dirname, "sent-alerts.json");

function loadJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;

    const data = JSON.parse(
      fs.readFileSync(file, "utf8")
    );

    return data ?? fallback;
  } catch (e) {
    console.error("JSON LOAD ERROR:", e.message);
    return fallback;
  }
}

function saveJson(file, data) {
  try {
    fs.writeFileSync(
      file,
      JSON.stringify(data, null, 2)
    );
  } catch (e) {
    console.error("JSON SAVE ERROR:", e.message);
  }
}

let subscriptions = loadJson(SUB_FILE, []);
let sentAlerts = loadJson(ALERT_FILE, []);

if (!Array.isArray(subscriptions)) subscriptions = [];
if (!Array.isArray(sentAlerts)) sentAlerts = [];

// ======================================================
// PUSH CONFIGURATION
// ======================================================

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

let signals = [];

let selectedSymbolCount = 0;
let instrumentCache = null;
let instrumentCacheTime = 0;

// ======================================================
// HELPERS
// ======================================================

const sleep = ms =>
  new Promise(resolve => setTimeout(resolve, ms));

function number(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function average(values) {
  if (!values.length) return 0;

  return values.reduce((a, b) => a + b, 0) /
    values.length;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function intervalMs(interval) {
  return Number(interval) * 60 * 1000;
}

function round(value, decimals = 2) {
  return Number(number(value).toFixed(decimals));
}

// ======================================================
// BYBIT REQUEST WITH FULL TIMEOUT
// ======================================================

async function requestJson(endpoint, params = {}) {
  const query = new URLSearchParams(params).toString();
  const url = `${BYBIT}${endpoint}?${query}`;

  let lastError;

  for (
    let attempt = 0;
    attempt <= CONFIG.RETRIES;
    attempt++
  ) {
    const controller = new AbortController();

    const timeout = setTimeout(
      () => controller.abort(),
      CONFIG.REQUEST_TIMEOUT
    );

    try {
      const response = await fetch(url, {
        method: "GET",
        signal: controller.signal,
        headers: {
          "User-Agent": `FAROGH-Trader/${VERSION}`
        }
      });

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      const data = await response.json();

      if (data.retCode !== 0) {
        throw new Error(
          `BYBIT ${data.retCode}: ${data.retMsg}`
        );
      }

      return data.result;

    } catch (e) {
      lastError = e;

      if (e.name === "AbortError") {
        lastError = new Error("BYBIT REQUEST TIMEOUT");
      }

      if (attempt < CONFIG.RETRIES) {
        await sleep(600 * (attempt + 1));
      }

    } finally {
      clearTimeout(timeout);
    }
  }

  throw lastError || new Error("REQUEST FAILED");
}

// ======================================================
// VALID LINEAR PERPETUAL SYMBOLS
// ======================================================

async function getValidSymbols() {
  const now = Date.now();

  if (
    instrumentCache &&
    now - instrumentCacheTime < CONFIG.INSTRUMENT_CACHE_MS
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

    if (cursor) params.cursor = cursor;

    const result = await requestJson(
      "/v5/market/instruments-info",
      params
    );

    for (const item of result.list || []) {
      const base = item.baseCoin;

      if (
        item.status !== "Trading" ||
        item.contractType !== "LinearPerpetual" ||
        item.quoteCoin !== "USDT" ||
        item.settleCoin !== "USDT" ||
        !item.symbol.endsWith("USDT") ||
        !item.priceFilter?.tickSize ||
        !base ||
        BLOCKED_BASES.has(base)
      ) {
        continue;
      }

      valid.set(item.symbol, item);
    }

    cursor = result.nextPageCursor;

    if (!cursor) break;
  }

  instrumentCache = valid;
  instrumentCacheTime = now;

  return valid;
}

// ======================================================
// TOP 50 BY 24H TURNOVER
// ======================================================

async function getTopSymbols() {
  const validSymbols = await getValidSymbols();

  const result = await requestJson(
    "/v5/market/tickers",
    { category: "linear" }
  );

  const ranked = (result.list || [])
    .filter(item => {
      return (
        validSymbols.has(item.symbol) &&
        number(item.turnover24h) > 0
      );
    })
    .sort((a, b) =>
      number(b.turnover24h) -
      number(a.turnover24h)
    )
    .slice(0, CONFIG.MAX_SYMBOLS);

  return ranked.map(item => ({
    ...item,
    instrument: validSymbols.get(item.symbol)
  }));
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
      time: number(c[0]),
      open: number(c[1]),
      high: number(c[2]),
      low: number(c[3]),
      close: number(c[4]),
      volume: number(c[5]),
      turnover: number(c[6])
    }))
    .filter(c =>
      c.time > 0 &&
      c.time + duration <= now &&
      c.open > 0 &&
      c.close > 0 &&
      c.high >= c.low &&
      c.low > 0
    )
    .sort((a, b) => a.time - b.time);
}

// ======================================================
// EMA
// ======================================================

function EMA(values, period) {
  if (values.length < period) return [];

  const multiplier = 2 / (period + 1);

  let current = average(
    values.slice(0, period)
  );

  const output = [current];

  for (let i = period; i < values.length; i++) {
    current =
      values[i] * multiplier +
      current * (1 - multiplier);

    output.push(current);
  }

  return output;
}

// ======================================================
// RSI WILDER
// ======================================================

function RSI(values, period = 14) {
  if (values.length < period + 1) return 50;

  let gains = 0;
  let losses = 0;

  for (let i = 1; i <= period; i++) {
    const diff = values[i] - values[i - 1];

    gains += Math.max(diff, 0);
    losses += Math.max(-diff, 0);
  }

  let avgGain = gains / period;
  let avgLoss = losses / period;

  for (let i = period + 1; i < values.length; i++) {
    const diff = values[i] - values[i - 1];

    avgGain =
      (avgGain * (period - 1) +
        Math.max(diff, 0)) / period;

    avgLoss =
      (avgLoss * (period - 1) +
        Math.max(-diff, 0)) / period;
  }

  if (avgLoss === 0) return 100;
  if (avgGain === 0) return 0;

  const rs = avgGain / avgLoss;

  return 100 - 100 / (1 + rs);
}

// ======================================================
// ATR WILDER
// ======================================================

function ATR(candles, period = 14) {
  if (candles.length < period + 1) return 0;

  const ranges = [];

  for (let i = 1; i < candles.length; i++) {
    const current = candles[i];
    const previous = candles[i - 1];

    ranges.push(Math.max(
      current.high - current.low,
      Math.abs(current.high - previous.close),
      Math.abs(current.low - previous.close)
    ));
  }

  if (ranges.length < period) return 0;

  let currentATR = average(
    ranges.slice(0, period)
  );

  for (let i = period; i < ranges.length; i++) {
    currentATR =
      (currentATR * (period - 1) + ranges[i]) /
      period;
  }

  return currentATR;
}

// ======================================================
// VOLUME RATIO
// ======================================================

function volumeRatio(candles) {
  if (candles.length < 22) return 0;

  const current = candles[candles.length - 1];

  const previous = candles
    .slice(-21, -1)
    .map(c => c.volume);

  const avg = average(previous);

  if (avg <= 0) return 0;

  return current.volume / avg;
}

// ======================================================
// CANDLE QUALITY
// ======================================================

function candleQuality(candle, side) {
  const range = candle.high - candle.low;

  if (range <= 0) return false;

  const body = Math.abs(
    candle.close - candle.open
  );

  const bodyRatio = body / range;

  const closePosition =
    (candle.close - candle.low) / range;

  if (side === "BUY") {
    return (
      candle.close > candle.open &&
      bodyRatio >= 0.50 &&
      closePosition >= 0.75
    );
  }

  return (
    candle.close < candle.open &&
    bodyRatio >= 0.50 &&
    closePosition <= 0.25
  );
}

// ======================================================
// 1H TREND
// ======================================================

function analyzeTrend(candles) {
  const closes = candles.map(c => c.close);

  const ema20 = EMA(closes, 20);
  const ema50 = EMA(closes, 50);

  if (ema20.length < 6 || ema50.length < 6) {
    return {
      side: "WAIT",
      score: 0
    };
  }

  const e20 = ema20[ema20.length - 1];
  const e50 = ema50[ema50.length - 1];

  const oldE20 = ema20[ema20.length - 5];

  const price = closes[closes.length - 1];

  const slope = (e20 - oldE20) / oldE20;

  if (
    price > e20 &&
    e20 > e50 &&
    slope > 0.0005
  ) {
    return {
      side: "BUY",
      score: 25,
      ema20: e20,
      ema50: e50,
      slope
    };
  }

  if (
    price < e20 &&
    e20 < e50 &&
    slope < -0.0005
  ) {
    return {
      side: "SELL",
      score: 25,
      ema20: e20,
      ema50: e50,
      slope
    };
  }

  return {
    side: "WAIT",
    score: 0,
    ema20: e20,
    ema50: e50,
    slope
  };
}

// ======================================================
// SWING HIGH / LOW DETECTION
// ======================================================

function findSwings(candles, left = 2, right = 2) {
  const highs = [];
  const lows = [];

  for (
    let i = left;
    i < candles.length - right;
    i++
  ) {
    let isHigh = true;
    let isLow = true;

    for (let j = i - left; j <= i + right; j++) {
      if (j === i) continue;

      if (candles[j].high >= candles[i].high) {
        isHigh = false;
      }

      if (candles[j].low <= candles[i].low) {
        isLow = false;
      }
    }

    if (isHigh) {
      highs.push({
        price: candles[i].high,
        index: i
      });
    }

    if (isLow) {
      lows.push({
        price: candles[i].low,
        index: i
      });
    }
  }

  return { highs, lows };
}

// ======================================================
// 15M MARKET STRUCTURE + BOS
// ======================================================

function analyzeStructure(candles, side) {
  if (candles.length < 30 || side === "WAIT") {
    return {
      confirmed: false,
      score: 0
    };
  }

  const current = candles[candles.length - 1];

  const closes = candles.map(c => c.close);
  const ema20 = EMA(closes, 20);

  if (!ema20.length) {
    return {
      confirmed: false,
      score: 0
    };
  }

  const currentEma = ema20[ema20.length - 1];

  const swings = findSwings(candles.slice(0, -1));

  const lastHigh = swings.highs.at(-1);
  const lastLow = swings.lows.at(-1);

  const support = lastLow?.price || 0;
  const resistance = lastHigh?.price || 0;

  let bos = false;

  if (side === "BUY" && lastHigh) {
    bos =
      current.close > lastHigh.price &&
      current.close > currentEma &&
      current.close > current.open;
  }

  if (side === "SELL" && lastLow) {
    bos =
      current.close < lastLow.price &&
      current.close < currentEma &&
      current.close < current.open;
  }

  return {
    confirmed: bos,
    score: bos ? 20 : 0,
    bos,
    support,
    resistance,
    ema20: currentEma
  };
}

// ======================================================
// 5M ENTRY + BREAKOUT FILTER
// ======================================================

function analyzeEntry(candles, side) {
  if (candles.length < 15 || side === "WAIT") {
    return {
      confirmed: false,
      score: 0
    };
  }

  const current = candles[candles.length - 1];

  const previous = candles.slice(-6, -1);

  const previousHigh = Math.max(
    ...previous.map(c => c.high)
  );

  const previousLow = Math.min(
    ...previous.map(c => c.low)
  );

  let breakout = false;

  if (side === "BUY") {
    breakout =
      current.close > previousHigh &&
      candleQuality(current, "BUY");
  }

  if (side === "SELL") {
    breakout =
      current.close < previousLow &&
      candleQuality(current, "SELL");
  }

  return {
    confirmed: breakout,
    score: breakout ? 20 : 0,
    candleTime: current.time,
    entry: current.close,
    previousHigh,
    previousLow
  };
}

// ======================================================
// RSI FILTER
// ======================================================

function rsiScore(rsi, side) {
  if (side === "BUY") {
    return rsi >= 50 && rsi <= 68 ? 10 : 0;
  }

  if (side === "SELL") {
    return rsi >= 32 && rsi <= 50 ? 10 : 0;
  }

  return 0;
}

// ======================================================
// PRICE ROUNDING
// ======================================================

function priceDecimals(tick) {
  const value = String(tick).toLowerCase();

  if (value.includes("e-")) {
    return Number(value.split("e-")[1]);
  }

  if (!value.includes(".")) return 0;

  return value.split(".")[1].length;
}

function roundPrice(price, tick) {
  const step = number(tick);

  if (!step || !Number.isFinite(price)) {
    return price;
  }

  const rounded =
    Math.round(price / step) * step;

  return Number(
    rounded.toFixed(priceDecimals(tick))
  );
}

// ======================================================
// SCORE ENGINE
// ======================================================

function calculateScore(
  trend,
  structure,
  entry,
  volume,
  rsi,
  atrValue,
  price
) {
  let score = 0;

  score += trend.score;
  score += structure.score;
  score += entry.score;

  if (volume >= CONFIG.MIN_VOLUME_RATIO) {
    score += 15;
  }

  score += rsiScore(rsi, trend.side);

  const atrPercent =
    price > 0 ? atrValue / price : 0;

  if (
    atrPercent >= 0.001 &&
    atrPercent <= 0.08
  ) {
    score += 10;
  }

  return clamp(score, 0, 100);
}

// ======================================================
// SIGNAL ANALYSIS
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
      return null;
    }

    const trend = analyzeTrend(h1);

    const structure = analyzeStructure(
      m15,
      trend.side
    );

    const entrySignal = analyzeEntry(
      m5,
      trend.side
    );

    const closes = m5.map(c => c.close);

    const rsi = RSI(closes);
    const atrValue = ATR(m5);
    const volume = volumeRatio(m5);

    const currentPrice =
      m5[m5.length - 1].close;

    const score = calculateScore(
      trend,
      structure,
      entrySignal,
      volume,
      rsi,
      atrValue,
      currentPrice
    );

    const ready =
      trend.side !== "WAIT" &&
      structure.confirmed &&
      entrySignal.confirmed &&
      volume >= CONFIG.MIN_VOLUME_RATIO &&
      score >= CONFIG.MIN_READY_SCORE &&
      atrValue > 0;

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
        tick
      );

      const risk =
        atrValue * CONFIG.ATR_STOP_MULTIPLIER;

      if (trend.side === "BUY") {
        stopLoss = roundPrice(
          entry - risk,
          tick
        );

        tp1 = roundPrice(
          entry + risk * CONFIG.TP1_R,
          tick
        );

        tp2 = roundPrice(
          entry + risk * CONFIG.TP2_R,
          tick
        );

        tp3 = roundPrice(
          entry + risk * CONFIG.TP3_R,
          tick
        );

        if (!(
          stopLoss < entry &&
          entry < tp1 &&
          tp1 < tp2 &&
          tp2 < tp3
        )) {
          return null;
        }
      } else {
        stopLoss = roundPrice(
          entry + risk,
          tick
        );

        tp1 = roundPrice(
          entry - risk * CONFIG.TP1_R,
          tick
        );

        tp2 = roundPrice(
          entry - risk * CONFIG.TP2_R,
          tick
        );

        tp3 = roundPrice(
          entry - risk * CONFIG.TP3_R,
          tick
        );

        if (!(
          stopLoss > entry &&
          entry > tp1 &&
          tp1 > tp2 &&
          tp2 > tp3 &&
          tp3 > 0
        )) {
          return null;
        }
      }
    }

    let reason = "در انتظار تأیید شرایط ورود";

    if (trend.side === "WAIT") {
      reason = "روند یک‌ساعته مشخص نیست";
    } else if (!structure.confirmed) {
      reason = "در انتظار شکست ساختار ۱۵ دقیقه";
    } else if (!entrySignal.confirmed) {
      reason = "در انتظار شکست معتبر ۵ دقیقه";
    } else if (volume < CONFIG.MIN_VOLUME_RATIO) {
      reason = "حجم معاملات کافی نیست";
    } else if (score < CONFIG.MIN_READY_SCORE) {
      reason = "امتیاز همگرایی کمتر از حد مجاز است";
    } else if (ready) {
      reason = "تمام فیلترهای ورود تأیید شدند";
    }

    let status = "WAIT";

    if (trend.side === "WAIT") {
      status = "WAIT_TREND";
    } else if (!structure.confirmed) {
      status = "WAIT_STRUCTURE";
    } else if (!entrySignal.confirmed) {
      status = "WAIT_ENTRY";
    } else if (volume < CONFIG.MIN_VOLUME_RATIO) {
      status = "WAIT_VOLUME";
    } else if (score < CONFIG.MIN_READY_SCORE) {
      status = "WAIT_SCORE";
    } else if (ready) {
      status = "READY";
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
        ready && score >= CONFIG.SPECIAL_SCORE,

      price: currentPrice,

      entry,
      stopLoss,
      sl: stopLoss,

      tp1,
      tp2,
      tp3,

      rsi: round(rsi, 2),

      atr: Number(atrValue.toPrecision(6)),

      atrPercent: round(
        atrValue / currentPrice * 100,
        3
      ),

      volumeRatio: round(volume, 2),

      trend: trend.side,

      trendScore: trend.score,

      structureConfirmed: structure.confirmed,

      entryConfirmed: entrySignal.confirmed,

      bos: structure.bos || false,

      support: structure.support || 0,

      resistance: structure.resistance || 0,

      candleTime: entrySignal.candleTime || 0,

      turnover24h: number(item.turnover24h),

      updatedAt: new Date().toISOString()
    };

  } catch (e) {
    scanErrors++;

    console.error(
      `ANALYSIS ERROR ${symbol}:`,
      e.message
    );

    return null;
  }
}

// ======================================================
// CONCURRENCY CONTROL
// ======================================================

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);

  let index = 0;

  async function runner() {
    while (true) {
      const current = index++;

      if (current >= items.length) return;

      try {
        results[current] =
          await worker(items[current]);
      } catch (e) {
        scanErrors++;

        console.error("WORKER ERROR:", e.message);

        results[current] = null;
      }
    }
  }

  const workers = Array.from(
    {
      length: Math.min(limit, items.length)
    },
    () => runner()
  );

  await Promise.all(workers);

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
  if (!pushConfigured || !subscriptions.length) {
    return;
  }

  const key = alertKey(signal);

  if (sentAlerts.includes(key)) return;

  const payload = JSON.stringify({
    title: `FAROGH Trader | ${signal.side}`,
    body:
      `${signal.symbol}\n` +
      `Entry: ${signal.entry}\n` +
      `SL: ${signal.stopLoss}\n` +
      `TP1: ${signal.tp1}\n` +
      `Score: ${signal.score}/100`,
    tag: key,
    url: "https://kia20k.github.io/FAR-Trader/"
  });

  let successCount = 0;

  const remaining = [];

  for (const sub of subscriptions) {
    try {
      await webpush.sendNotification(
        sub,
        payload
      );

      successCount++;
      remaining.push(sub);

    } catch (e) {
      const status = e.statusCode;

      if (status !== 404 && status !== 410) {
        remaining.push(sub);

        console.error(
          "PUSH ERROR:",
          e.message
        );
      } else {
        console.log("REMOVED EXPIRED SUBSCRIPTION");
      }
    }
  }

  subscriptions = remaining;
  saveJson(SUB_FILE, subscriptions);

  if (successCount > 0) {
    sentAlerts.push(key);

    if (
      sentAlerts.length >
      CONFIG.ALERT_CACHE_LIMIT
    ) {
      sentAlerts = sentAlerts.slice(
        -CONFIG.ALERT_CACHE_LIMIT
      );
    }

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
      message: "SCAN ALREADY RUNNING"
    };
  }

  scanning = true;

  const started = Date.now();
  scanErrors = 0;

  try {
    const topSymbols = await getTopSymbols();

    selectedSymbolCount = topSymbols.length;

    const results = await mapLimit(
      topSymbols,
      CONFIG.CONCURRENCY,
      analyzeSymbol
    );

    signals = results
      .filter(Boolean)
      .sort((a, b) => {
        if (a.ready !== b.ready) {
          return a.ready ? -1 : 1;
        }

        return b.score - a.score;
      });

    const readySignals = signals.filter(
      s => s.ready
    );

    for (const signal of readySignals) {
      await sendPush(signal);
    }

    lastScan = new Date().toISOString();

    scanCount++;

    scanDurationMs = Date.now() - started;

    lastError = null;

    console.log(
      `SCAN ${scanCount} | ` +
      `${selectedSymbolCount} selected | ` +
      `${signals.length} analyzed | ` +
      `${readySignals.length} ready | ` +
      `${scanDurationMs}ms`
    );

    return {
      success: true,
      count: signals.length,
      selectedSymbols: selectedSymbolCount
    };

  } catch (e) {
    lastError = e.message;

    console.error("SCAN ERROR:", e.message);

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
  const tradable = signals.filter(s => s.ready);

  return {
    online: true,

    version: VERSION,

    scanning,

    lastScan,

    error: lastError,

    scanErrors,

    signalCount: signals.length,

    tradableSignals: tradable.length,

    watchSignals: signals.length - tradable.length,

    strongSignals: tradable.filter(
      s => s.score >= CONFIG.MIN_READY_SCORE
    ).length,

    specialSignals: tradable.filter(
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

    specialScore: CONFIG.SPECIAL_SCORE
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
    message: "Bybit Futures Scanner Running"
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
  const ready = signals.filter(s => s.ready);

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
  try {
    const sub = req.body;

    if (
      !sub ||
      !sub.endpoint ||
      !sub.keys ||
      !sub.keys.p256dh ||
      !sub.keys.auth
    ) {
      return res.status(400).json({
        success: false,
        error: "INVALID SUBSCRIPTION"
      });
    }

    const index = subscriptions.findIndex(
      item => item.endpoint === sub.endpoint
    );

    if (index >= 0) {
      subscriptions[index] = sub;
    } else {
      subscriptions.push(sub);
    }

    saveJson(SUB_FILE, subscriptions);

    res.json({
      success: true,
      subscriptions: subscriptions.length
    });

  } catch (e) {
    res.status(500).json({
      success: false,
      error: e.message
    });
  }
});

// ======================================================
// TEST PUSH
// ======================================================

app.post("/api/test-push", async (req, res) => {
  if (!pushConfigured) {
    return res.status(400).json({
      success: false,
      error: "VAPID NOT CONFIGURED"
    });
  }

  if (!subscriptions.length) {
    return res.status(400).json({
      success: false,
      error: "NO SUBSCRIPTIONS"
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
          body: "اعلان آزمایشی با موفقیت ارسال شد 🚀",
          tag: "farogh-test"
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

      console.error("TEST PUSH ERROR:", e.message);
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
  const result = await runScan();

  res.json({
    ...result,
    status: getStatus()
  });
});

app.post("/api/scan", async (req, res) => {
  const result = await runScan();

  res.json({
    ...result,
    status: getStatus()
  });
});

// ======================================================
// START SERVER
// ======================================================

app.listen(PORT, () => {
  console.log("--------------------------------");
  console.log("FAROGH TRADER PRO V" + VERSION);
  console.log("BYBIT USDT PERPETUAL FUTURES");
  console.log("TOP 50 TURNOVER SCANNER");
  console.log("1H TREND | 15M BOS | 5M ENTRY");
  console.log("SIGNAL ONLY - NO AUTO TRADING");
  console.log("--------------------------------");

  runScan();

  setInterval(
    runScan,
    CONFIG.SCAN_INTERVAL
  );
});
