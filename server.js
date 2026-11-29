// ======================================================
// FAROGH TRADER PRO V8.8
// BYBIT USDT PERPETUAL FUTURES
// TOP 50 BY 24H TURNOVER
//
// 1H TREND | 15M STRUCTURE | 5M ENTRY
// CLOSED CANDLE ANALYSIS
// EMA + RSI + ATR + VOLUME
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

const VERSION = "8.8";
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

  REQUEST_TIMEOUT: 12000,
  CONCURRENCY: 8,

  INSTRUMENT_CACHE_MS: 30 * 60 * 1000,
  ALERT_CACHE_LIMIT: 3000
};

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

    const data = JSON.parse(fs.readFileSync(file, "utf8"));

    return data ?? fallback;
  } catch (e) {
    console.error("JSON LOAD ERROR:", file, e.message);
    return fallback;
  }
}

function saveJson(file, data) {
  try {
    fs.writeFileSync(file, JSON.stringify(data, null, 2));
  } catch (e) {
    console.error("JSON SAVE ERROR:", file, e.message);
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
const VAPID_EMAIL = process.env.VAPID_EMAIL || "mailto:admin@example.com";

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

  return values.reduce((a, b) => a + b, 0) / values.length;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function intervalMs(interval) {
  return Number(interval) * 60 * 1000;
}

// ======================================================
// BYBIT REQUEST
// ======================================================

async function requestJson(endpoint, params = {}, retries = 2) {
  const query = new URLSearchParams(params).toString();

  const url = `${BYBIT}${endpoint}?${query}`;

  let lastRequestError;

  for (let attempt = 0; attempt <= retries; attempt++) {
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

      clearTimeout(timeout);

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
      clearTimeout(timeout);

      lastRequestError = e;

      if (attempt < retries) {
        await sleep(500 * (attempt + 1));
      }
    }
  }

  throw lastRequestError || new Error("REQUEST FAILED");
}

// ======================================================
// VALID FUTURES SYMBOLS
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
      if (
        item.status === "Trading" &&
        item.contractType === "LinearPerpetual" &&
        item.quoteCoin === "USDT" &&
        item.settleCoin === "USDT" &&
        item.symbol.endsWith("USDT") &&
        item.priceFilter?.tickSize
      ) {
        valid.set(item.symbol, item);
      }
    }

    cursor = result.nextPageCursor;

    if (!cursor) break;
  }

  instrumentCache = valid;
  instrumentCacheTime = now;

  return valid;
}

// ======================================================
// TOP 50 BY TURNOVER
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
    .sort((a, b) => {
      return number(b.turnover24h) -
             number(a.turnover24h);
    })
    .slice(0, CONFIG.MAX_SYMBOLS);

  return ranked.map(item => ({
    ...item,
    instrument: validSymbols.get(item.symbol)
  }));
}

// ======================================================
// CLOSED KLINES ONLY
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
    .filter(c => {
      return (
        c.time > 0 &&
        c.time + duration <= now &&
        c.open > 0 &&
        c.close > 0 &&
        c.high >= c.low
      );
    })
    .sort((a, b) => a.time - b.time);
}

// ======================================================
// EMA
// ======================================================

function EMA(values, period) {
  if (values.length < period) return [];

  const multiplier = 2 / (period + 1);

  let current = average(values.slice(0, period));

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

    if (diff > 0) gains += diff;
    else losses += Math.abs(diff);
  }

  let avgGain = gains / period;
  let avgLoss = losses / period;

  for (let i = period + 1; i < values.length; i++) {
    const diff = values[i] - values[i - 1];

    const gain = Math.max(diff, 0);
    const loss = Math.max(-diff, 0);

    avgGain =
      (avgGain * (period - 1) + gain) / period;

    avgLoss =
      (avgLoss * (period - 1) + loss) / period;
  }

  if (avgLoss === 0) return 100;

  const rs = avgGain / avgLoss;

  return 100 - 100 / (1 + rs);
}

// ======================================================
// ATR
// ======================================================

