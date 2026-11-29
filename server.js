// ======================================================
// FAROGH TRADER PRO V8.7
// BYBIT USDT CRYPTO PERPETUAL FUTURES
// TOP 50 BY 24H TURNOVER
//
// 1H TREND | 15M STRUCTURE | 5M ENTRY
// CLOSED CANDLE CONFIRMATION
// STRICT READY SIGNALS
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

app.use(cors());
app.use(express.json({ limit: "1mb" }));

const PORT = process.env.PORT || 3000;

const VERSION = "8.7";
const APP_NAME = "FAROGH Trader PRO";

const CONFIG = {
  MAX_SYMBOLS: 50,
  SCAN_INTERVAL: 60000,

  MIN_READY_SCORE: 85,
  SPECIAL_SCORE: 92,

  KLINE_LIMIT: 100,

  MIN_VOLUME_RATIO: 1.20,

  ATR_STOP_MULTIPLIER: 1.5,

  TP1_R: 1,
  TP2_R: 2,
  TP3_R: 3,

  REQUEST_TIMEOUT: 12000,

  CONCURRENCY: 8
};

const BASE_URL = "https://api.bybit.com";

const DATA_DIR = __dirname;

const SUBS_FILE = path.join(DATA_DIR, "subscriptions.json");
const SENT_FILE = path.join(DATA_DIR, "sent-alerts.json");

let subscriptions = [];
let sentAlerts = [];

let signals = [];

let scanning = false;
let lastScan = null;
let lastError = null;

let scanCount = 0;
let lastSymbolCount = 0;
let lastScanDurationMs = 0;

let validInstruments = new Map();

let pushConfigured = false;


// ======================================================
// EXCLUDED STOCK / ETF TOKENS
// ======================================================

const EXCLUDED_BASE_COINS = new Set([
  "NVDA",
  "TSLA",
  "AAPL",
  "MSFT",
  "AMZN",
  "GOOGL",
  "META",
  "COIN",
  "MSTR",
  "AMD",
  "INTC",
  "NFLX",
  "PLTR",
  "AVGO",
  "SMCI",
  "ORCL",
  "BABA",
  "PDD",
  "NIO",
  "COST",
  "WMT",
  "JPM",
  "BAC",
  "GS",
  "DIS",
  "PYPL",
  "UBER",
  "SHOP",
  "CRM",
  "QCOM",
  "MU",
  "ARM",
  "SOXL",
  "SOXS",
  "TQQQ",
  "SQQQ",
  "SPY",
  "QQQ",
  "IWM",
  "DIA",
  "GLD",
  "SLV",
  "USO",
  "UNG"
]);


// ======================================================
// FILE STORAGE
// ======================================================

function loadJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;

    const data = fs.readFileSync(file, "utf8");

    return JSON.parse(data);

  } catch (e) {
    console.error("JSON LOAD ERROR:", file, e.message);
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

subscriptions = loadJson(SUBS_FILE, []);
sentAlerts = loadJson(SENT_FILE, []);

if (!Array.isArray(subscriptions)) subscriptions = [];
if (!Array.isArray(sentAlerts)) sentAlerts = [];


// ======================================================
// PUSH CONFIGURATION
// ======================================================

const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY;
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY;

if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  try {
    webpush.setVapidDetails(
      process.env.VAPID_EMAIL || "mailto:admin@example.com",
      VAPID_PUBLIC_KEY,
      VAPID_PRIVATE_KEY
    );

    pushConfigured = true;

  } catch (e) {
    console.error("VAPID ERROR:", e.message);
  }
}


// ======================================================
// HTTP REQUEST
// ======================================================

async function requestJson(url) {
  const controller = new AbortController();

  const timer = setTimeout(
    () => controller.abort(),
    CONFIG.REQUEST_TIMEOUT
  );

  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        "Accept": "application/json",
        "User-Agent": "FAROGH-Trader/8.7"
      }
    });

    if (!response.ok) {
      throw new Error("HTTP " + response.status);
    }

    const json = await response.json();

    if (json.retCode !== 0) {
      throw new Error(
        json.retMsg || "Bybit API error"
      );
    }

    return json.result;

  } finally {
    clearTimeout(timer);
  }
}


// ======================================================
// BYBIT INSTRUMENTS
// ======================================================

