// ======================================================
// FAROGH TRADER PRO — STABLE STRICT FILTER
// Bybit USDT Linear Perpetual — DEMO ONLY
// 1H Trend | 15M Structure | 5M Closed Candle Entry
// PRO + AI IDEA
// AUTO TRADING DISABLED
// ======================================================

"use strict";

const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const webpush = require("web-push");

const app = express();

app.disable("x-powered-by");

// ======================================================
// CORS CONFIGURATION — GITHUB PAGES
// ======================================================

const ALLOWED_ORIGINS = [
  "https://kia20k.github.io"
];

app.use((req, res, next) => {
  const origin = req.headers.origin;

  if (ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
  }

  res.setHeader("Vary", "Origin");

  res.setHeader(
    "Access-Control-Allow-Methods",
    "GET, POST, OPTIONS"
  );

  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization"
  );

  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }

  next();
});

app.use(express.json({ limit: "1mb" }));

// ======================================================
// CONFIGURATION
// ======================================================

const PORT = Number(process.env.PORT || 3000);

const BYBIT_BASE_URL = "https://api-demo.bybit.com";

const DEMO_TRADING = false;
const AUTO_TRADING = false;

const BYBIT_API_KEY = process.env.BYBIT_API_KEY || "";
const BYBIT_API_SECRET = process.env.BYBIT_API_SECRET || "";

const GROQ_API_KEY = process.env.GROQ_API_KEY || "";

const GROQ_MODEL =
  process.env.GROQ_MODEL || "openai/gpt-oss-120b";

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

const MAX_SCAN_SYMBOLS = 50;

const DEFAULT_EXCLUDED_SYMBOLS = [
  "SOXLUSDT",
  "XAUUSDT",
  "NVDAUSDT",
  "MSTRUSDT",
  "SKHYNIXUSDT",
  "TSLAUSDT",
  "AAPLUSDT",
  "MSFTUSDT",
  "AMZNUSDT",
  "GOOGLUSDT",
  "METAUSDT",
  "COINUSDT",
  "QQQUSDT",
  "SPYUSDT",
  "USOILUSDT",
  "UKOILUSDT",
  "XAGUSDT",
  "XPTUSDT",
  "XPDUSDT"
];

const EXTRA_EXCLUDED_SYMBOLS = String(
  process.env.EXCLUDED_SYMBOLS_EXTRA || ""
)
  .split(",")
  .map(s => s.trim().toUpperCase())
  .filter(Boolean);

const EXCLUDED_SYMBOLS = new Set([
  ...DEFAULT_EXCLUDED_SYMBOLS,
  ...EXTRA_EXCLUDED_SYMBOLS
]);

const AI_TIMEOUT_MS = 20000;
const BYBIT_TIMEOUT_MS = 15000;

const RECV_WINDOW = "5000";

const MIN_AI_CONFIDENCE = 75;

// Increased to reduce Bybit rate-limit errors.
const BYBIT_MIN_REQUEST_GAP_MS = 1200;
const BYBIT_MAX_RETRIES = 3;
const BYBIT_RATE_LIMIT_COOLDOWN_MS = 30000;

const INSTRUMENT_CACHE_MS = 60 * 60 * 1000;

const BOS_LOOKBACK_CANDLES = 4;
const BOS_MAX_SWING_AGE = 40;

const MIN_RISK_ATR = 0.8;
const MAX_RISK_ATR = 2.5;

const MIN_ROOM_TO_LEVEL_R = 1.5;

const MIN_CLOSED_CANDLES = 60;

const MAX_CANDLE_AGE_MULTIPLIER = 3;

// ======================================================
// GLOBAL STATE
// ======================================================

let isScanning = false;

let lastScanTime = null;
let lastScanError = null;

let scanStartedAt = null;
let scanDurationMs = 0;

let scanTotalSymbols = 0;
let scanCompletedSymbols = 0;

const instrumentCache = new Map();
const instrumentPromises = new Map();

let instrumentUniverseCache = null;
let instrumentUniverseCacheTime = 0;
let instrumentUniversePromise = null;

let signals = [];
let proSignals = [];
let aiIdeas = [];

let subscriptions = [];

let scanTimer = null;

let bybitQueue = Promise.resolve();

let nextBybitRequestAt = 0;
let bybitCooldownUntil = 0;

let demoAccountVerifiedAt = 0;

// ======================================================
// STATISTICS
// ======================================================

let stats = {
  scans: 0,

  proSignals: 0,
  aiIdeas: 0,

  tradesOpened: 0,
  tradesSkipped: 0,

  aiErrors: 0,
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
    marketFilterRejected: 0,

    aiCalls: 0,
    aiSuccess: 0,
    aiErrors: 0,

    proApproved: 0,
    proRejected: 0,

    aiIdeaTradable: 0,
    aiIdeaRejected: 0,

    analysisErrors: 0,

    bybitRequests: 0,
    bybitSuccess: 0,
    bybitErrors: 0,
    rateLimitRetries: 0,

    scanErrors: 0
  }
};

// ======================================================
// DATA STORAGE
// ======================================================

const DATA_DIR = path.join(__dirname, "data");

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

const PRO_LEDGER_FILE = path.join(
  DATA_DIR,
  "pro-ledger.json"
);

const AI_LEDGER_FILE = path.join(
  DATA_DIR,
  "ai-ledger.json"
);

const SUBSCRIPTIONS_FILE = path.join(
  DATA_DIR,
  "push-subscriptions.json"
);

function loadJSON(file, fallback = []) {
  try {
    if (!fs.existsSync(file)) return fallback;

    const raw = fs.readFileSync(file, "utf8");
    const parsed = JSON.parse(raw);

    return Array.isArray(parsed) ? parsed : fallback;

  } catch (error) {
    console.error(
      "JSON LOAD ERROR:",
      file,
      error.message
    );

    return fallback;
  }
}

function saveJSON(file, data) {
  const tempFile = `${file}.tmp`;

  try {
    fs.writeFileSync(
      tempFile,
      JSON.stringify(data, null, 2),
      "utf8"
    );

    fs.renameSync(tempFile, file);

    return true;

  } catch (error) {
    console.error(
      "JSON SAVE ERROR:",
      file,
      error.message
    );

    try {
      if (fs.existsSync(tempFile)) {
        fs.unlinkSync(tempFile);
      }
    } catch {}

    return false;
  }
}

let proLedger = loadJSON(PRO_LEDGER_FILE, []);
let aiLedger = loadJSON(AI_LEDGER_FILE, []);

subscriptions = loadJSON(SUBSCRIPTIONS_FILE, []);

function saveLedgers() {
  saveJSON(PRO_LEDGER_FILE, proLedger);
  saveJSON(AI_LEDGER_FILE, aiLedger);
}

function saveSubscriptions() {
  return saveJSON(SUBSCRIPTIONS_FILE, subscriptions);
}