function ATR(candles, period = 14) {
  if (candles.length < period + 1) return 0;

  const ranges = [];

  for (let i = 1; i < candles.length; i++) {
    const current = candles[i];
    const previous = candles[i - 1];

    const tr = Math.max(
      current.high - current.low,
      Math.abs(current.high - previous.close),
      Math.abs(current.low - previous.close)
    );

    ranges.push(tr);
  }

  return average(ranges.slice(-period));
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

  const body = Math.abs(candle.close - candle.open);
  const bodyRatio = body / range;

  const closePosition =
    (candle.close - candle.low) / range;

  if (side === "BUY") {
    return (
      candle.close > candle.open &&
      bodyRatio >= 0.45 &&
      closePosition >= 0.70
    );
  }

  return (
    candle.close < candle.open &&
    bodyRatio >= 0.45 &&
    closePosition <= 0.30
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
    return { side: "WAIT", score: 0 };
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
// 15M STRUCTURE
// ======================================================

function analyzeStructure(candles, side) {
  if (candles.length < 25 || side === "WAIT") {
    return {
      confirmed: false,
      score: 0
    };
  }

  const current = candles[candles.length - 1];

  const previous = candles.slice(-21, -1);

  const resistance = Math.max(
    ...previous.map(c => c.high)
  );

  const support = Math.min(
    ...previous.map(c => c.low)
  );

  const closes = candles.map(c => c.close);
  const ema20 = EMA(closes, 20);

  const currentEma = ema20[ema20.length - 1];

  let confirmed = false;

  if (side === "BUY") {
    confirmed =
      current.close > currentEma &&
      current.close > current.open &&
      current.close > average(
        previous.slice(-5).map(c => c.close)
      );
  }

  if (side === "SELL") {
    confirmed =
      current.close < currentEma &&
      current.close < current.open &&
      current.close < average(
        previous.slice(-5).map(c => c.close)
      );
  }

  return {
    confirmed,
    score: confirmed ? 20 : 0,
    support,
    resistance,
    ema20: currentEma
  };
}

// ======================================================
// 5M ENTRY
// ======================================================

function analyzeEntry(candles, side) {
  if (candles.length < 10 || side === "WAIT") {
    return {
      confirmed: false,
      score: 0
    };
  }

  const current = candles[candles.length - 1];

  const previous = candles.slice(-4, -1);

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
    if (rsi >= 50 && rsi <= 68) return 10;
  }

  if (side === "SELL") {
    if (rsi >= 32 && rsi <= 50) return 10;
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

  if (!step || !Number.isFinite(price)) return price;

  const rounded =
    Math.round(price / step) * step;

  return Number(
    rounded.toFixed(priceDecimals(tick))
  );
}

// ======================================================
// SCORE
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

  if (
    atrValue > 0 &&
    price > 0 &&
    atrValue / price >= 0.001 &&
    atrValue / price <= 0.08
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

        if (
          !(stopLoss < entry &&
            entry < tp1 &&
            tp1 < tp2 &&
            tp2 < tp3)
        ) {
          return null;
        }
      }

      if (trend.side === "SELL") {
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

        if (
          !(stopLoss > entry &&
            entry > tp1 &&
            tp1 > tp2 &&
            tp2 > tp3 &&
            tp3 > 0)
        ) {
          return null;
        }
      }
    }

    let reason = "در انتظار تأیید کامل شرایط ورود";

    if (trend.side === "WAIT") {
      reason = "روند یک‌ساعته مشخص نیست";
    } else if (!structure.confirmed) {
      reason = "در انتظار تأیید ساختار ۱۵ دقیقه";
    } else if (!entrySignal.confirmed) {
      reason = "در انتظار شکست معتبر ۵ دقیقه";
    } else if (volume < CONFIG.MIN_VOLUME_RATIO) {
      reason = "حجم معاملات کافی نیست";
    } else if (score < CONFIG.MIN_READY_SCORE) {
      reason = "امتیاز همگرایی کمتر از حد مجاز است";
    } else if (ready) {
      reason = "تمام فیلترهای ورود تأیید شدند";
    }

    return {
      symbol,
      side: ready ? trend.side : "WAIT",

      signal: ready ? trend.side : "WAIT",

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

      rsi: Number(rsi.toFixed(2)),

      atr: Number(atrValue.toPrecision(6)),

      volumeRatio: Number(volume.toFixed(2)),

      trend: trend.side,

      structureConfirmed: structure.confirmed,

      entryConfirmed: entrySignal.confirmed,

      support: structure.support || 0,

      resistance: structure.resistance || 0,

      reason,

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

      results[current] = await worker(items[current]);
    }
  }

  const workers = Array.from(
    { length: Math.min(limit, items.length) },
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

  if (sentAlerts.includes(key)) {
    return;
  }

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

      if (status === 404 || status === 410) {
        console.log("REMOVED EXPIRED PUSH SUBSCRIPTION");
      } else {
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

  if (successCount > 0) {
    sentAlerts.push(key);

    if (sentAlerts.length > CONFIG.ALERT_CACHE_LIMIT) {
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
      `${topSymbols.length} symbols | ` +
      `${readySignals.length} ready | ` +
      `${scanDurationMs}ms`
    );

    return {
      success: true,
      count: signals.length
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
      s => s.score >= CONFIG.SPECIAL_SCORE
    ).length,

    symbols: CONFIG.MAX_SYMBOLS,

    scanCount,

    scanDurationMs,

    pushConfigured,

    subscriptions: subscriptions.length,

    interval: CONFIG.SCAN_INTERVAL,

    maxSymbols: CONFIG.MAX_SYMBOLS,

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

    const exists = subscriptions.some(
      item => item.endpoint === sub.endpoint
    );

    if (!exists) {
      subscriptions.push(sub);

      saveJson(SUB_FILE, subscriptions);
    }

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

    } catch (e) {
      console.error("TEST PUSH ERROR:", e.message);
    }
  }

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
  console.log("SIGNAL ONLY - NO AUTO TRADING");
  console.log("--------------------------------");

  runScan();

  setInterval(
    runScan,
    CONFIG.SCAN_INTERVAL
  );
});