async function getValidSymbols() {
  const result = [];

  let cursor = "";

  for (let page = 0; page < 3; page++) {

    let url =
      BASE_URL +
      "/v5/market/instruments-info?category=linear&limit=1000";

    if (cursor) {
      url += "&cursor=" + encodeURIComponent(cursor);
    }

    const data = await requestJson(url);

    const list = data.list || [];

    for (const item of list) {

      if (item.status !== "Trading") continue;

      if (item.contractType !== "LinearPerpetual") continue;

      if (item.quoteCoin !== "USDT") continue;

      if (item.settleCoin !== "USDT") continue;

      if (!item.symbol.endsWith("USDT")) continue;

      if (item.symbol.includes("-")) continue;

      const base = item.baseCoin;

      if (!base) continue;

      if (EXCLUDED_BASE_COINS.has(base)) continue;

      if (!/^[A-Z0-9]+$/.test(base)) continue;

      result.push(item);
    }

    cursor = data.nextPageCursor;

    if (!cursor) break;
  }

  validInstruments = new Map();

  for (const item of result) {
    validInstruments.set(item.symbol, item);
  }

  return result;
}


// ======================================================
// TOP 50 BY VOLUME
// ======================================================

async function getTopSymbols() {

  const instruments = await getValidSymbols();

  const tickerData = await requestJson(
    BASE_URL + "/v5/market/tickers?category=linear"
  );

  const tickerList = tickerData.list || [];

  const validSet = new Set(
    instruments.map(x => x.symbol)
  );

  const sorted = tickerList
    .filter(x => validSet.has(x.symbol))
    .filter(x => Number(x.turnover24h) > 0)
    .sort(
      (a, b) =>
        Number(b.turnover24h) -
        Number(a.turnover24h)
    );

  return sorted
    .slice(0, CONFIG.MAX_SYMBOLS)
    .map(x => x.symbol);
}


// ======================================================
// KLINE DATA
// ======================================================

async function getKlines(symbol, interval) {

  const url =
    BASE_URL +
    "/v5/market/kline" +
    "?category=linear" +
    "&symbol=" + encodeURIComponent(symbol) +
    "&interval=" + interval +
    "&limit=" + CONFIG.KLINE_LIMIT;

  const data = await requestJson(url);

  const now = Date.now();

  const intervalMs = Number(interval) * 60 * 1000;

  return (data.list || [])
    .map(c => ({
      time: Number(c[0]),
      open: Number(c[1]),
      high: Number(c[2]),
      low: Number(c[3]),
      close: Number(c[4]),
      volume: Number(c[5]),
      turnover: Number(c[6])
    }))
    .filter(c =>
      Number.isFinite(c.close) &&
      Number.isFinite(c.high) &&
      Number.isFinite(c.low) &&
      c.time + intervalMs <= now
    )
    .sort((a, b) => a.time - b.time);
}


// ======================================================
// EMA
// ======================================================

function ema(values, period) {

  if (!values || values.length < period) {
    return [];
  }

  const multiplier = 2 / (period + 1);

  let result = [];

  let previous = values
    .slice(0, period)
    .reduce((a, b) => a + b, 0) / period;

  result[period - 1] = previous;

  for (let i = period; i < values.length; i++) {

    previous =
      values[i] * multiplier +
      previous * (1 - multiplier);

    result[i] = previous;
  }

  return result;
}


// ======================================================
// RSI - WILDER
// ======================================================

function calculateRSI(candles, period = 14) {

  if (candles.length < period + 2) return null;

  let gain = 0;
  let loss = 0;

  for (let i = 1; i <= period; i++) {

    const change =
      candles[i].close - candles[i - 1].close;

    if (change > 0) gain += change;
    else loss += Math.abs(change);
  }

  let avgGain = gain / period;
  let avgLoss = loss / period;

  for (let i = period + 1; i < candles.length; i++) {

    const change =
      candles[i].close - candles[i - 1].close;

    const currentGain = Math.max(change, 0);
    const currentLoss = Math.max(-change, 0);

    avgGain =
      (avgGain * (period - 1) + currentGain) /
      period;

    avgLoss =
      (avgLoss * (period - 1) + currentLoss) /
      period;
  }

  if (avgLoss === 0) return 100;

  const rs = avgGain / avgLoss;

  return 100 - 100 / (1 + rs);
}