function getEngineLedger(engine) {
  if (engine === "PRO") return proLedger;

  if (engine === "AI_IDEA") return aiLedger;

  throw new Error("INVALID_ENGINE");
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
// BASIC HELPERS
// ======================================================

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function now() {
  return Date.now();
}

function round(value, decimals = 8) {
  const n = Number(value);

  if (!Number.isFinite(n)) return 0;

  return Number(n.toFixed(decimals));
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

function isAutoTradingEnabled() {
  return (
    DEMO_TRADING === true &&
    AUTO_TRADING === true &&
    BYBIT_BASE_URL === "https://api-demo.bybit.com" &&
    Boolean(BYBIT_API_KEY) &&
    Boolean(BYBIT_API_SECRET)
  );
}

function isValidPrice(value) {
  return (
    Number.isFinite(Number(value)) &&
    Number(value) > 0
  );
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

    const responseText = await response.text();

    let data;

    try {
      data = JSON.parse(responseText);

    } catch {
      const error = new Error(
        `INVALID_JSON_RESPONSE_HTTP_${response.status}`
      );

      error.status = response.status;

      throw error;
    }

    if (!response.ok) {
      const error = new Error(
        `HTTP_${response.status}: ${String(
          data.retMsg || responseText
        ).slice(0, 300)}`
      );

      error.status = response.status;

      error.retryAfter = response.headers.get(
        "retry-after"
      );

      throw error;
    }

    return data;

  } catch (error) {
    if (error.name === "AbortError") {
      throw new Error("REQUEST_TIMEOUT");
    }

    throw error;

  } finally {
    clearTimeout(timer);
  }
}

// ======================================================
// BYBIT ERROR HELPERS
// ======================================================

function isRateLimitError(error) {
  const message = String(error?.message || "");

  return (
    message.includes("10006") ||
    message.includes("HTTP_429") ||
    message.includes("Too many visits") ||
    message.includes("Rate Limit")
  );
}

function isRetryableError(error) {
  const message = String(error?.message || "");

  return (
    isRateLimitError(error) ||
    message.includes("HTTP_500") ||
    message.includes("HTTP_502") ||
    message.includes("HTTP_503") ||
    message.includes("HTTP_504") ||
    message.includes("REQUEST_TIMEOUT") ||
    message.includes("fetch failed")
  );
}

function getRetryDelay(error, attempt) {
  if (
    error?.retryAfter &&
    Number.isFinite(Number(error.retryAfter))
  ) {
    return Math.max(
      1000,
      Number(error.retryAfter) * 1000
    );
  }

  if (isRateLimitError(error)) {
    return BYBIT_RATE_LIMIT_COOLDOWN_MS;
  }

  const base = 2000 * Math.pow(2, attempt);
  const jitter = Math.floor(Math.random() * 1000);

  return base + jitter;
}

// ======================================================
// GLOBAL BYBIT REQUEST QUEUE
// ======================================================

function scheduleBybitRequest(task) {
  const request = bybitQueue.then(async () => {
    const requiredTime = Math.max(
      nextBybitRequestAt,
      bybitCooldownUntil
    );

    const waitTime = Math.max(
      0,
      requiredTime - now()
    );

    if (waitTime > 0) {
      await sleep(waitTime);
    }

    nextBybitRequestAt =
      now() + BYBIT_MIN_REQUEST_GAP_MS;

    return task();
  });

  bybitQueue = request.catch(() => {});

  return request;
}

// ======================================================
// BYBIT PUBLIC API
// ======================================================

async function bybitPublicGET(endpoint, params = {}) {
  const query = new URLSearchParams(params).toString();

  const url =
    `${BYBIT_BASE_URL}${endpoint}` +
    (query ? `?${query}` : "");

  let lastError = null;

  for (
    let attempt = 0;
    attempt <= BYBIT_MAX_RETRIES;
    attempt++
  ) {
    try {
      stats.diagnostics.bybitRequests++;

      const result = await scheduleBybitRequest(
        () => fetchJSON(
          url,
          { method: "GET" },
          BYBIT_TIMEOUT_MS
        )
      );

      if (result.retCode !== 0) {
        const error = new Error(
          `BYBIT_PUBLIC_ERROR_${result.retCode}: ${result.retMsg}`
        );

        error.retCode = result.retCode;

        throw error;
      }

      stats.diagnostics.bybitSuccess++;

      return result.result;

    } catch (error) {
      lastError = error;

      if (isRateLimitError(error)) {
        bybitCooldownUntil = Math.max(
          bybitCooldownUntil,
          now() + BYBIT_RATE_LIMIT_COOLDOWN_MS
        );
      }

      if (
        attempt < BYBIT_MAX_RETRIES &&
        isRetryableError(error)
      ) {
        if (isRateLimitError(error)) {
          stats.diagnostics.rateLimitRetries++;
        }

        const delay = getRetryDelay(error, attempt);

        console.warn(
          "BYBIT PUBLIC RETRY:",
          endpoint,
          "attempt:",
          attempt + 1,
          "delay:",
          delay,
          "error:",
          error.message
        );

        await sleep(delay);

        continue;
      }

      break;
    }
  }

  stats.apiErrors++;
  stats.diagnostics.bybitErrors++;

  throw lastError || new Error("BYBIT_REQUEST_FAILED");
}

// ======================================================
// BYBIT SIGNATURE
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

// ======================================================
// BYBIT PRIVATE API HEADERS
// ======================================================

function getPrivateHeaders(timestamp, signature, contentType = false) {
  const headers = {
    "X-BAPI-API-KEY": BYBIT_API_KEY,
    "X-BAPI-SIGN": signature,
    "X-BAPI-SIGN-TYPE": "2",
    "X-BAPI-TIMESTAMP": timestamp,
    "X-BAPI-RECV-WINDOW": RECV_WINDOW
  };

  if (contentType) {
    headers["Content-Type"] = "application/json";
  }

  return headers;
}

// ======================================================
// BYBIT PRIVATE GET
// ======================================================

async function bybitPrivateGET(endpoint, params = {}) {
  if (!BYBIT_API_KEY || !BYBIT_API_SECRET) {
    throw new Error("BYBIT_API_CREDENTIALS_MISSING");
  }

  const query = new URLSearchParams(params).toString();

  const url =
    `${BYBIT_BASE_URL}${endpoint}` +
    (query ? `?${query}` : "");

  let lastError = null;

  for (
    let attempt = 0;
    attempt <= BYBIT_MAX_RETRIES;
    attempt++
  ) {
    try {
      const result = await scheduleBybitRequest(async () => {
        const timestamp = String(Date.now());

        const signature = createBybitSignature(
          timestamp,
          query
        );

        const response = await fetchJSON(
          url,
          {
            method: "GET",

            headers: getPrivateHeaders(
              timestamp,
              signature
            )
          },
          BYBIT_TIMEOUT_MS
        );

        if (response.retCode !== 0) {
          const error = new Error(
            `BYBIT_PRIVATE_ERROR_${response.retCode}: ${response.retMsg}`
          );

          error.retCode = response.retCode;

          throw error;
        }

        return response.result;
      });

      return result;

    } catch (error) {
      lastError = error;

      if (isRateLimitError(error)) {
        bybitCooldownUntil = Math.max(
          bybitCooldownUntil,
          now() + BYBIT_RATE_LIMIT_COOLDOWN_MS
        );
      }

      if (
        attempt < BYBIT_MAX_RETRIES &&
        isRetryableError(error)
      ) {
        if (isRateLimitError(error)) {
          stats.diagnostics.rateLimitRetries++;
        }

        await sleep(getRetryDelay(error, attempt));

        continue;
      }

      break;
    }
  }

  stats.apiErrors++;
  stats.diagnostics.bybitErrors++;

  throw lastError || new Error("BYBIT_PRIVATE_GET_FAILED");
}

// ======================================================
// BYBIT PRIVATE POST
// ======================================================

async function bybitPrivatePOST(endpoint, body = {}) {
  if (!BYBIT_API_KEY || !BYBIT_API_SECRET) {
    throw new Error("BYBIT_API_CREDENTIALS_MISSING");
  }

  const bodyString = JSON.stringify(body);

  let lastError = null;

  for (
    let attempt = 0;
    attempt <= BYBIT_MAX_RETRIES;
    attempt++
  ) {
    try {
      const result = await scheduleBybitRequest(async () => {
        const timestamp = String(Date.now());

        const signature = createBybitSignature(
          timestamp,
          bodyString
        );

        const response = await fetchJSON(
          `${BYBIT_BASE_URL}${endpoint}`,
          {
            method: "POST",

            headers: getPrivateHeaders(
              timestamp,
              signature,
              true
            ),

            body: bodyString
          },
          BYBIT_TIMEOUT_MS
        );

        if (response.retCode !== 0) {
          const error = new Error(
            `BYBIT_PRIVATE_ERROR_${response.retCode}: ${response.retMsg}`
          );

          error.retCode = response.retCode;

          throw error;
        }

        return response.result;
      });

      return result;

    } catch (error) {
      lastError = error;

      if (isRateLimitError(error)) {
        bybitCooldownUntil = Math.max(
          bybitCooldownUntil,
          now() + BYBIT_RATE_LIMIT_COOLDOWN_MS
        );
      }

      if (
        attempt < BYBIT_MAX_RETRIES &&
        isRetryableError(error)
      ) {
        if (isRateLimitError(error)) {
          stats.diagnostics.rateLimitRetries++;
        }

        await sleep(getRetryDelay(error, attempt));

        continue;
      }

      break;
    }
  }

  stats.apiErrors++;
  stats.diagnostics.bybitErrors++;

  throw lastError || new Error("BYBIT_PRIVATE_POST_FAILED");
}

// ======================================================
// DEMO SAFETY GUARD
// ======================================================

function assertDemoOnly() {
  if (
    BYBIT_BASE_URL !== "https://api-demo.bybit.com"
  ) {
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
// VALIDATE LINEAR PERPETUAL INSTRUMENT
// ======================================================

function isValidLinearPerpetual(item) {
  if (!item) return false;

  if (item.status !== "Trading") return false;

  if (item.contractType !== "LinearPerpetual") {
    return false;
  }

  if (item.quoteCoin !== "USDT") return false;

  if (item.settleCoin !== "USDT") return false;

  if (
    typeof item.symbol !== "string" ||
    !item.symbol.endsWith("USDT")
  ) {
    return false;
  }

  if (
    EXCLUDED_SYMBOLS.has(
      item.symbol.toUpperCase()
    )
  ) {
    return false;
  }

  return true;
}

// ======================================================
// LOAD ALL VALID INSTRUMENTS
// PAGINATION + CACHE
// ======================================================

async function getInstrumentUniverse() {
  if (
    instrumentUniverseCache &&
    now() - instrumentUniverseCacheTime < INSTRUMENT_CACHE_MS
  ) {
    return instrumentUniverseCache;
  }

  if (instrumentUniversePromise) {
    return instrumentUniversePromise;
  }

  instrumentUniversePromise = (async () => {
    const map = new Map();

    let cursor = "";
    let pageCount = 0;

    const seenCursors = new Set();

    do {
      const params = {
        category: CATEGORY,
        limit: "1000"
      };

      if (cursor) {
        params.cursor = cursor;
      }

      const result = await bybitPublicGET(
        "/v5/market/instruments-info",
        params
      );

      const list = result.list || [];

      for (const item of list) {
        if (!isValidLinearPerpetual(item)) continue;

        const lot = item.lotSizeFilter || {};
        const price = item.priceFilter || {};

        const info = {
          symbol: item.symbol,

          status: item.status,

          contractType: item.contractType,

          baseCoin: item.baseCoin,

          quoteCoin: item.quoteCoin,

          settleCoin: item.settleCoin,

          tickSize: safeNumber(price.tickSize),

          qtyStep: safeNumber(lot.qtyStep),

          minOrderQty: safeNumber(lot.minOrderQty),

          maxMktOrderQty: safeNumber(lot.maxMktOrderQty),

          maxOrderQty: safeNumber(lot.maxOrderQty),

          minNotionalValue: safeNumber(
            lot.minNotionalValue
          )
        };

        if (
          info.tickSize <= 0 ||
          info.qtyStep <= 0 ||
          info.minOrderQty <= 0
        ) {
          continue;
        }

        map.set(item.symbol, info);
      }

      pageCount++;

      const nextCursor = result.nextPageCursor || "";

      if (
        nextCursor &&
        seenCursors.has(nextCursor)
      ) {
        throw new Error("BYBIT_INSTRUMENT_CURSOR_LOOP");
      }

      if (nextCursor) {
        seenCursors.add(nextCursor);
      }

      cursor = nextCursor;

      if (pageCount >= 10 && cursor) {
        throw new Error("BYBIT_INSTRUMENT_PAGINATION_LIMIT");
      }

    } while (cursor);

    if (map.size === 0) {
      throw new Error("NO_VALID_LINEAR_PERPETUAL_INSTRUMENTS");
    }

    instrumentUniverseCache = map;

    instrumentUniverseCacheTime = now();

    instrumentCache.clear();

    for (const [symbol, info] of map.entries()) {
      instrumentCache.set(symbol, {
        time: now(),
        data: info
      });
    }

    console.log(
      "VALID LINEAR PERPETUAL INSTRUMENTS:",
      map.size
    );

    console.log(
      "EXCLUDED SYMBOLS:",
      EXCLUDED_SYMBOLS.size
    );

    return map;
  })();

  try {
    return await instrumentUniversePromise;

  } finally {
    instrumentUniversePromise = null;
  }
}

// ======================================================
// GET TOP 50 SYMBOLS BY TURNOVER
// FIXED SYMBOLS INCLUDED — TOTAL MAXIMUM 50
// ======================================================

async function getTopSymbols() {
  const universe = await getInstrumentUniverse();

  const result = await bybitPublicGET(
    "/v5/market/tickers",
    {
      category: CATEGORY
    }
  );

  const list = result.list || [];

  const valid = list
    .filter(item => {
      return (
        typeof item.symbol === "string" &&
        universe.has(item.symbol) &&
        !EXCLUDED_SYMBOLS.has(
          item.symbol.toUpperCase()
        ) &&
        safeNumber(item.turnover24h) > 0
      );
    })
    .sort((a, b) =>
      safeNumber(b.turnover24h) -
      safeNumber(a.turnover24h)
    )
    .map(item => item.symbol);

  const selected = [];

  // Add fixed symbols first.
  for (const symbol of FIXED_SYMBOLS) {
    if (
      universe.has(symbol) &&
      !EXCLUDED_SYMBOLS.has(symbol) &&
      !selected.includes(symbol)
    ) {
      selected.push(symbol);
    }
  }

  // Fill remaining places by 24h turnover.
  for (const symbol of valid) {
    if (selected.length >= MAX_SCAN_SYMBOLS) {
      break;
    }

    if (!selected.includes(symbol)) {
      selected.push(symbol);
    }
  }

  return selected.slice(0, MAX_SCAN_SYMBOLS);
}

// ======================================================
// GET INSTRUMENT INFORMATION
// ======================================================

async function getInstrumentInfo(symbol) {
  const cached = instrumentCache.get(symbol);

  if (
    cached &&
    now() - cached.time < INSTRUMENT_CACHE_MS
  ) {
    return cached.data;
  }

  if (instrumentPromises.has(symbol)) {
    return instrumentPromises.get(symbol);
  }

  const promise = (async () => {
    const universe = await getInstrumentUniverse();

    const info = universe.get(symbol);

    if (!info) {
      throw new Error(
        `INVALID_OR_UNSUPPORTED_INSTRUMENT_${symbol}`
      );
    }

    instrumentCache.set(symbol, {
      time: now(),
      data: info
    });

    return info;
  })();

  instrumentPromises.set(symbol, promise);

  try {
    return await promise;

  } finally {
    instrumentPromises.delete(symbol);
  }
}

// ======================================================
// VALIDATE CANDLE
// ======================================================

function isValidCandle(candle) {
  if (!candle) return false;

  if (
    !Number.isFinite(candle.time) ||
    candle.time <= 0
  ) {
    return false;
  }

  if (
    !isValidPrice(candle.open) ||
    !isValidPrice(candle.high) ||
    !isValidPrice(candle.low) ||
    !isValidPrice(candle.close)
  ) {
    return false;
  }

  if (candle.high < candle.low) return false;

  if (candle.high < candle.open) return false;

  if (candle.high < candle.close) return false;

  if (candle.low > candle.open) return false;

  if (candle.low > candle.close) return false;

  return true;
}

// ======================================================
// GET CLOSED KLINE DATA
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
    .filter(isValidCandle)
    .sort((a, b) => a.time - b.time);

  const intervalMinutes = Number(interval);

  if (
    !Number.isFinite(intervalMinutes) ||
    intervalMinutes <= 0
  ) {
    throw new Error(
      `INVALID_KLINE_INTERVAL_${interval}`
    );
  }

  const intervalMs = intervalMinutes * 60 * 1000;

  const currentBucket = Math.floor(
    now() / intervalMs
  );

  const closed = candles.filter(c =>
    Math.floor(c.time / intervalMs) < currentBucket
  );

  if (closed.length < MIN_CLOSED_CANDLES) {
    throw new Error(
      `NOT_ENOUGH_CLOSED_CANDLES_${symbol}_${interval}`
    );
  }

  const last = closed.at(-1);

  const candleAge = now() - (
    last.time + intervalMs
  );

  if (
    candleAge >
    intervalMs * MAX_CANDLE_AGE_MULTIPLIER
  ) {
    throw new Error(
      `STALE_CANDLE_DATA_${symbol}_${interval}`
    );
  }

  return closed;
}

// ======================================================
// EMA
// ======================================================

function ema(values, period) {
  if (
    !Array.isArray(values) ||
    values.length < period ||
    period <= 0
  ) {
    return [];
  }

  const multiplier = 2 / (period + 1);

  const result = [];

  let previous =
    values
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

// ======================================================
// RSI — WILDER
// ======================================================

function calculateRSI(values, period = 14) {
  if (
    !Array.isArray(values) ||
    values.length <= period
  ) {
    return 50;
  }

  let gains = 0;
  let losses = 0;

  for (let i = 1; i <= period; i++) {
    const difference =
      values[i] - values[i - 1];

    if (difference > 0) {
      gains += difference;

    } else if (difference < 0) {
      losses += Math.abs(difference);
    }
  }

  let averageGain = gains / period;
  let averageLoss = losses / period;

  for (
    let i = period + 1;
    i < values.length;
    i++
  ) {
    const difference =
      values[i] - values[i - 1];

    const gain = Math.max(0, difference);

    const loss = Math.max(0, -difference);

    averageGain =
      (
        averageGain * (period - 1) +
        gain
      ) / period;

    averageLoss =
      (
        averageLoss * (period - 1) +
        loss
      ) / period;
  }

  if (
    averageGain === 0 &&
    averageLoss === 0
  ) {
    return 50;
  }

  if (averageLoss === 0) return 100;

  if (averageGain === 0) return 0;

  const rs = averageGain / averageLoss;

  return 100 - 100 / (1 + rs);
}

// ======================================================
// ATR — WILDER
// ======================================================

function calculateATR(candles, period = 14) {
  if (
    !Array.isArray(candles) ||
    candles.length < period + 1
  ) {
    return 0;
  }

  const ranges = [];

  for (let i = 1; i < candles.length; i++) {
    const current = candles[i];

    const previous = candles[i - 1];

    const range = Math.max(
      current.high - current.low,

      Math.abs(
        current.high - previous.close
      ),

      Math.abs(
        current.low - previous.close
      )
    );

    ranges.push(range);
  }

  if (ranges.length < period) return 0;

  let atr =
    ranges
      .slice(0, period)
      .reduce((a, b) => a + b, 0) / period;

  for (
    let i = period;
    i < ranges.length;
    i++
  ) {
    atr =
      (
        atr * (period - 1) +
        ranges[i]
      ) / period;
  }

  return atr;
}

// ======================================================
// SWING HIGHS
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
      if (candles[i - j].high >= value) {
        valid = false;
        break;
      }
    }

    if (!valid) continue;

    for (let j = 1; j <= right; j++) {
      if (candles[i + j].high > value) {
        valid = false;
        break;
      }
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
// SWING LOWS
// ======================================================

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
      if (candles[i - j].low <= value) {
        valid = false;
        break;
      }
    }

    if (!valid) continue;

    for (let j = 1; j <= right; j++) {
      if (candles[i + j].low < value) {
        valid = false;
        break;
      }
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
// 1H TREND
// ======================================================

function analyzeTrend1H(candles) {
  const closes = candles.map(c => c.close);

  const ema20Values = ema(closes, 20);

  const ema50Values = ema(closes, 50);

  if (
    ema20Values.length < 2 ||
    ema50Values.length < 2
  ) {
    throw new Error("INSUFFICIENT_EMA_DATA");
  }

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
// FIND CONFIRMED SWING BEFORE BREAKOUT
// ======================================================

function findConfirmedSwingBefore(
  candles,
  breakoutIndex,
  type
) {
  const prefix = candles.slice(0, breakoutIndex);

  if (prefix.length < 10) return null;

  const swings =
    type === "HIGH"
      ? findSwingHighs(prefix, 2, 2)
      : findSwingLows(prefix, 2, 2);

  const candidates = swings.filter(swing =>
    breakoutIndex - swing.index <= BOS_MAX_SWING_AGE
  );

  return candidates.at(-1) || null;
}

// ======================================================
// 15M STRUCTURE / RECENT CONFIRMED BOS
// ======================================================

function analyzeStructure15M(candles) {
  const swingsHigh = findSwingHighs(candles);

  const swingsLow = findSwingLows(candles);

  const lastHigh =
    swingsHigh.at(-1)?.price || 0;

  const lastLow =
    swingsLow.at(-1)?.price || 0;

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

  let bullishBOS = false;
  let bearishBOS = false;

  let bosLevel = 0;
  let bosTime = null;
  let bosAgeCandles = null;
  let bosSwingTime = null;

  const startIndex = Math.max(
    1,
    candles.length - BOS_LOOKBACK_CANDLES
  );

  for (
    let i = startIndex;
    i < candles.length;
    i++
  ) {
    const breakoutCandle = candles[i];

    const previousCandle = candles[i - 1];

    const confirmedHigh = findConfirmedSwingBefore(
      candles,
      i,
      "HIGH"
    );

    const confirmedLow = findConfirmedSwingBefore(
      candles,
      i,
      "LOW"
    );

    const bullishBreak =
      confirmedHigh &&
      previousCandle.close <= confirmedHigh.price &&
      breakoutCandle.close > confirmedHigh.price;

    const bearishBreak =
      confirmedLow &&
      previousCandle.close >= confirmedLow.price &&
      breakoutCandle.close < confirmedLow.price;

    if (bullishBreak) {
      bullishBOS = true;
      bearishBOS = false;

      bosLevel = confirmedHigh.price;

      bosTime = breakoutCandle.time;

      bosSwingTime =
        candles[confirmedHigh.index].time;

      bosAgeCandles =
        candles.length - 1 - i;
    }

    if (bearishBreak) {
      bearishBOS = true;
      bullishBOS = false;

      bosLevel = confirmedLow.price;

      bosTime = breakoutCandle.time;

      bosSwingTime =
        candles[confirmedLow.index].time;

      bosAgeCandles =
        candles.length - 1 - i;
    }
  }

  let structure = "NEUTRAL";

  if (bullishBOS) {
    structure = "BULLISH_BOS";

  } else if (bearishBOS) {
    structure = "BEARISH_BOS";
  }

  return {
    price: candles.at(-1).close,

    structure,

    bullishBOS,

    bearishBOS,

    support,

    resistance,

    lastHigh,

    lastLow,

    previousHigh,

    previousLow,

    swingHighLevels: swingsHigh.map(s => s.price),

    swingLowLevels: swingsLow.map(s => s.price),

    bosLevel,

    bosTime,

    bosSwingTime,

    bosAgeCandles,

    candleTime: candles.at(-1).time
  };
}

// ======================================================
// 5M ENTRY
// ======================================================

function analyzeEntry5M(candles, trend) {
  if (candles.length < 20) {
    throw new Error("INSUFFICIENT_5M_CANDLES");
  }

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
// NEAREST MARKET OBSTACLE
// ======================================================

function calculateMarketRoom(
  side,
  entry,
  atr,
  structure,
  levels
) {
  if (
    !isValidSide(side) ||
    entry <= 0 ||
    atr <= 0 ||
    !levels?.valid
  ) {
    return {
      valid: false,
      reason: "INVALID_MARKET_ROOM_INPUT"
    };
  }

  const riskDistance = Math.abs(
    levels.entry - levels.sl
  );

  if (riskDistance <= 0) {
    return {
      valid: false,
      reason: "INVALID_RISK_DISTANCE"
    };
  }

  const highs = structure.swingHighLevels || [];

  const lows = structure.swingLowLevels || [];

  if (side === "BUY") {
    const overhead = highs
      .filter(price => price > entry)
      .sort((a, b) => a - b);

    const nearestResistance = overhead[0] || 0;

    if (nearestResistance > 0) {
      const room = nearestResistance - entry;

      const roomR = room / riskDistance;

      if (roomR < MIN_ROOM_TO_LEVEL_R) {
        return {
          valid: false,

          reason: "BUY_TOO_CLOSE_TO_RESISTANCE",

          nearestResistance,

          room,

          roomR
        };
      }

      return {
        valid: true,

        nearestResistance,

        nearestSupport: 0,

        room,

        roomR
      };
    }

    return {
      valid: true,

      nearestResistance: 0,

      nearestSupport: 0,

      room: 0,

      roomR: 0,

      noNearbyResistance: true
    };
  }

  const below = lows
    .filter(price => price < entry)
    .sort((a, b) => b - a);

  const nearestSupport = below[0] || 0;

  if (nearestSupport > 0) {
    const room = entry - nearestSupport;

    const roomR = room / riskDistance;

    if (roomR < MIN_ROOM_TO_LEVEL_R) {
      return {
        valid: false,

        reason: "SELL_TOO_CLOSE_TO_SUPPORT",

        nearestSupport,

        room,

        roomR
      };
    }

    return {
      valid: true,

      nearestSupport,

      nearestResistance: 0,

      room,

      roomR
    };
  }

  return {
    valid: true,

    nearestResistance: 0,

    nearestSupport: 0,

    room: 0,

    roomR: 0,

    noNearbySupport: true
  };
}

// ======================================================
// PRICE ROUNDING
// ======================================================

function getTickDecimals(tick) {
  const text = String(tick);

  if (!text.includes(".")) return 0;

  return Math.min(
    12,
    text.split(".")[1].length
  );
}

function roundPriceToTick(value, tick, mode = "nearest") {
  if (
    !Number.isFinite(value) ||
    !Number.isFinite(tick) ||
    tick <= 0
  ) {
    return 0;
  }

  const units = value / tick;

  let roundedUnits;

  if (mode === "floor") {
    roundedUnits = Math.floor(units + 1e-10);

  } else if (mode === "ceil") {
    roundedUnits = Math.ceil(units - 1e-10);

  } else {
    roundedUnits = Math.round(units);
  }

  return round(
    roundedUnits * tick,
    getTickDecimals(tick)
  );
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

  const tick = instrument?.tickSize || 0;

  if (tick <= 0) {
    return {
      valid: false,
      reason: "INVALID_TICK_SIZE"
    };
  }

  let sl;

  if (side === "BUY") {
    const structuralSL =
      structure.lastLow > 0
        ? structure.lastLow - atr * 0.15
        : entry - atr * 1.5;

    const structuralDistance =
      entry - structuralSL;

    if (
      structuralDistance >= atr * MIN_RISK_ATR &&
      structuralDistance <= atr * MAX_RISK_ATR
    ) {
      sl = structuralSL;

    } else {
      sl = entry - atr * 1.5;
    }

  } else {
    const structuralSL =
      structure.lastHigh > 0
        ? structure.lastHigh + atr * 0.15
        : entry + atr * 1.5;

    const structuralDistance =
      structuralSL - entry;

    if (
      structuralDistance >= atr * MIN_RISK_ATR &&
      structuralDistance <= atr * MAX_RISK_ATR
    ) {
      sl = structuralSL;

    } else {
      sl = entry + atr * 1.5;
    }
  }

  const direction = side === "BUY" ? 1 : -1;

  const entryRounded = roundPriceToTick(
    entry,
    tick,
    "nearest"
  );

  const slRounded = roundPriceToTick(
    sl,
    tick,
    side === "BUY" ? "floor" : "ceil"
  );

  if (
    !isValidPrice(entryRounded) ||
    !isValidPrice(slRounded)
  ) {
    return {
      valid: false,
      reason: "INVALID_ROUNDED_PRICES"
    };
  }

  const riskDistance = Math.abs(
    entryRounded - slRounded
  );

  if (
    !Number.isFinite(riskDistance) ||
    riskDistance <= 0 ||
    riskDistance < atr * MIN_RISK_ATR ||
    riskDistance > atr * MAX_RISK_ATR ||
    riskDistance / entryRounded > 0.05
  ) {
    return {
      valid: false,
      reason: "INVALID_STOP_DISTANCE"
    };
  }

  const tp1Raw =
    entryRounded + direction * riskDistance;

  const tp2Raw =
    entryRounded + direction * riskDistance * 2;

  const tp3Raw =
    entryRounded + direction * riskDistance * 3;

  const tpMode =
    side === "BUY" ? "ceil" : "floor";

  const tp1 = roundPriceToTick(
    tp1Raw,
    tick,
    tpMode
  );

  const tp2 = roundPriceToTick(
    tp2Raw,
    tick,
    tpMode
  );

  const tp3 = roundPriceToTick(
    tp3Raw,
    tick,
    tpMode
  );

  const levels = {
    entry: entryRounded,

    sl: slRounded,

    tp1,

    tp2,

    tp3,

    riskDistance: round(riskDistance),

    riskATR: round(
      riskDistance / atr,
      3
    ),

    rewardRisk: 2,

    valid: true
  };

  if (side === "BUY") {
    if (
      levels.sl >= levels.entry ||
      levels.tp1 <= levels.entry ||
      levels.tp2 <= levels.tp1 ||
      levels.tp3 <= levels.tp2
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
      levels.tp2 >= levels.tp1 ||
      levels.tp3 >= levels.tp2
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
// TECHNICAL ANALYSIS COMBINER
// ======================================================

async function analyzeSymbol(symbol) {
  const d = stats.diagnostics;

  d.symbolsScanned++;

  try {
    if (
      EXCLUDED_SYMBOLS.has(
        String(symbol).toUpperCase()
      )
    ) {
      throw new Error(
        `EXCLUDED_SYMBOL_${symbol}`
      );
    }

    const candles1H = await getKlines(
      symbol,
      "60",
      200
    );

    const candles15M = await getKlines(
      symbol,
      "15",
      200
    );

    const candles5M = await getKlines(
      symbol,
      "5",
      200
    );

    const instrument = await getInstrumentInfo(symbol);

    const trend = analyzeTrend1H(candles1H);

    if (trend.trend === "BULLISH") {
      d.bullishTrend++;

    } else if (trend.trend === "BEARISH") {
      d.bearishTrend++;

    } else {
      d.neutralTrend++;
    }

    const structure = analyzeStructure15M(candles15M);

    if (structure.bullishBOS) {
      d.bullishBOS++;

    } else if (structure.bearishBOS) {
      d.bearishBOS++;

    } else {
      d.noBOS++;
    }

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

    const trendMatches =
      (
        side === "BUY" &&
        trend.trend === "BULLISH"
      ) ||
      (
        side === "SELL" &&
        trend.trend === "BEARISH"
      );

    const structureMatches =
      (
        side === "BUY" &&
        structure.bullishBOS
      ) ||
      (
        side === "SELL" &&
        structure.bearishBOS
      );

    const technicalCondition =
      isValidSide(side) &&
      trendMatches &&
      structureMatches &&
      entry.atr > 0;

    const levels = calculateTradeLevels({
      side,

      entry: entry.entry,

      atr: entry.atr,

      structure,

      instrument
    });

    if (
      technicalCondition &&
      !levels.valid
    ) {
      d.invalidLevels++;
    }

    const marketRoom =
      technicalCondition && levels.valid
        ? calculateMarketRoom(
            side,
            entry.entry,
            entry.atr,
            structure,
            levels
          )
        : {
            valid: false,
            reason: "TECHNICAL_FILTER_NOT_READY"
          };

    if (
      technicalCondition &&
      levels.valid &&
      !marketRoom.valid
    ) {
      d.marketFilterRejected++;
    }

    const technicalReady =
      technicalCondition &&
      levels.valid === true &&
      marketRoom.valid === true;

    if (technicalReady) {
      d.technicalReady++;

    } else {
      d.technicalRejected++;
    }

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
      rejectionReason =
        levels.reason || "INVALID_LEVELS";

    } else if (!marketRoom.valid) {
      rejectionReason = marketRoom.reason;
    }

    return {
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

      marketRoom,

      instrument,

      candleTimes: {
        h1: trend.candleTime,

        m15: structure.candleTime,

        m5: entry.candleTime
      },

      updatedAt: new Date().toISOString()
    };

  } catch (error) {
    d.analysisErrors++;

    console.error(
      "ANALYSIS ERROR:",
      symbol,
      error.message
    );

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
// GROQ AI JSON PARSER
// ======================================================

function extractAIJSON(content) {
  if (typeof content !== "string" || !content.trim()) {
    throw new Error("EMPTY_AI_RESPONSE");
  }

  let text = content.trim();

  // Remove possible Markdown code fences.
  text = text
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  // First try parsing the complete response.
  try {
    return JSON.parse(text);
  } catch {}

  // If extra text exists, extract the JSON object.
  const firstBrace = text.indexOf("{");
  const lastBrace = text.lastIndexOf("}");

  if (
    firstBrace < 0 ||
    lastBrace <= firstBrace
  ) {
    throw new Error("INVALID_AI_JSON");
  }

  const jsonText = text.slice(
    firstBrace,
    lastBrace + 1
  );

  try {
    return JSON.parse(jsonText);

  } catch {
    throw new Error("INVALID_AI_JSON");
  }
}

// ======================================================
// GROQ AI REQUEST
// ======================================================

async function callAI(prompt) {
  if (!GROQ_API_KEY) {
    stats.aiErrors++;
    stats.diagnostics.aiErrors++;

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
          model: GROQ_MODEL,

          temperature: 0.1,

          max_completion_tokens: 500,

          messages: [
            {
              role: "system",

              content: `
You are a conservative cryptocurrency futures analysis assistant.

Analyze only the supplied market data.
Never invent missing data.
Never guarantee profits.
If the evidence is unclear, choose WAIT.

A trade must not be approved if:
- Technical conditions are incomplete.
- Stop loss is invalid.
- Risk distance is excessive.
- Price is too close to nearby support or resistance.
- Market room is insufficient.
- The supplied trade direction is inconsistent.

Return exactly one valid JSON object.
Do not use Markdown.
Do not add explanations outside JSON.

Required JSON format:
{
  "decision": "BUY",
  "confidence": 80,
  "reason": "Short explanation"
}

The decision must be exactly BUY, SELL, or WAIT.
Confidence must be an integer from 0 to 100.
If uncertain, return WAIT with low confidence.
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

    const parsed = extractAIJSON(content);

    const decision =
      String(
        parsed.decision || "WAIT"
      ).trim().toUpperCase();

    if (
      !["BUY", "SELL", "WAIT"].includes(decision)
    ) {
      throw new Error("INVALID_AI_DECISION");
    }

    const rawConfidence = Number(parsed.confidence);

    if (!Number.isFinite(rawConfidence)) {
      throw new Error("INVALID_AI_CONFIDENCE");
    }

    const confidence = clamp(
      Math.round(rawConfidence),
      0,
      100
    );

    return {
      ok: true,

      decision,

      confidence,

      reason: String(
        parsed.reason || ""
      ).slice(0, 500)
    };

  } catch (error) {
    stats.aiErrors++;
    stats.diagnostics.aiErrors++;

    console.error(
      "AI ERROR:",
      error.message
    );

    return {
      ok: false,

      error: error.message
    };
  }
}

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

    bosLevel: analysis.structureData?.bosLevel,

    bosAgeCandles:
      analysis.structureData?.bosAgeCandles,

    rsi5M: analysis.entryData?.rsi,

    atr5M: analysis.entryData?.atr,

    entry: analysis.levels?.entry,

    stopLoss: analysis.levels?.sl,

    takeProfit1: analysis.levels?.tp1,

    takeProfit2: analysis.levels?.tp2,

    takeProfit3: analysis.levels?.tp3,

    riskATR: analysis.levels?.riskATR,

    marketRoom: analysis.marketRoom,

    technicalReady: analysis.technicalReady
  });
}

// ======================================================
// TECHNICAL SCORE
// ======================================================

function calculateTechnicalScore(analysis) {
  if (
    !analysis ||
    !analysis.technicalReady
  ) {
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
    stats.diagnostics.proRejected++;

    return {
      status: "NOT_READY",

      decision: "WAIT",

      confidence: 0,

      reason:
        analysis.rejectionReason ||
        "TECHNICAL_FILTER_FAILED",

      approved: false
    };
  }

  stats.diagnostics.aiCalls++;

  const ai = await callAI(
    buildAIPrompt(analysis)
  );

  if (!ai.ok) {
    stats.diagnostics.proRejected++;

    return {
      status: "AI_UNAVAILABLE",

      decision: "WAIT",

      confidence: 0,

      reason: ai.error,

      approved: false
    };
  }

  stats.diagnostics.aiSuccess++;

  const approved =
    ai.decision === analysis.side &&
    ai.confidence >= MIN_AI_CONFIDENCE &&
    analysis.technicalReady === true &&
    analysis.levels?.valid === true &&
    analysis.marketRoom?.valid === true;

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
    stats.diagnostics.aiIdeaRejected++;

    return {
      status: "NOT_READY",

      decision: "WAIT",

      confidence: 0,

      tradable: false,

      reason:
        analysis.rejectionReason ||
        "TECHNICAL_FILTER_FAILED"
    };
  }

  stats.diagnostics.aiCalls++;

  const ai = await callAI(
    buildAIPrompt(analysis)
  );

  if (!ai.ok) {
    stats.diagnostics.aiIdeaRejected++;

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
    ai.confidence >= MIN_AI_CONFIDENCE &&
    analysis.technicalReady === true &&
    analysis.levels?.valid === true &&
    analysis.marketRoom?.valid === true;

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

    reason: tradable
      ? ai.reason
      : (
          !matchingSide
            ? "AI_SIDE_MISMATCH"
            : ai.confidence < MIN_AI_CONFIDENCE
              ? "AI_CONFIDENCE_TOO_LOW"
              : analysis.rejectionReason ||
                "TRADE_FILTER_FAILED"
        )
  };
}

// ======================================================
// DEMO ACCOUNT VALIDATION
// ======================================================

async function verifyDemoAccount() {
  assertDemoOnly();

  if (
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

  if (
    !result ||
    !Array.isArray(result.list) ||
    result.list.length === 0
  ) {
    throw new Error(
      "DEMO_ACCOUNT_VALIDATION_FAILED"
    );
  }

  demoAccountVerifiedAt = now();

  return true;
}

// ======================================================
// OPEN POSITIONS
// ======================================================

async function getOpenPositions() {
  const result = await bybitPrivateGET(
    "/v5/position/list",
    {
      category: CATEGORY,

      settleCoin: SETTLE_COIN
    }
  );

  return (result.list || []).filter(
    position =>
      safeNumber(position.size) > 0
  );
}

// ======================================================
// OPEN ORDERS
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
    [
      "New",
      "PartiallyFilled",
      "Untriggered"
    ].includes(o.orderStatus)
  );

  return positionExists || orderExists;
}

// ======================================================
// QUANTITY HELPERS
// ======================================================

function getDecimalPlaces(step) {
  const text = String(step);

  if (!text.includes(".")) return 0;

  return text.split(".")[1].length;
}

function floorToStep(value, step) {
  if (
    !Number.isFinite(value) ||
    !Number.isFinite(step) ||
    value <= 0 ||
    step <= 0
  ) {
    return 0;
  }

  const result =
    Math.floor(
      (value + step * 1e-9) / step
    ) * step;

  return Number(
    result.toFixed(
      getDecimalPlaces(step)
    )
  );
}

// ======================================================
// RISK-BASED POSITION SIZE
// ======================================================

function calculateOrderQuantity(engine, analysis) {
  const config = ENGINES[engine];

  if (
    !config ||
    !analysis?.levels?.valid
  ) {
    return {
      valid: false,

      reason: "INVALID_ENGINE_OR_LEVELS"
    };
  }

  const entry = safeNumber(
    analysis.levels.entry
  );

  const sl = safeNumber(
    analysis.levels.sl
  );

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

  const riskQuantity =
    riskBudget / distance;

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

  if (instrument.maxMktOrderQty > 0) {
    quantity = Math.min(
      quantity,
      instrument.maxMktOrderQty
    );
  }

  quantity = floorToStep(
    quantity,
    instrument.qtyStep
  );

  if (
    quantity < instrument.minOrderQty
  ) {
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

  if (
    actualRisk > riskBudget * 1.001
  ) {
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
    if (
      String(error.message).includes("110043")
    ) {
      return true;
    }

    throw error;
  }
}

// ======================================================
// PLACE DEMO ORDER
// INTENTIONALLY DISABLED
// ======================================================

async function placeDemoOrder(engine, analysis) {
  if (!isAutoTradingEnabled()) {
    return {
      ok: false,

      status: "AUTO_TRADING_DISABLED"
    };
  }

  assertDemoOnly();

  return {
    ok: false,

    status: "ORDER_EXECUTION_NOT_IMPLEMENTED_FOR_TEST"
  };
}

// ======================================================
// LEDGER RECONCILIATION
// ======================================================

async function reconcileLedgers() {
  if (
    !DEMO_TRADING ||
    !BYBIT_API_KEY ||
    !BYBIT_API_SECRET
  ) {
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

    for (const ledger of [
      proLedger,
      aiLedger
    ]) {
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

if (
  VAPID_PUBLIC_KEY &&
  VAPID_PRIVATE_KEY
) {
  try {
    webpush.setVapidDetails(
      process.env.VAPID_SUBJECT ||
        "mailto:admin@example.com",

      VAPID_PUBLIC_KEY,

      VAPID_PRIVATE_KEY
    );

  } catch (error) {
    console.error(
      "VAPID ERROR:",
      error.message
    );
  }
}

// ======================================================
// SEND PUSH
// ======================================================

async function sendPush(subscription, payload) {
  if (
    !VAPID_PUBLIC_KEY ||
    !VAPID_PRIVATE_KEY
  ) {
    return false;
  }

  try {
    await webpush.sendNotification(
      subscription,
      JSON.stringify(payload)
    );

    return true;

  } catch (error) {
    console.error(
      "PUSH ERROR:",
      error.message
    );

    if (
      error.statusCode === 404 ||
      error.statusCode === 410
    ) {
      subscriptions = subscriptions.filter(
        s => s.endpoint !== subscription.endpoint
      );

      saveSubscriptions();
    }

    return false;
  }
}

// ======================================================
// NOTIFY PRO SIGNAL
// ======================================================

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

  for (const subscription of [...subscriptions]) {
    await sendPush(
      subscription,
      payload
    );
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

  // ====================================================
  // PRO ENGINE
  // ====================================================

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

  // ====================================================
  // AI IDEA ENGINE
  // ====================================================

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
// RESET DIAGNOSTICS
// ======================================================

function resetDiagnostics() {
  for (
    const key of Object.keys(stats.diagnostics)
  ) {
    stats.diagnostics[key] = 0;
  }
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

  scanStartedAt =
    new Date(startedAt).toISOString();

  scanDurationMs = 0;

  scanTotalSymbols = 0;

  scanCompletedSymbols = 0;

  resetDiagnostics();

  signals = [];

  proSignals = [];

  aiIdeas = [];

  try {
    console.log("SCAN STARTED");

    const symbols = await getTopSymbols();

    scanTotalSymbols = symbols.length;

    console.log(
      "SYMBOLS SELECTED:",
      symbols.length
    );

    for (const symbol of symbols) {
      try {
        const result = await scanOneSymbol(symbol);

        signals.push(result);

      } catch (error) {
        stats.diagnostics.analysisErrors++;

        console.error(
          "SYMBOL SCAN ERROR:",
          symbol,
          error.message
        );

        signals.push({
          symbol,

          side: "WAIT",

          technicalReady: false,

          rejectionReason: "SCAN_ERROR",

          error: error.message
        });

      } finally {
        scanCompletedSymbols++;
      }

      console.log(
        "SCAN PROGRESS:",
        scanCompletedSymbols,
        "/",
        scanTotalSymbols
      );
    }

    stats.scans++;

    lastScanTime = new Date().toISOString();

    lastScanError = null;

    await reconcileLedgers();

    scanDurationMs = now() - startedAt;

    console.log(
      "SCAN COMPLETED:",
      scanDurationMs,
      "ms"
    );

    return {
      ok: true,

      symbolsScanned: scanCompletedSymbols,

      totalSymbols: scanTotalSymbols,

      signals: signals.length,

      proSignals: proSignals.length,

      aiIdeas: aiIdeas.length,

      diagnostics: {
        ...stats.diagnostics
      },

      durationMs: scanDurationMs,

      time: lastScanTime
    };

  } catch (error) {
    lastScanError = error.message;

    stats.diagnostics.scanErrors++;

    scanDurationMs = now() - startedAt;

    console.error(
      "SCAN ERROR:",
      error.message
    );

    return {
      ok: false,

      error: error.message,

      diagnostics: {
        ...stats.diagnostics
      },

      durationMs: scanDurationMs
    };

  } finally {
    isScanning = false;
  }
}

// ======================================================
// AUTO SCAN TIMER
// ======================================================

function scheduleNextScan() {
  if (scanTimer) {
    clearTimeout(scanTimer);
  }

  scanTimer = setTimeout(async () => {
    try {
      await runScan();

    } catch (error) {
      console.error(
        "SCHEDULED SCAN ERROR:",
        error.message
      );

    } finally {
      scheduleNextScan();
    }

  }, SCAN_INTERVAL_MS);
}

// ======================================================
// START SCANNER
// ======================================================

async function startScanner() {
  if (scanTimer) {
    clearTimeout(scanTimer);

    scanTimer = null;
  }

  console.log(
    "SCANNER STARTED — 60 SECONDS AFTER EACH SCAN"
  );

  try {
    await runScan();

  } catch (error) {
    console.error(
      "INITIAL SCAN ERROR:",
      error.message
    );

  } finally {
    scheduleNextScan();
  }
}

// ======================================================
// API ROUTES
// ======================================================

// ======================================================
// HOME
// ======================================================

app.get("/", (req, res) => {
  res.json({
    name: "FAROGH TRADER PRO",

    version: "STABLE STRICT FILTER",

    status: "ONLINE",

    market: "Bybit USDT Linear",

    demoEndpoint: BYBIT_BASE_URL,

    autoTrading: isAutoTradingEnabled(),

    demoTrading: DEMO_TRADING,

    scanInterval: 60,

    excludedSymbols: EXCLUDED_SYMBOLS.size
  });
});

// ======================================================
// API STATUS — DASHBOARD COMPATIBILITY
// ======================================================

app.get("/api/status", (req, res) => {
  try {
    res.json({
      ok: true,

      online: true,

      status: isScanning
        ? "SCANNING"
        : "ONLINE",

      version: "STABLE STRICT FILTER",

      // SCAN INFORMATION
      scanCount: stats.scans || 0,

      lastScan: lastScanTime || null,

      lastScanTime: lastScanTime || null,

      scanDurationMs: isScanning
        ? now() - (
            scanStartedAt
              ? new Date(scanStartedAt).getTime()
              : now()
          )
        : scanDurationMs,

      symbols: scanTotalSymbols || 0,

      watchSignals:
        (stats.proSignals || 0) +
        (stats.aiIdeas || 0),

      tradableSignals:
        stats.proSignals || 0,

      specialSignals:
        stats.aiIdeas || 0,

      // AI STATUS
      aiConfigured: Boolean(GROQ_API_KEY),

      aiModel: GROQ_MODEL,

      aiApproved:
        stats.diagnostics.proApproved,

      aiRejected:
        stats.diagnostics.proRejected,

      aiCallsThisScan:
        stats.diagnostics.aiCalls,

      aiIdeaSignals:
        stats.aiIdeas || 0,

      aiUnavailable:
        stats.diagnostics.aiErrors,

      // SCAN PROGRESS
      scanProgress: {
        startedAt: scanStartedAt,

        completedSymbols: scanCompletedSymbols,

        totalSymbols: scanTotalSymbols,

        percentage:
          scanTotalSymbols > 0
            ? round(
                (scanCompletedSymbols / scanTotalSymbols) * 100,
                2
              )
            : 0,

        durationMs: isScanning
          ? now() - (
              scanStartedAt
                ? new Date(scanStartedAt).getTime()
                : now()
            )
          : scanDurationMs
      },

      lastScanError,

      // TRADING SETTINGS
      autoTrading: isAutoTradingEnabled(),

      demoTrading: DEMO_TRADING,

      capital: TOTAL_CAPITAL,

      engines: ENGINES,

      stats,

      filters: {
        excludedSymbols: EXCLUDED_SYMBOLS.size,

        minRiskATR: MIN_RISK_ATR,

        maxRiskATR: MAX_RISK_ATR,

        minRoomToLevelR: MIN_ROOM_TO_LEVEL_R,

        minAIConfidence: MIN_AI_CONFIDENCE
      },

      // RATE LIMIT
      rateLimit: {
        minimumRequestGapMs:
          BYBIT_MIN_REQUEST_GAP_MS,

        cooldownMs:
          BYBIT_RATE_LIMIT_COOLDOWN_MS,

        maximumRetries:
          BYBIT_MAX_RETRIES,

        instrumentCacheEntries:
          instrumentCache.size,

        instrumentUniverseEntries:
          instrumentUniverseCache
            ? instrumentUniverseCache.size
            : 0,

        pendingInstrumentRequests:
          instrumentPromises.size,

        cooldownRemainingMs: Math.max(
          0,
          bybitCooldownUntil - now()
        )
      },

      // PUSH NOTIFICATIONS
      pushConfigured: Boolean(
        VAPID_PUBLIC_KEY &&
        VAPID_PRIVATE_KEY
      ),

      subscriptions: subscriptions.length,

      push: {
        configured: Boolean(
          VAPID_PUBLIC_KEY &&
          VAPID_PRIVATE_KEY
        ),

        subscriptions: subscriptions.length
      }
    });

  } catch (error) {
    res.status(500).json({
      ok: false,
      error: error.message
    });
  }
});

// ======================================================
// ALL SIGNALS
// ======================================================

app.get("/api/signals", (req, res) => {
  res.json({
    ok: true,

    count: signals.length,

    signals
  });
});

// ======================================================
// PRO SIGNALS
// ======================================================

app.get("/api/ready", (req, res) => {
  res.json({
    ok: true,

    count: proSignals.length,

    signals: proSignals
  });
});

// ======================================================
// AI IDEAS
// ======================================================

app.get("/api/ai-ideas", (req, res) => {
  res.json({
    ok: true,

    count: aiIdeas.length,

    ideas: aiIdeas
  });
});

// ======================================================
// MANUAL SCAN
// ======================================================

app.get("/api/scan", async (req, res) => {
  try {
    if (isScanning) {
      return res.status(409).json({
        ok: false,

        status: "SCAN_ALREADY_RUNNING"
      });
    }

    const result = await runScan();

    res.json(result);

  } catch (error) {
    res.status(500).json({
      ok: false,

      error: error.message
    });
  }
});

// ======================================================
// PRO LEDGER
// ======================================================

app.get("/api/ledger/pro", (req, res) => {
  res.json({
    ok: true,

    engine: "PRO",

    capital: ENGINES.PRO.capital,

    trades: proLedger
  });
});

// ======================================================
// AI IDEA LEDGER
// ======================================================

app.get("/api/ledger/ai-idea", (req, res) => {
  res.json({
    ok: true,

    engine: "AI_IDEA",

    capital: ENGINES.AI_IDEA.capital,

    trades: aiLedger
  });
});

// ======================================================
// VAPID PUBLIC KEY
// ======================================================

app.get("/api/vapid-public-key", (req, res) => {
  res.json({
    publicKey: VAPID_PUBLIC_KEY
  });
});

// ======================================================
// OLD VAPID ROUTE
// ======================================================

app.get("/api/vapid", (req, res) => {
  res.json({
    publicKey: VAPID_PUBLIC_KEY
  });
});

// ======================================================
// PUSH SUBSCRIPTION
// ======================================================

app.post("/api/subscribe", (req, res) => {
  const subscription = req.body;

  if (
    !subscription ||
    !subscription.endpoint ||
    !subscription.keys ||
    !subscription.keys.p256dh ||
    !subscription.keys.auth
  ) {
    return res.status(400).json({
      ok: false,

      error: "INVALID_SUBSCRIPTION"
    });
  }

  const index = subscriptions.findIndex(
    s => s.endpoint === subscription.endpoint
  );

  if (index >= 0) {
    subscriptions[index] = subscription;

  } else {
    subscriptions.push(subscription);
  }

  const saved = saveSubscriptions();

  return res.json({
    ok: saved,

    subscribed: true,

    total: subscriptions.length,

    persisted: saved
  });
});

// ======================================================
// REMOVE PUSH SUBSCRIPTION
// ======================================================

app.post("/api/unsubscribe", (req, res) => {
  const endpoint = req.body?.endpoint;

  if (!endpoint) {
    return res.status(400).json({
      ok: false,

      error: "ENDPOINT_REQUIRED"
    });
  }

  const before = subscriptions.length;

  subscriptions = subscriptions.filter(
    s => s.endpoint !== endpoint
  );

  const removed =
    subscriptions.length < before;

  const saved = saveSubscriptions();

  res.json({
    ok: saved,

    removed,

    total: subscriptions.length
  });
});

// ======================================================
// TEST PUSH
// ======================================================

app.post("/api/test-push", async (req, res) => {
  let sent = 0;

  for (const subscription of [...subscriptions]) {
    const ok = await sendPush(
      subscription,
      {
        title: "FAROGH TRADER PRO",

        body: "Push notification test",

        data: {}
      }
    );

    if (ok) sent++;
  }

  res.json({
    ok: true,

    sent,

    total: subscriptions.length
  });
});

// ======================================================
// DEMO ACCOUNT STATUS
// ======================================================

app.get("/api/demo-status", async (req, res) => {
  if (!DEMO_TRADING) {
    return res.json({
      ok: false,

      demoTrading: false,

      message: "DEMO_TRADING_DISABLED"
    });
  }

  try {
    await verifyDemoAccount();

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
// HEALTH CHECK
// ======================================================

app.get("/api/health", (req, res) => {
  res.json({
    ok: true,

    server: "ONLINE",

    scanning: isScanning,

    lastScanTime,

    lastScanError,

    uptimeSeconds: Math.floor(
      process.uptime()
    ),

    memory: {
      rss: process.memoryUsage().rss,

      heapUsed: process.memoryUsage().heapUsed,

      heapTotal: process.memoryUsage().heapTotal
    }
  });
});

// ======================================================
// GLOBAL ERROR HANDLER
// ======================================================

app.use((error, req, res, next) => {
  console.error(
    "EXPRESS ERROR:",
    error.message
  );

  if (res.headersSent) {
    return next(error);
  }

  res.status(500).json({
    ok: false,

    error: "INTERNAL_SERVER_ERROR"
  });
});

// ======================================================
// SERVER START
// ======================================================

const server = app.listen(PORT, () => {
  console.log("====================================");

  console.log(" FAROGH TRADER PRO");

  console.log(" STABLE STRICT FILTER");

  console.log("====================================");

  console.log("PORT:", PORT);

  console.log("ENDPOINT:", BYBIT_BASE_URL);

  console.log("SCAN INTERVAL:", SCAN_INTERVAL_MS);

  console.log("TOTAL CAPITAL:", TOTAL_CAPITAL);

  console.log(
    "PRO CAPITAL:",
    ENGINES.PRO.capital
  );

  console.log(
    "AI IDEA CAPITAL:",
    ENGINES.AI_IDEA.capital
  );

  console.log(
    "PRO RISK:",
    ENGINES.PRO.risk
  );

  console.log(
    "AI IDEA RISK:",
    ENGINES.AI_IDEA.risk
  );

  console.log(
    "LEVERAGE:",
    ENGINES.PRO.leverage
  );

  console.log(
    "EXCLUDED SYMBOLS:",
    EXCLUDED_SYMBOLS.size
  );

  console.log(
    "MAX SCAN SYMBOLS:",
    MAX_SCAN_SYMBOLS
  );

  console.log(
    "MIN RISK ATR:",
    MIN_RISK_ATR
  );

  console.log(
    "MAX RISK ATR:",
    MAX_RISK_ATR
  );

  console.log(
    "MIN ROOM TO LEVEL R:",
    MIN_ROOM_TO_LEVEL_R
  );

  console.log(
    "MIN AI CONFIDENCE:",
    MIN_AI_CONFIDENCE
  );

  console.log(
    "GROQ CONFIGURED:",
    Boolean(GROQ_API_KEY)
  );

  console.log(
    "GROQ MODEL:",
    GROQ_MODEL
  );

  console.log(
    "BYBIT REQUEST GAP:",
    BYBIT_MIN_REQUEST_GAP_MS
  );

  console.log(
    "BYBIT COOLDOWN:",
    BYBIT_RATE_LIMIT_COOLDOWN_MS
  );

  console.log(
    "BYBIT MAX RETRIES:",
    BYBIT_MAX_RETRIES
  );

  console.log(
    "AUTO TRADING:",
    isAutoTradingEnabled()
  );

  console.log(
    "DEMO TRADING:",
    DEMO_TRADING
  );

  console.log(
    "PUSH SUBSCRIPTIONS:",
    subscriptions.length
  );

  console.log(
    "===================================="
  );

  startScanner();
});

// ======================================================
// GRACEFUL SHUTDOWN
// ======================================================

function shutdown(signal) {
  console.log(
    "SHUTDOWN SIGNAL:",
    signal
  );

  if (scanTimer) {
    clearTimeout(scanTimer);

    scanTimer = null;
  }

  server.close(() => {
    console.log(
      "FAROGH TRADER PRO STOPPED"
    );

    process.exit(0);
  });

  setTimeout(() => {
    process.exit(1);
  }, 10000).unref();
}

process.on("SIGTERM", () => {
  shutdown("SIGTERM");
});

process.on("SIGINT", () => {
  shutdown("SIGINT");
});

// ======================================================
// END OF FAROGH TRADER PRO
// ======================================================