// ======================================================
// ATR
// ======================================================

function calculateATR(candles, period = 14) {

  if (candles.length < period + 1) return null;

  const trs = [];

  for (let i = 1; i < candles.length; i++) {

    const current = candles[i];
    const previous = candles[i - 1];

    const tr = Math.max(
      current.high - current.low,
      Math.abs(current.high - previous.close),
      Math.abs(current.low - previous.close)
    );

    trs.push(tr);
  }

  const selected = trs.slice(-period);

  return selected.reduce(
    (a, b) => a + b,
    0
  ) / selected.length;
}


// ======================================================
// VOLUME RATIO
// ======================================================

function calculateVolumeRatio(candles) {

  if (candles.length < 22) return null;

  const current =
    candles[candles.length - 1].volume;

  const previous =
    candles
      .slice(-21, -1)
      .map(c => c.volume);

  const average =
    previous.reduce((a, b) => a + b, 0) /
    previous.length;

  if (average <= 0) return null;

  return current / average;
}


// ======================================================
// TREND ANALYSIS - 1H
// ======================================================

function analyzeTrend(candles) {

  if (candles.length < 55) {
    return {
      side: "WAIT",
      strength: 0
    };
  }

  const closes = candles.map(c => c.close);

  const fast = ema(closes, 20);
  const slow = ema(closes, 50);

  const last = closes.length - 1;
  const previous = last - 1;

  const ema20 = fast[last];
  const ema50 = slow[last];

  const previousEma20 = fast[previous];

  const price = closes[last];

  if (
    !Number.isFinite(ema20) ||
    !Number.isFinite(ema50)
  ) {
    return {
      side: "WAIT",
      strength: 0
    };
  }

  const slope =
    ema20 > previousEma20;

  if (
    price > ema20 &&
    ema20 > ema50 &&
    slope
  ) {
    return {
      side: "BUY",
      strength: 25,
      ema20,
      ema50
    };
  }

  if (
    price < ema20 &&
    ema20 < ema50 &&
    !slope
  ) {
    return {
      side: "SELL",
      strength: 25,
      ema20,
      ema50
    };
  }

  return {
    side: "WAIT",
    strength: 0,
    ema20,
    ema50
  };
}


// ======================================================
// STRUCTURE ANALYSIS - 15M
// ======================================================

function analyzeStructure(candles, side) {

  if (candles.length < 25 || side === "WAIT") {
    return {
      confirmed: false
    };
  }

  const current = candles[candles.length - 1];

  const previous =
    candles.slice(-21, -1);

  const highs = previous.map(c => c.high);
  const lows = previous.map(c => c.low);

  const resistance = Math.max(...highs);
  const support = Math.min(...lows);

  const closes = candles.map(c => c.close);

  const ema20 = ema(closes, 20);

  const currentEma = ema20[ema20.length - 1];

  let confirmed = false;

  if (side === "BUY") {

    confirmed =
      current.close > currentEma &&
      current.close > candles[candles.length - 2].close &&
      current.close > current.open;

  }

  if (side === "SELL") {

    confirmed =
      current.close < currentEma &&
      current.close < candles[candles.length - 2].close &&
      current.close < current.open;

  }

  return {
    confirmed,
    support,
    resistance,
    strength: confirmed ? 20 : 0
  };
}


// ======================================================
// ENTRY ANALYSIS - 5M
// ======================================================

function analyzeEntry(candles, side) {

  if (candles.length < 25 || side === "WAIT") {
    return {
      confirmed: false
    };
  }

  const current = candles[candles.length - 1];

  const previous =
    candles.slice(-4, -1);

  const previousHigh = Math.max(
    ...previous.map(c => c.high)
  );

  const previousLow = Math.min(
    ...previous.map(c => c.low)
  );

  let confirmed = false;

  if (side === "BUY") {

    confirmed =
      current.close > previousHigh &&
      current.close > current.open;
  }

  if (side === "SELL") {

    confirmed =
      current.close < previousLow &&
      current.close < current.open;
  }

  return {
    confirmed,
    strength: confirmed ? 20 : 0,
    candleTime: current.time,
    price: current.close
  };
}


// ======================================================
// SCORE SYSTEM
// ======================================================

function calculateScore(data) {

  let score = 0;

  if (data.trend.side !== "WAIT") {
    score += 25;
  }

  if (data.structure.confirmed) {
    score += 20;
  }

  if (data.entry.confirmed) {
    score += 20;
  }

  if (
    data.volumeRatio !== null &&
    data.volumeRatio >= CONFIG.MIN_VOLUME_RATIO
  ) {
    score += 15;
  }

  if (
    data.rsi !== null &&
    (
      data.side === "BUY"
        ? data.rsi >= 50 && data.rsi <= 70
        : data.rsi >= 30 && data.rsi <= 50
    )
  ) {
    score += 10;
  }

  if (
    data.atr !== null &&
    data.atr > 0
  ) {
    score += 10;
  }

  return Math.min(score, 100);
}


// ======================================================
// PRICE ROUNDING
// ======================================================

function roundPrice(symbol, value) {

  const instrument =
    validInstruments.get(symbol);

  const tickSize = Number(
    instrument?.priceFilter?.tickSize || 0
  );

  if (!tickSize || !Number.isFinite(value)) {
    return Number(value.toPrecision(8));
  }

  const rounded =
    Math.round(value / tickSize) * tickSize;

  const decimals =
    (tickSize.toString().split(".")[1] || "").length;

  return Number(rounded.toFixed(decimals));
}


// ======================================================
// BUILD SIGNAL
// ======================================================

async function analyzeSymbol(symbol) {

  try {

    const [oneHour, fifteenMin, fiveMin] =
      await Promise.all([
        getKlines(symbol, "60"),
        getKlines(symbol, "15"),
        getKlines(symbol, "5")
      ]);

    if (
      oneHour.length < 55 ||
      fifteenMin.length < 25 ||
      fiveMin.length < 25
    ) {
      return null;
    }

    const trend = analyzeTrend(oneHour);

    const side = trend.side;

    const structure =
      analyzeStructure(fifteenMin, side);

    const entry =
      analyzeEntry(fiveMin, side);

    const rsi =
      calculateRSI(fiveMin);

    const atr =
      calculateATR(fiveMin);

    const volumeRatio =
      calculateVolumeRatio(fiveMin);

    const price =
      fiveMin[fiveMin.length - 1].close;

    const score = calculateScore({
      side,
      trend,
      structure,
      entry,
      rsi,
      atr,
      volumeRatio
    });

    const allConditions =
      side !== "WAIT" &&
      structure.confirmed &&
      entry.confirmed &&
      volumeRatio !== null &&
      volumeRatio >= CONFIG.MIN_VOLUME_RATIO &&
      rsi !== null &&
      atr !== null &&
      atr > 0 &&
      score >= CONFIG.MIN_READY_SCORE;

    const ready = Boolean(allConditions);

    let reason = "";

    if (side === "WAIT") {
      reason = "روند یک ساعته تأیید نشده";

    } else if (!structure.confirmed) {
      reason = "در انتظار تأیید ساختار ۱۵ دقیقه";

    } else if (!entry.confirmed) {
      reason = "در انتظار شکست کندل ۵ دقیقه";

    } else if (
      volumeRatio === null ||
      volumeRatio < CONFIG.MIN_VOLUME_RATIO
    ) {
      reason = "حجم معاملات کافی نیست";

    } else if (rsi === null) {
      reason = "اطلاعات RSI کافی نیست";

    } else if (
      side === "BUY" &&
      (rsi < 50 || rsi > 70)
    ) {
      reason = "RSI برای ورود خرید مناسب نیست";

    } else if (
      side === "SELL" &&
      (rsi < 30 || rsi > 50)
    ) {
      reason = "RSI برای ورود فروش مناسب نیست";

    } else if (score < CONFIG.MIN_READY_SCORE) {
      reason = "امتیاز تأیید نهایی کافی نیست";

    } else {
      reason = "شرایط ورود کامل نشده";
    }

    let stopLoss = null;
    let takeProfit1 = null;
    let takeProfit2 = null;
    let takeProfit3 = null;

    let entryPrice = null;

    if (ready) {

      entryPrice = price;

      const risk =
        atr * CONFIG.ATR_STOP_MULTIPLIER;

      if (side === "BUY") {

        stopLoss =
          entryPrice - risk;

        takeProfit1 =
          entryPrice + risk * CONFIG.TP1_R;

        takeProfit2 =
          entryPrice + risk * CONFIG.TP2_R;

        takeProfit3 =
          entryPrice + risk * CONFIG.TP3_R;

      } else {

        stopLoss =
          entryPrice + risk;

        takeProfit1 =
          entryPrice - risk * CONFIG.TP1_R;

        takeProfit2 =
          entryPrice - risk * CONFIG.TP2_R;

        takeProfit3 =
          entryPrice - risk * CONFIG.TP3_R;
      }

      stopLoss = roundPrice(symbol, stopLoss);
      takeProfit1 = roundPrice(symbol, takeProfit1);
      takeProfit2 = roundPrice(symbol, takeProfit2);
      takeProfit3 = roundPrice(symbol, takeProfit3);
      entryPrice = roundPrice(symbol, entryPrice);

      reason = "تمام شروط ورود تأیید شده است";
    }

    return {
      symbol,
      side,

      score,

      price: roundPrice(symbol, price),

      entry: entryPrice,

      stopLoss,

      takeProfit1,
      takeProfit2,
      takeProfit3,

      support: structure.support
        ? roundPrice(symbol, structure.support)
        : null,

      resistance: structure.resistance
        ? roundPrice(symbol, structure.resistance)
        : null,

      rsi: rsi === null
        ? null
        : Number(rsi.toFixed(2)),

      volumeRatio: volumeRatio === null
        ? null
        : Number(volumeRatio.toFixed(2)),

      atr: atr === null
        ? null
        : Number(atr.toFixed(8)),

      status: ready ? "READY" : "WAIT",

      ready,

      special:
        ready &&
        score >= CONFIG.SPECIAL_SCORE,

      reason,

      triggerCandleTime: entry.candleTime || null,

      updatedAt: new Date().toISOString()
    };

  } catch (e) {

    console.error(
      "SYMBOL ERROR:",
      symbol,
      e.message
    );

    return null;
  }
}


// ======================================================
// CONCURRENT PROCESSING
// ======================================================

async function mapLimit(items, limit, callback) {

  const results = new Array(items.length);

  let index = 0;

  async function worker() {

    while (true) {

      const current = index++;

      if (current >= items.length) return;

      results[current] =
        await callback(items[current]);
    }
  }

  const workers = [];

  for (
    let i = 0;
    i < Math.min(limit, items.length);
    i++
  ) {
    workers.push(worker());
  }

  await Promise.all(workers);

  return results;
}


// ======================================================
// PUSH NOTIFICATIONS
// ======================================================

function alertKey(signal) {

  return [
    signal.symbol,
    signal.side,
    signal.triggerCandleTime
  ].join("_");
}


async function sendPush(signal) {

  if (!pushConfigured) return;

  if (!signal.ready) return;

  const key = alertKey(signal);

  if (sentAlerts.includes(key)) return;

  const payload = JSON.stringify({

    title:
      signal.special
        ? "🔥 FAROGH Trader SPECIAL"
        : "🚀 FAROGH Trader PRO",

    body:
      signal.symbol +
      " | " +
      signal.side +
      " | Score: " +
      signal.score +
      "\nEntry: " +
      signal.entry +
      "\nSL: " +
      signal.stopLoss +
      "\nTP1: " +
      signal.takeProfit1,

    data: {
      url: "https://kia20k.github.io/FAR-Trader/"
    }

  });

  const active = [];

  for (const sub of subscriptions) {

    try {

      await webpush.sendNotification(
        sub,
        payload
      );

      active.push(sub);

    } catch (e) {

      if (
        e.statusCode !== 404 &&
        e.statusCode !== 410
      ) {
        console.error(
          "PUSH ERROR:",
          e.message
        );

        active.push(sub);
      }
    }
  }

  subscriptions = active;

  sentAlerts.push(key);

  sentAlerts = sentAlerts.slice(-3000);

  saveJson(SUBS_FILE, subscriptions);

  saveJson(SENT_FILE, sentAlerts);
}


// ======================================================
// MAIN SCANNER
// ======================================================

async function runScan() {

  if (scanning) {
    return;
  }

  scanning = true;

  const started = Date.now();

  lastError = null;

  try {

    const symbols = await getTopSymbols();

    lastSymbolCount = symbols.length;

    const results = await mapLimit(
      symbols,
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

    for (const signal of signals) {

      if (signal.ready) {
        await sendPush(signal);
      }
    }

    lastScan = new Date().toISOString();

    scanCount++;

    lastScanDurationMs =
      Date.now() - started;

    console.log(
      "SCAN COMPLETE",
      JSON.stringify({
        version: VERSION,
        symbols: symbols.length,
        signals: signals.length,
        ready: signals.filter(s => s.ready).length,
        duration: lastScanDurationMs
      })
    );

  } catch (e) {

    lastError = e.message;

    console.error("SCAN ERROR:", e);

  } finally {

    scanning = false;
  }
}


// ======================================================
// STATUS API
// ======================================================

app.get("/api/status", (req, res) => {

  const readySignals =
    signals.filter(s => s.ready);

  res.json({

    online: true,

    name: APP_NAME,

    version: VERSION,

    scanning,

    lastScan,

    error: lastError,

    signalCount: signals.length,

    tradableSignals: readySignals.length,

    watchSignals:
      signals.filter(s => !s.ready).length,

    strongSignals:
      readySignals.filter(
        s => s.score >= CONFIG.MIN_READY_SCORE
      ).length,

    specialSignals:
      readySignals.filter(s => s.special).length,

    symbols: lastSymbolCount,

    scanCount,

    scanDurationMs: lastScanDurationMs,

    pushConfigured,

    subscriptions: subscriptions.length,

    interval: CONFIG.SCAN_INTERVAL,

    maxSymbols: CONFIG.MAX_SYMBOLS,

    minScore: CONFIG.MIN_READY_SCORE,

    specialScore: CONFIG.SPECIAL_SCORE

  });
});


// ======================================================
// SIGNALS API
// ======================================================

app.get("/api/signals", (req, res) => {

  res.json({

    success: true,

    name: APP_NAME,

    version: VERSION,

    updatedAt: lastScan,

    count: signals.length,

    signals

  });
});


// ======================================================
// READY SIGNALS API
// ======================================================

app.get("/api/ready", (req, res) => {

  const ready =
    signals.filter(s => s.ready);

  res.json({

    success: true,

    version: VERSION,

    count: ready.length,

    signals: ready

  });
});


// ======================================================
// VAPID PUBLIC KEY
// ======================================================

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

  try {

    const subscription = req.body;

    if (
      !subscription ||
      !subscription.endpoint ||
      !subscription.keys
    ) {
      return res.status(400).json({
        success: false,
        error: "Invalid subscription"
      });
    }

    const exists = subscriptions.some(
      x => x.endpoint === subscription.endpoint
    );

    if (!exists) {

      subscriptions.push(subscription);

      saveJson(SUBS_FILE, subscriptions);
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

      error: "VAPID not configured"

    });
  }

  if (subscriptions.length === 0) {

    return res.status(400).json({

      success: false,

      error: "No subscriptions"

    });
  }

  const payload = JSON.stringify({

    title: "FAROGH Trader PRO",

    body: "آزمایش اعلان با موفقیت ارسال شد",

    data: {
      url: "https://kia20k.github.io/FAR-Trader/"
    }

  });

  let sent = 0;

  for (const sub of subscriptions) {

    try {

      await webpush.sendNotification(
        sub,
        payload
      );

      sent++;

    } catch (e) {

      console.error("TEST PUSH ERROR:", e.message);
    }
  }

  res.json({

    success: sent > 0,

    sent,

    subscriptions: subscriptions.length

  });
});


// ======================================================
// MANUAL SCAN
// ======================================================

app.get("/api/scan", async (req, res) => {

  if (scanning) {

    return res.json({

      success: true,

      message: "Scan already running",

      scanning: true

    });
  }

  runScan();

  res.json({

    success: true,

    message: "Scan started",

    version: VERSION

  });
});


// ======================================================
// HEALTH CHECK
// ======================================================

app.get("/", (req, res) => {

  res.json({

    success: true,

    name: APP_NAME,

    version: VERSION,

    message: "FAROGH Trader PRO is online",

    status: "/api/status",

    signals: "/api/signals",

    ready: "/api/ready"

  });
});


// ======================================================
// START SERVER
// ======================================================

app.listen(PORT, () => {

  console.log(
    APP_NAME +
    " V" +
    VERSION +
    " running on port " +
    PORT
  );

  runScan();

  setInterval(
    runScan,
    CONFIG.SCAN_INTERVAL
  );
});
