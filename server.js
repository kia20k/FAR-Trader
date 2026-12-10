// ======================================================
// FAROGH TRADER PRO — STABLE FINAL
// Bybit USDT Linear Perpetual — PUBLIC MARKET DATA
// 1H Trend | 15M Structure | 5M Closed Candle Entry
// PRO + AI IDEA
// AUTO TRADING PERMANENTLY DISABLED
// ======================================================

"use strict";

const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const webpush = require("web-push");
const { Pool } = require("pg");

const app = express();

app.disable("x-powered-by");

// ======================================================
// CORS
// ======================================================

const ALLOWED_ORIGINS = [
  "https://kia20k.github.io"
];

app.use((req, res, next) => {
  const origin = req.headers.origin;

  if (origin && ALLOWED_ORIGINS.includes(origin)) {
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
// API RATE LIMITING
// ======================================================

// Render runs behind a trusted reverse proxy.
// Trust only one proxy hop.
app.set("trust proxy", 1);

const rateLimitStore = new Map();

function rateLimit(options) {
  const windowMs = options.windowMs;
  const maxRequests = options.maxRequests;
  const keyPrefix = options.keyPrefix;

  return (req, res, next) => {
    const ip = req.ip || req.socket.remoteAddress || "unknown";

    const key = `${keyPrefix}:${ip}`;
    const currentTime = now();

    let record = rateLimitStore.get(key);

    if (
      !record ||
      currentTime >= record.resetAt
    ) {
      record = {
        count: 0,
        resetAt: currentTime + windowMs
      };
    }

    if (record.count >= maxRequests) {
      const retryAfter = Math.max(
        1,
        Math.ceil(
          (record.resetAt - currentTime) / 1000
        )
      );

      res.setHeader("Retry-After", String(retryAfter));

      return res.status(429).json({
        ok: false,
        error: "RATE_LIMIT_EXCEEDED",
        retryAfter
      });
    }

    record.count++;

    rateLimitStore.set(key, record);

    next();
  };
}

// پاک‌سازی دوره‌ای حافظه محدودکننده
const rateLimitCleanupTimer = setInterval(() => {
  const currentTime = now();

  for (const [key, record] of rateLimitStore.entries()) {
    if (currentTime >= record.resetAt) {
      rateLimitStore.delete(key);
    }
  }
}, 60 * 1000);

rateLimitCleanupTimer.unref();

const scanRateLimit = rateLimit({
  keyPrefix: "scan",
  windowMs: 30 * 1000,
  maxRequests: 1
});

const demoPermissionRateLimit = rateLimit({
  keyPrefix: "demo-permissions",
  windowMs: 60 * 1000,
  maxRequests: 1
});

const demoWalletRateLimit = rateLimit({
  keyPrefix: "demo-wallet-balance",
  windowMs: 60 * 1000,
  maxRequests: 1
});

const testPushRateLimit = rateLimit({
  keyPrefix: "test-push",
  windowMs: 60 * 1000,
  maxRequests: 1
});

const subscribeRateLimit = rateLimit({
  keyPrefix: "subscribe",
  windowMs: 10 * 60 * 1000,
  maxRequests: 10
});

const unsubscribeRateLimit = rateLimit({
  keyPrefix: "unsubscribe",
  windowMs: 60 * 1000,
  maxRequests: 20
});
// ======================================================
// CONFIGURATION
// ======================================================

const PORT = Number(process.env.PORT || 3000);
const DATABASE_URL = String(process.env.DATABASE_URL || "").trim();

// Neon PostgreSQL is the permanent primary store. Keep the pool small for
// the free tier and never fall back to ephemeral local writes.
const dbPool = new Pool({
  connectionString: DATABASE_URL || undefined,
  max: 2,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 20000,
  keepAlive: true
});

let databaseReady = false;
let databaseError = DATABASE_URL ? null : "DATABASE_URL_MISSING";
let server = null;

const BYBIT_BASE_URL = "https://api-demo.bybit.com";

// Private API credentials are read only from Render environment variables.
// Never log or return these values to clients.

const BYBIT_API_KEY = process.env.BYBIT_API_KEY || "";
const BYBIT_API_SECRET = process.env.BYBIT_API_SECRET || "";
const BYBIT_RECV_WINDOW = "5000";

// ADMIN API AUTH — SERVER SIDE ONLY
const ADMIN_API_USER = String(process.env.ADMIN_API_USER || "");
const ADMIN_API_PASSWORD = String(process.env.ADMIN_API_PASSWORD || "");

function safeCredentialCompare(a, b) {
  const hashA = crypto.createHash("sha256").update(String(a), "utf8").digest();
  const hashB = crypto.createHash("sha256").update(String(b), "utf8").digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function requireAdminApiAuth(req, res, next) {
  res.setHeader("Cache-Control", "no-store");

  if (!ADMIN_API_USER || !ADMIN_API_PASSWORD) {
    return res.status(503).json({
      ok: false,
      error: "ADMIN_API_AUTH_NOT_CONFIGURED"
    });
  }

  if (!req.secure) {
    return res.status(403).json({
      ok: false,
      error: "HTTPS_REQUIRED"
    });
  }

  const header = req.get("authorization") || "";
  const match = header.match(/^Basic\s+([A-Za-z0-9+/]+={0,2})$/i);

  if (!match || match[1].length > 2048) {
    res.setHeader(
      "WWW-Authenticate",
      'Basic realm="FAROGH Admin API", charset="UTF-8"'
    );

    return res.status(401).json({
      ok: false,
      error: "ADMIN_AUTH_REQUIRED"
    });
  }

  let decoded;

  try {
    decoded = Buffer.from(match[1], "base64").toString("utf8");
  } catch {
    decoded = "";
  }

  const separator = decoded.indexOf(":");

  if (separator < 0) {
    return res.status(401).json({
      ok: false,
      error: "INVALID_ADMIN_CREDENTIALS"
    });
  }

  const username = decoded.slice(0, separator);
  const password = decoded.slice(separator + 1);

  const validUser = safeCredentialCompare(username, ADMIN_API_USER);
  const validPassword = safeCredentialCompare(password, ADMIN_API_PASSWORD);

  if (!validUser || !validPassword) {
    res.setHeader(
      "WWW-Authenticate",
      'Basic realm="FAROGH Admin API", charset="UTF-8"'
    );

    return res.status(401).json({
      ok: false,
      error: "INVALID_ADMIN_CREDENTIALS"
    });
  }

  return next();
}


const DEMO_TRADING = false;
const AUTO_TRADING = false;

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

const BYBIT_MIN_REQUEST_GAP_MS = 250;

const BYBIT_MAX_RETRIES = 3;

const BYBIT_RATE_LIMIT_COOLDOWN_MS = 30000;

const INSTRUMENT_CACHE_MS = 60 * 60 * 1000;

const BOS_LOOKBACK_CANDLES = 4;

const BOS_MAX_SWING_AGE = 40;

const MIN_RISK_ATR = 0.8;

const MAX_RISK_ATR = 2.5;

const MIN_ROOM_TO_LEVEL_R = 1.5;

const MIN_AI_CONFIDENCE = 75;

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

let nextScheduledScanAt = null;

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

let shuttingDown = false;

// ======================================================
// STATISTICS
// ======================================================

function createDiagnostics() {
  return {
    symbolsScanned: 0,

    bullishTrend: 0,
    bearishTrend: 0,
    neutralTrend: 0,

    buyEntries: 0,
    sellEntries: 0,
    waitEntries: 0,
entryDiagnostics: [],
    buyBreakoutEntries: 0,
    sellBreakoutEntries: 0,

    buyPullbackEntries: 0,
    sellPullbackEntries: 0,

    bullishCandleTrue: 0,
    bearishCandleTrue: 0,

    bullishPullbackTrue: 0,
    bearishPullbackTrue: 0,

    rsiRejected: 0,
    candlePatternRejected: 0,

    bullishBOS: 0,
    bearishBOS: 0,
    noBOS: 0,

    technicalReady: 0,
    technicalRejected: 0,

    invalidLevels: 0,
    marketFilterRejected: 0,

    noValidEntry: 0,
    trendMismatch: 0,
    bosNotConfirmed: 0,
    invalidAtr: 0,
    invalidLevelsReason: 0,
    marketRoomRejected: 0,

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
  };
}

let stats = {
  scans: 0,

  proSignals: 0,

  aiIdeas: 0,

  tradesOpened: 0,

  tradesSkipped: 0,

  aiErrors: 0,

  apiErrors: 0,

  diagnostics: createDiagnostics()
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

const PUSH_NOTIFIED_FILE = path.join(
  DATA_DIR,
  "push-notified.json"
);

function loadJSON(file, fallback = []) {
  try {
    if (!fs.existsSync(file)) return fallback;

    const raw = fs.readFileSync(file, "utf8");

    const parsed = JSON.parse(raw);

    return Array.isArray(parsed)
      ? parsed
      : fallback;

  } catch (error) {
    console.error(
      "JSON LOAD ERROR:",
      file,
      error.message
    );

    return fallback;
  }
}

// Local JSON files are read only once as a one-time migration source.
// All ongoing reads and writes use Neon PostgreSQL.
const legacyProLedger = loadJSON(PRO_LEDGER_FILE, []);
const legacyAiLedger = loadJSON(AI_LEDGER_FILE, []);
const legacySubscriptions = loadJSON(SUBSCRIPTIONS_FILE, []);
const legacyPushNotified = loadJSON(PUSH_NOTIFIED_FILE, []);

let proLedger = [];
let aiLedger = [];
subscriptions = [];
let pushNotified = [];

const MAX_PUSH_HISTORY = 5000;
const MAX_SCAN_HISTORY = 100;
const MAX_LEDGER_ROWS = 1000;

function getEngineLedger(engine) {
  if (engine === "PRO") return proLedger;
  if (engine === "AI_IDEA") return aiLedger;
  throw new Error("INVALID_ENGINE");
}

async function addLedgerEntry(engine, entry) {
  const ledger = getEngineLedger(engine);
  const record = {
    ...(entry && typeof entry === "object" ? entry : {}),
    id: crypto.randomUUID(),
    engine,
    createdAt: new Date().toISOString()
  };

  await dbPool.query(
    `INSERT INTO farogh_ledgers (id, engine, created_at, payload)
     VALUES ($1, $2, $3, $4::jsonb)
     ON CONFLICT (id) DO NOTHING`,
    [record.id, engine, record.createdAt, JSON.stringify(record)]
  );

  ledger.unshift(record);
  if (ledger.length > MAX_LEDGER_ROWS) ledger.length = MAX_LEDGER_ROWS;
  return record;
}

async function upsertSubscription(subscription) {
  await dbPool.query(
    `INSERT INTO farogh_push_subscriptions (endpoint, subscription, updated_at)
     VALUES ($1, $2::jsonb, NOW())
     ON CONFLICT (endpoint) DO UPDATE
       SET subscription = EXCLUDED.subscription,
           updated_at = NOW()`,
    [subscription.endpoint, JSON.stringify(subscription)]
  );
}

async function deleteSubscription(endpoint) {
  await dbPool.query(
    "DELETE FROM farogh_push_subscriptions WHERE endpoint = $1",
    [endpoint]
  );
}

async function persistPushNotification(key) {
  await dbPool.query(
    `INSERT INTO farogh_push_notifications (notification_key)
     VALUES ($1)
     ON CONFLICT (notification_key) DO NOTHING`,
    [key]
  );

  await dbPool.query(
    `DELETE FROM farogh_push_notifications
     WHERE notification_key IN (
       SELECT notification_key
       FROM farogh_push_notifications
       ORDER BY created_at DESC
       OFFSET $1
     )`,
    [MAX_PUSH_HISTORY]
  );
}

async function persistScanHistory() {
  const completedAt = new Date().toISOString();
  const payload = {
    lastScanTime,
    scanDurationMs,
    scanTotalSymbols,
    scanCompletedSymbols,
    signals,
    proSignals,
    aiIdeas,
    stats
  };

  await dbPool.query(
    `INSERT INTO farogh_scan_history
       (started_at, completed_at, duration_ms, payload)
     VALUES ($1, $2, $3, $4::jsonb)`,
    [scanStartedAt || completedAt, completedAt, scanDurationMs, JSON.stringify(payload)]
  );

  await dbPool.query(
    `DELETE FROM farogh_scan_history
     WHERE id IN (
       SELECT id FROM farogh_scan_history
       ORDER BY id DESC
       OFFSET $1
     )`,
    [MAX_SCAN_HISTORY]
  );
}

async function initializeDatabase() {
  if (!DATABASE_URL) {
    throw new Error("DATABASE_URL_MISSING_NEON_REQUIRED");
  }

  const client = await dbPool.connect();
  try {
    await client.query("SELECT 1");

    await client.query(`
      CREATE TABLE IF NOT EXISTS farogh_ledgers (
        id TEXT PRIMARY KEY,
        engine TEXT NOT NULL CHECK (engine IN ('PRO', 'AI_IDEA')),
        created_at TIMESTAMPTZ NOT NULL,
        payload JSONB NOT NULL
      )
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS farogh_ledgers_engine_created_idx
      ON farogh_ledgers (engine, created_at DESC)
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS farogh_push_subscriptions (
        endpoint TEXT PRIMARY KEY,
        subscription JSONB NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS farogh_push_notifications (
        notification_key TEXT PRIMARY KEY,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS farogh_scan_history (
        id BIGSERIAL PRIMARY KEY,
        started_at TIMESTAMPTZ NOT NULL,
        completed_at TIMESTAMPTZ NOT NULL,
        duration_ms BIGINT NOT NULL,
        payload JSONB NOT NULL
      )
    `);

    // One-time, non-destructive import from any legacy local JSON data.
    for (const [engine, rows] of [["PRO", legacyProLedger], ["AI_IDEA", legacyAiLedger]]) {
      const engineCount = await client.query(
        "SELECT COUNT(*)::int AS count FROM farogh_ledgers WHERE engine = $1",
        [engine]
      );
      if (Number(engineCount.rows[0]?.count || 0) !== 0) continue;

      for (const row of rows) {
        if (!row || typeof row !== "object" || Array.isArray(row)) continue;
        const id = String(row.id || crypto.randomUUID());
        const createdAt = Number.isFinite(Date.parse(row.createdAt))
          ? new Date(row.createdAt).toISOString()
          : new Date().toISOString();
        const record = { ...row, id, engine, createdAt };
        await client.query(
          `INSERT INTO farogh_ledgers (id, engine, created_at, payload)
           VALUES ($1, $2, $3, $4::jsonb)
           ON CONFLICT (id) DO NOTHING`,
          [id, engine, createdAt, JSON.stringify(record)]
        );
      }
    }

    const subscriptionCount = await client.query(
      "SELECT COUNT(*)::int AS count FROM farogh_push_subscriptions"
    );
    if (Number(subscriptionCount.rows[0]?.count || 0) === 0) {
      for (const subscription of legacySubscriptions) {
        if (!subscription || typeof subscription.endpoint !== "string") continue;
        await client.query(
          `INSERT INTO farogh_push_subscriptions (endpoint, subscription)
           VALUES ($1, $2::jsonb)
           ON CONFLICT (endpoint) DO NOTHING`,
          [subscription.endpoint, JSON.stringify(subscription)]
        );
      }
    }

    const notificationCount = await client.query(
      "SELECT COUNT(*)::int AS count FROM farogh_push_notifications"
    );
    if (Number(notificationCount.rows[0]?.count || 0) === 0) {
      for (const key of legacyPushNotified.slice(-MAX_PUSH_HISTORY)) {
        if (typeof key !== "string" || !key) continue;
        await client.query(
          `INSERT INTO farogh_push_notifications (notification_key)
           VALUES ($1)
           ON CONFLICT (notification_key) DO NOTHING`,
          [key]
        );
      }
    }

    const [proRows, aiRows, subscriptionRows, notificationRows, latestScan] = await Promise.all([
      client.query(
        "SELECT payload FROM farogh_ledgers WHERE engine = 'PRO' ORDER BY created_at DESC LIMIT $1",
        [MAX_LEDGER_ROWS]
      ),
      client.query(
        "SELECT payload FROM farogh_ledgers WHERE engine = 'AI_IDEA' ORDER BY created_at DESC LIMIT $1",
        [MAX_LEDGER_ROWS]
      ),
      client.query(
        "SELECT subscription FROM farogh_push_subscriptions ORDER BY updated_at DESC LIMIT 200"
      ),
      client.query(
        "SELECT notification_key FROM farogh_push_notifications ORDER BY created_at DESC LIMIT $1",
        [MAX_PUSH_HISTORY]
      ),
      client.query(
        "SELECT payload FROM farogh_scan_history ORDER BY id DESC LIMIT 1"
      )
    ]);

    proLedger = proRows.rows.map(row => row.payload);
    aiLedger = aiRows.rows.map(row => row.payload);
    subscriptions = subscriptionRows.rows.map(row => row.subscription);
    pushNotified = notificationRows.rows.map(row => row.notification_key);

    const savedScan = latestScan.rows[0]?.payload;
    if (savedScan && typeof savedScan === "object") {
      signals = Array.isArray(savedScan.signals) ? savedScan.signals : [];
      proSignals = Array.isArray(savedScan.proSignals) ? savedScan.proSignals : [];
      aiIdeas = Array.isArray(savedScan.aiIdeas) ? savedScan.aiIdeas : [];
      lastScanTime = savedScan.lastScanTime || null;
      scanDurationMs = safeNumber(savedScan.scanDurationMs);
      scanTotalSymbols = safeNumber(savedScan.scanTotalSymbols);
      scanCompletedSymbols = safeNumber(savedScan.scanCompletedSymbols);
      if (savedScan.stats && typeof savedScan.stats === "object") {
        stats.scans = safeNumber(savedScan.stats.scans);
        stats.proSignals = safeNumber(savedScan.stats.proSignals);
        stats.aiIdeas = safeNumber(savedScan.stats.aiIdeas);
        stats.tradesOpened = safeNumber(savedScan.stats.tradesOpened);
        stats.tradesSkipped = safeNumber(savedScan.stats.tradesSkipped);
        stats.aiErrors = safeNumber(savedScan.stats.aiErrors);
        stats.apiErrors = safeNumber(savedScan.stats.apiErrors);
        if (savedScan.stats.diagnostics && typeof savedScan.stats.diagnostics === "object") {
          stats.diagnostics = {
            ...createDiagnostics(),
            ...savedScan.stats.diagnostics
          };
        }
      }
    }

    databaseReady = true;
    databaseError = null;
    console.log("NEON DATABASE: CONNECTED; PRIMARY STORAGE READY");
    console.log("NEON LEDGERS:", proLedger.length, aiLedger.length);
    console.log("NEON PUSH SUBSCRIPTIONS:", subscriptions.length);
    console.log("NEON PUSH HISTORY:", pushNotified.length);

  } catch (error) {
    databaseReady = false;
    databaseError = error.message;
    throw error;
  } finally {
    client.release();
  }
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

function isValidPrice(value) {
  const n = Number(value);

  return Number.isFinite(n) && n > 0;
}

// ======================================================
// AUTO TRADING SAFETY
// ======================================================

function isAutoTradingEnabled() {
  return false;
}

function assertDemoOnly() {
  throw new Error("TRADING_DISABLED_PERMANENTLY");
}

// ======================================================
// HTTP FETCH WITH TIMEOUT
// ======================================================

async function fetchJSON(
  url,
  options = {},
  timeout = 12000
) {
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

    const retryAfter = response.headers.get(
      "retry-after"
    );

    let data = null;

    let parseError = false;

    try {
      data = JSON.parse(responseText);

    } catch {
      parseError = true;
    }

    // ابتدا وضعیت HTTP بررسی می‌شود؛
    // پاسخ غیر JSON نیز باید وضعیت واقعی HTTP را حفظ کند.

    if (!response.ok) {
      const error = new Error(
        `HTTP_${response.status}: ${
          parseError
            ? responseText.slice(0, 300)
            : String(
                data?.retMsg ||
                data?.message ||
                responseText
              ).slice(0, 300)
        }`
      );

      error.status = response.status;

      error.retryAfter = retryAfter;

      throw error;
    }

    if (parseError) {
      const error = new Error(
        `INVALID_JSON_RESPONSE_HTTP_${response.status}`
      );

      error.status = response.status;

      throw error;
    }

    return data;

  } catch (error) {
    if (error.name === "AbortError") {
      const timeoutError = new Error("REQUEST_TIMEOUT");

      timeoutError.code = "REQUEST_TIMEOUT";

      throw timeoutError;
    }

    throw error;

  } finally {
    clearTimeout(timer);
  }
}

// ======================================================
// BYBIT PRIVATE AUTH — READ-ONLY API KEY PERMISSION CHECK
// ======================================================

async function getBybitDemoApiKeyInfo() {
  if (!BYBIT_API_KEY || !BYBIT_API_SECRET) {
    const error = new Error("BYBIT_API_CREDENTIALS_MISSING");
    error.code = "BYBIT_API_CREDENTIALS_MISSING";
    throw error;
  }

  // Fail closed: this check is hard-locked to the official Demo REST host.
  if (BYBIT_BASE_URL !== "https://api-demo.bybit.com") {
    const error = new Error("BYBIT_DEMO_HOST_MISMATCH");
    error.code = "BYBIT_DEMO_HOST_MISMATCH";
    throw error;
  }

  const timestamp = String(Date.now());
  const queryString = "";
  const preSign = timestamp + BYBIT_API_KEY + BYBIT_RECV_WINDOW + queryString;
  const signature = crypto
    .createHmac("sha256", BYBIT_API_SECRET)
    .update(preSign)
    .digest("hex");

  const response = await fetchJSON(
    `${BYBIT_BASE_URL}/v5/user/query-api`,
    {
      method: "GET",
      headers: {
        "X-BAPI-API-KEY": BYBIT_API_KEY,
        "X-BAPI-TIMESTAMP": timestamp,
        "X-BAPI-RECV-WINDOW": BYBIT_RECV_WINDOW,
        "X-BAPI-SIGN": signature
      }
    },
    12000
  );

  if (!response || Number(response.retCode) !== 0 || !response.result) {
    const error = new Error("BYBIT_API_PERMISSION_QUERY_FAILED");
    error.code = "BYBIT_API_PERMISSION_QUERY_FAILED";
    error.bybitRetCode = Number.isFinite(Number(response?.retCode))
      ? Number(response.retCode)
      : null;
    throw error;
  }

  // Return only permission metadata. Never expose apiKey, secret, or raw response.
  const permissions = response.result.permissions || {};
  const contractTrade = Array.isArray(permissions.ContractTrade)
    ? permissions.ContractTrade
    : [];

  const readOnly = Number(response.result.readOnly) === 1;
  const orderPermission = contractTrade.includes("Order");
  const positionPermission = contractTrade.includes("Position");

  return {
    valid: true,
    readOnly,
    orderPermission,
    positionPermission,
    canTrade: !readOnly && orderPermission && positionPermission,
    keyType: "HMAC_SYSTEM_GENERATED",
    endpoint: BYBIT_BASE_URL
  };
}

// ======================================================
// BYBIT DEMO WALLET BALANCE — READ-ONLY USDT QUERY
// ======================================================

async function getBybitDemoUsdtBalance() {
  if (BYBIT_BASE_URL !== "https://api-demo.bybit.com") {
    const error = new Error("BYBIT_DEMO_HOST_MISMATCH");
    error.code = "BYBIT_DEMO_HOST_MISMATCH";
    throw error;
  }

  // Fail closed: only proceed when the key is confirmed valid and Read-Only.
  const keyInfo = await getBybitDemoApiKeyInfo();

  if (!keyInfo.valid || keyInfo.readOnly !== true) {
    const error = new Error("READ_ONLY_API_KEY_REQUIRED");
    error.code = "READ_ONLY_API_KEY_REQUIRED";
    error.keyReadOnly = keyInfo.readOnly === true;
    throw error;
  }

  const params = new URLSearchParams({
    accountType: "UNIFIED",
    coin: "USDT"
  });
  const queryString = params.toString();
  const timestamp = String(Date.now());
  const preSign = timestamp + BYBIT_API_KEY + BYBIT_RECV_WINDOW + queryString;
  const signature = crypto
    .createHmac("sha256", BYBIT_API_SECRET)
    .update(preSign)
    .digest("hex");

  const response = await scheduleBybitRequest(() => fetchJSON(
    `${BYBIT_BASE_URL}/v5/account/wallet-balance?${queryString}`,
    {
      method: "GET",
      headers: {
        "X-BAPI-API-KEY": BYBIT_API_KEY,
        "X-BAPI-TIMESTAMP": timestamp,
        "X-BAPI-RECV-WINDOW": BYBIT_RECV_WINDOW,
        "X-BAPI-SIGN": signature
      }
    },
    BYBIT_TIMEOUT_MS
  ));

  if (!response || Number(response.retCode) !== 0 || !response.result) {
    const error = new Error("BYBIT_WALLET_BALANCE_QUERY_FAILED");
    error.code = "BYBIT_WALLET_BALANCE_QUERY_FAILED";
    error.bybitRetCode = Number.isFinite(Number(response?.retCode))
      ? Number(response.retCode)
      : null;
    throw error;
  }

  const account = Array.isArray(response.result.list)
    ? response.result.list.find(item => item?.accountType === "UNIFIED")
    : null;
  const usdt = Array.isArray(account?.coin)
    ? account.coin.find(item => item?.coin === "USDT")
    : null;

  if (!account || !usdt) {
    const error = new Error("BYBIT_USDT_BALANCE_NOT_RETURNED");
    error.code = "BYBIT_USDT_BALANCE_NOT_RETURNED";
    throw error;
  }

  const walletBalance = Number(usdt.walletBalance);
  const coinEquity = Number(usdt.equity);
  const accountEquity = Number(account.totalEquity);

  if (
    !Number.isFinite(walletBalance) ||
    !Number.isFinite(coinEquity) ||
    !Number.isFinite(accountEquity)
  ) {
    const error = new Error("BYBIT_USDT_BALANCE_INVALID_RESPONSE");
    error.code = "BYBIT_USDT_BALANCE_INVALID_RESPONSE";
    throw error;
  }

  return {
    accountType: "UNIFIED",
    coin: "USDT",
    walletBalance: String(walletBalance),
    coinEquity: String(coinEquity),
    totalAccountEquity: String(accountEquity),
    readOnly: true,
    endpoint: BYBIT_BASE_URL
  };
}

// ======================================================
// BYBIT ERROR HELPERS
// ======================================================

function isRateLimitError(error) {
  const message = String(error?.message || "");

  return (
    Number(error?.status) === 429 ||
    Number(error?.retCode) === 10006 ||
    message.includes("10006") ||
    message.includes("HTTP_429") ||
    message.includes("Too many visits") ||
    message.includes("Rate Limit")
  );
}

function isRetryableError(error) {
  const message = String(error?.message || "");

  const status = Number(error?.status);

  return (
    isRateLimitError(error) ||
    status === 408 ||
    status === 425 ||
    (status >= 500 && status <= 599) ||
    message.includes("REQUEST_TIMEOUT") ||
    message.includes("fetch failed") ||
    message.includes("ECONNRESET") ||
    message.includes("ECONNREFUSED") ||
    message.includes("ETIMEDOUT")
  );
}

function getRetryDelay(error, attempt) {
  if (error?.retryAfter) {
    const retrySeconds = Number(error.retryAfter);

    if (
      Number.isFinite(retrySeconds) &&
      retrySeconds > 0
    ) {
      return Math.max(
        1000,
        retrySeconds * 1000
      );
    }

    const retryDate = Date.parse(error.retryAfter);

    if (Number.isFinite(retryDate)) {
      return Math.max(
        1000,
        retryDate - now()
      );
    }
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

    try {
      return await task();

    } finally {
      nextBybitRequestAt =
        now() + BYBIT_MIN_REQUEST_GAP_MS;
    }
  });

  bybitQueue = request.catch(() => {});

  return request;
}

// ======================================================
// BYBIT PUBLIC API
// ======================================================

async function bybitPublicGET(
  endpoint,
  params = {}
) {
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

      if (
        !result ||
        result.retCode !== 0 ||
        !result.result
      ) {
        const error = new Error(
          `BYBIT_PUBLIC_ERROR_${result?.retCode}: ${
            result?.retMsg || "INVALID_RESULT"
          }`
        );

        error.retCode = result?.retCode;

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
// INSTRUMENT VALIDATION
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
// ======================================================

async function getInstrumentUniverse() {
  if (
    instrumentUniverseCache &&
    now() - instrumentUniverseCacheTime <
      INSTRUMENT_CACHE_MS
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
tickSizeRaw: String(price.tickSize || ""),

          qtyStep: safeNumber(lot.qtyStep),

          minOrderQty: safeNumber(lot.minOrderQty),

          maxMktOrderQty: safeNumber(
            lot.maxMktOrderQty
          ),

          maxOrderQty: safeNumber(
            lot.maxOrderQty
          ),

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

    return map;
  })();

  try {
    return await instrumentUniversePromise;

  } finally {
    instrumentUniversePromise = null;
  }
}

// ======================================================
// TOP 50 SYMBOLS BY TURNOVER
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

  for (const symbol of FIXED_SYMBOLS) {
    if (
      universe.has(symbol) &&
      !EXCLUDED_SYMBOLS.has(symbol) &&
      !selected.includes(symbol)
    ) {
      selected.push(symbol);
    }
  }

  for (const symbol of valid) {
    if (selected.length >= MAX_SCAN_SYMBOLS) break;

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
// CANDLE VALIDATION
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
// GET CLOSED KLINES
// ======================================================

async function getKlines(
  symbol,
  interval,
  limit = 200
) {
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

  const closed = candles.filter(candle =>
    Math.floor(candle.time / intervalMs) <
      currentBucket
  );

  if (closed.length < MIN_CLOSED_CANDLES) {
    throw new Error(
      `NOT_ENOUGH_CLOSED_CANDLES_${symbol}_${interval}`
    );
  }

  const last = closed.at(-1);

  const candleAge =
    now() - (last.time + intervalMs);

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
      .reduce((a, b) => a + b, 0) /
    period;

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
      Math.abs(current.high - previous.close),
      Math.abs(current.low - previous.close)
    );

    ranges.push(range);
  }

  if (ranges.length < period) return 0;

  let atr =
    ranges
      .slice(0, period)
      .reduce((a, b) => a + b, 0) /
    period;

  for (let i = period; i < ranges.length; i++) {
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

function findSwingHighs(
  candles,
  left = 2,
  right = 2
) {
  const result = [];

  if (
    !Array.isArray(candles) ||
    candles.length < left + right + 1
  ) {
    return result;
  }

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
      if (candles[i + j].high >= value) {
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

function findSwingLows(
  candles,
  left = 2,
  right = 2
) {
  const result = [];

  if (
    !Array.isArray(candles) ||
    candles.length < left + right + 1
  ) {
    return result;
  }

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
      if (candles[i + j].low <= value) {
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
// 15M STRUCTURE / BOS
// ======================================================

function analyzeStructure15M(candles) {
  if (!Array.isArray(candles) || candles.length < 60) {
    throw new Error("INSUFFICIENT_15M_CANDLES");
  }

  const swingsHigh = findSwingHighs(candles);
  const swingsLow = findSwingLows(candles);

  const lastHigh = swingsHigh.at(-1)?.price || 0;
  const lastLow = swingsLow.at(-1)?.price || 0;

  const previousHigh =
    swingsHigh.at(-2)?.price || lastHigh;

  const previousLow =
    swingsLow.at(-2)?.price || lastLow;

  // Exclude the latest 15M candle from range boundaries. Its own high/low
  // is not a pre-existing resistance/support level for the current entry.
  const recent = candles.slice(-41, -1);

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
const bosChecks = [];
  const lookback = Math.max(
    1,
    Math.floor(Number(BOS_LOOKBACK_CANDLES) || 4)
  );

  const startIndex = Math.max(
    1,
    candles.length - lookback
  );

  for (
    let i = startIndex;
    i < candles.length;
    i++
  ) {
    const breakoutCandle = candles[i];
    const previousCandle = candles[i - 1];

    const confirmedHigh =
      findConfirmedSwingBefore(
        candles,
        i,
        "HIGH"
      );

    const confirmedLow =
      findConfirmedSwingBefore(
        candles,
        i,
        "LOW"
      );

    bosChecks.push({
      candleIndex: i,
      candleTime: breakoutCandle.time,

      previousClose: previousCandle.close,
      breakoutClose: breakoutCandle.close,

      confirmedHigh: confirmedHigh
        ? {
            price: confirmedHigh.price,
            index: confirmedHigh.index
          }
        : null,

      confirmedLow: confirmedLow
        ? {
            price: confirmedLow.price,
            index: confirmedLow.index
          }
        : null,

      bullishBreak: Boolean(
        confirmedHigh &&
        previousCandle.close <= confirmedHigh.price &&
        breakoutCandle.close > confirmedHigh.price
      ),

      bearishBreak: Boolean(
        confirmedLow &&
        previousCandle.close >= confirmedLow.price &&
        breakoutCandle.close < confirmedLow.price
      )
    });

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

  const currentClose = candles.at(-1).close;

  if (
    bullishBOS &&
    currentClose <= bosLevel
  ) {
    bullishBOS = false;
  }

  if (
    bearishBOS &&
    currentClose >= bosLevel
  ) {
    bearishBOS = false;
  }

  if (!bullishBOS && !bearishBOS) {
    bosLevel = 0;
    bosTime = null;
    bosSwingTime = null;
    bosAgeCandles = null;
  }

  let structure = "NEUTRAL";

  if (bullishBOS) {
    structure = "BULLISH_BOS";

  } else if (bearishBOS) {
    structure = "BEARISH_BOS";
  }

  return {
    price: currentClose,

    structure,

    bullishBOS,
    bearishBOS,

    support,
    resistance,

    lastHigh,
    lastLow,

    previousHigh,
    previousLow,

    swingHighLevels: swingsHigh
      .filter(s => s.index >= candles.length - 40)
      .map(s => s.price),

    swingLowLevels: swingsLow
      .filter(s => s.index >= candles.length - 40)
      .map(s => s.price),

    bosLevel,
bosTime,
bosSwingTime,
bosAgeCandles,
bosChecks,
candleTime: candles.at(-1).time
  };
}

// ======================================================
// 5M ENTRY
// ======================================================


function analyzeEntry5M(candles, trend) {
  if (
    !Array.isArray(candles) ||
    candles.length < 20
  ) {
    throw new Error("INSUFFICIENT_5M_CANDLES");
  }

  const d = stats.diagnostics;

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

  const bullishPullback =
    last.close > last.open &&
    last.close > previous.close &&
    last.low <= previous.low &&
    last.close > (last.high + last.low) / 2;

  const bearishPullback =
    last.close < last.open &&
    last.close < previous.close &&
    last.high >= previous.high &&
    last.close < (last.high + last.low) / 2;

  // Raw pattern diagnostics
  if (bullishCandle) {
    d.bullishCandleTrue++;
  }

  if (bearishCandle) {
    d.bearishCandleTrue++;
  }

  if (bullishPullback) {
    d.bullishPullbackTrue++;
  }

  if (bearishPullback) {
    d.bearishPullbackTrue++;
  }

  let side = "WAIT";
  let entryType = "NONE";

  if (trend === "BULLISH") {

    const breakoutRSI =
      rsi >= 50 && rsi <= 70;

    const pullbackRSI =
      rsi >= 45 && rsi <= 70;

    if (
      bullishCandle &&
      breakoutRSI
    ) {
      side = "BUY";
      entryType = "BREAKOUT";

    } else if (
      bullishPullback &&
      pullbackRSI
    ) {
      side = "BUY";
      entryType = "PULLBACK";
    }

    if (side === "BUY") {
      if (entryType === "BREAKOUT") {
        d.buyBreakoutEntries++;
      } else {
        d.buyPullbackEntries++;
      }

    } else if (
      bullishCandle ||
      bullishPullback
    ) {
      d.rsiRejected++;

    } else {
      d.candlePatternRejected++;
    }

  } else if (trend === "BEARISH") {

    const breakoutRSI =
      rsi >= 30 && rsi <= 50;

    const pullbackRSI =
      rsi >= 30 && rsi <= 55;

    if (
      bearishCandle &&
      breakoutRSI
    ) {
      side = "SELL";
      entryType = "BREAKOUT";

    } else if (
      bearishPullback &&
      pullbackRSI
    ) {
      side = "SELL";
      entryType = "PULLBACK";
    }

    if (side === "SELL") {
      if (entryType === "BREAKOUT") {
        d.sellBreakoutEntries++;
      } else {
        d.sellPullbackEntries++;
      }

    } else if (
      bearishCandle ||
      bearishPullback
    ) {
      d.rsiRejected++;

    } else {
      d.candlePatternRejected++;
    }
  }

  return {
    side,
    entryType,
    rsi,
    atr,
    bullishCandle,
    bearishCandle,
    bullishPullback,
    bearishPullback,
    entry: last.close,
    candleTime: last.time
  };
}

// ======================================================
// MARKET ROOM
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
    !isValidPrice(entry) ||
    !Number.isFinite(atr) ||
    atr <= 0 ||
    !levels?.valid ||
    !structure
  ) {
    return {
      valid: false,
      reason: "INVALID_MARKET_ROOM_INPUT"
    };
  }

  const referenceEntry = Number(levels.entry);

  const riskDistance = Math.abs(
    Number(levels.entry) - Number(levels.sl)
  );

  if (
    !isValidPrice(referenceEntry) ||
    !Number.isFinite(riskDistance) ||
    riskDistance <= 0
  ) {
    return {
      valid: false,
      reason: "INVALID_RISK_DISTANCE"
    };
  }

  const highs = Array.isArray(structure.swingHighLevels)
    ? structure.swingHighLevels
        .map(Number)
        .filter(isValidPrice)
    : [];

  const lows = Array.isArray(structure.swingLowLevels)
    ? structure.swingLowLevels
        .map(Number)
        .filter(isValidPrice)
    : [];

  if (side === "BUY") {
    const overhead = highs
      .filter(price => price > referenceEntry)
      .sort((a, b) => a - b);

    let nearestResistance = overhead[0] || 0;

    let resistanceSource = "CONFIRMED_SWING";

    if (
      nearestResistance <= 0 &&
      isValidPrice(structure.resistance) &&
      structure.resistance > referenceEntry
    ) {
      nearestResistance = structure.resistance;
      resistanceSource = "RECENT_RANGE";
    }

    if (nearestResistance > 0) {
      const room = nearestResistance - referenceEntry;

      const roomR = room / riskDistance;

      if (
        !Number.isFinite(roomR) ||
        roomR < MIN_ROOM_TO_LEVEL_R
      ) {
        return {
          valid: false,
          reason: "BUY_TOO_CLOSE_TO_RESISTANCE",
          nearestResistance,
          nearestSupport: null,
          resistanceSource,
          room: round(room),
          roomR: round(roomR, 3)
        };
      }

      return {
        valid: true,
        nearestResistance,
        nearestSupport: null,
        resistanceSource,
        room: round(room),
        roomR: round(roomR, 3),
        noNearbyResistance: false
      };
    }

    return {
      valid: true,
      nearestResistance: null,
      nearestSupport: null,
      resistanceSource: null,
      room: null,
      roomR: null,
      noNearbyResistance: true,
      roomStatus: "NO_CONFIRMED_RESISTANCE"
    };
  }

  const below = lows
    .filter(price => price < referenceEntry)
    .sort((a, b) => b - a);

  let nearestSupport = below[0] || 0;

  let supportSource = "CONFIRMED_SWING";

  if (
    nearestSupport <= 0 &&
    isValidPrice(structure.support) &&
    structure.support < referenceEntry
  ) {
    nearestSupport = structure.support;
    supportSource = "RECENT_RANGE";
  }

  if (nearestSupport > 0) {
    const room = referenceEntry - nearestSupport;

    const roomR = room / riskDistance;

    if (
      !Number.isFinite(roomR) ||
      roomR < MIN_ROOM_TO_LEVEL_R
    ) {
      return {
        valid: false,
        reason: "SELL_TOO_CLOSE_TO_SUPPORT",
        nearestSupport,
        nearestResistance: null,
        supportSource,
        room: round(room),
        roomR: round(roomR, 3)
      };
    }

    return {
      valid: true,
      nearestSupport,
      nearestResistance: null,
      supportSource,
      room: round(room),
      roomR: round(roomR, 3),
      noNearbySupport: false
    };
  }

  return {
    valid: true,
    nearestResistance: null,
    nearestSupport: null,
    supportSource: null,
    room: null,
    roomR: null,
    noNearbySupport: true,
    roomStatus: "NO_CONFIRMED_SUPPORT"
  };
}

// ======================================================
// PRICE ROUNDING — SCIENTIFIC NOTATION SAFE
// ======================================================

function getTickDecimals(tick) {
  const text = String(tick).trim().toLowerCase();

  if (!text || !Number.isFinite(Number(text))) {
    return 0;
  }

  const [mantissa, exponentText] = text.split("e");

  const mantissaDecimals = mantissa.includes(".")
    ? mantissa.split(".")[1].length
    : 0;

  const exponent = exponentText
    ? Number(exponentText)
    : 0;

  if (!Number.isFinite(exponent)) return 0;

  return Math.max(
    0,
    Math.min(12, mantissaDecimals - exponent)
  );
}

function roundPriceToTick(
  value,
  tick,
  mode = "nearest",
  rawTick = null
) {
  const price = Number(value);
  const tickNumber = Number(tick);

  if (
    !Number.isFinite(price) ||
    !Number.isFinite(tickNumber) ||
    tickNumber <= 0 ||
    price <= 0
  ) {
    return 0;
  }

  const units = price / tickNumber;

  if (!Number.isFinite(units)) return 0;

  // خطای ممیز شناور متناسب با اندازه عدد
  const epsilon =
    Number.EPSILON *
    Math.max(1, Math.abs(units)) *
    4;

  let roundedUnits;

  if (mode === "floor") {
    roundedUnits = Math.floor(units + epsilon);

  } else if (mode === "ceil") {
    roundedUnits = Math.ceil(units - epsilon);

  } else {
    roundedUnits = Math.round(units);
  }

  const result = roundedUnits * tickNumber;

  if (!Number.isFinite(result) || result <= 0) {
    return 0;
  }

  const decimals = getTickDecimals(
    rawTick || tickNumber
  );

  return Number(result.toFixed(decimals));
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

  const tick = Number(instrument?.tickSize || 0);
const rawTick = instrument?.tickSizeRaw || String(tick);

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
  "nearest",
  rawTick
);

const slRounded = roundPriceToTick(
  sl,
  tick,
  side === "BUY" ? "floor" : "ceil",
  rawTick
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

  const tpMode = side === "BUY" ? "ceil" : "floor";

  const tp1 = roundPriceToTick(
  tp1Raw,
  tick,
  tpMode,
  rawTick
);

const tp2 = roundPriceToTick(
  tp2Raw,
  tick,
  tpMode,
  rawTick
);

const tp3 = roundPriceToTick(
  tp3Raw,
  tick,
  tpMode,
  rawTick
);

  const levels = {
    entry: entryRounded,
    sl: slRounded,
    tp1,
    tp2,
    tp3,
    riskDistance: round(riskDistance),
    riskATR: round(riskDistance / atr, 3),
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
// ANALYZE ONE SYMBOL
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
      throw new Error(`EXCLUDED_SYMBOL_${symbol}`);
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

    const levels = technicalCondition
      ? calculateTradeLevels({
          side,
          entry: entry.entry,
          atr: entry.atr,
          structure,
          instrument
        })
      : {
          valid: false,
          reason: "NO_VALID_ENTRY"
        };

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
            levels.entry,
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
      d.marketRoomRejected++;
    }

    const technicalReady =
      technicalCondition &&
      levels.valid === true &&
      marketRoom.valid === true;

    if (technicalReady) {
      d.technicalReady++;

    } else if (isValidSide(side)) {
      d.technicalRejected++;
    }

    let rejectionReason = null;

    if (!isValidSide(side)) {
      rejectionReason = "NO_VALID_ENTRY";
      d.noValidEntry++;

    } else if (!trendMatches) {
      rejectionReason = "TREND_MISMATCH";
      d.trendMismatch++;

    } else if (!structureMatches) {
      rejectionReason = "BOS_NOT_CONFIRMED";
      d.bosNotConfirmed++;

    } else if (!(entry.atr > 0)) {
      rejectionReason = "INVALID_ATR";
      d.invalidAtr++;

    } else if (!levels.valid) {
      rejectionReason =
        levels.reason || "INVALID_LEVELS";

      d.invalidLevelsReason++;

    } else if (!marketRoom.valid) {
      rejectionReason = marketRoom.reason;
    }

    // Per-symbol entry diagnostics — READ ONLY
    if (isValidSide(side)) {
      d.entryDiagnostics.push({
        symbol,

        side,
        entryType: entry.entryType,
        entryPrice: entry.entry,
        rsi: entry.rsi,

        trend: trend.trend,
        trendMatches,

        structure: structure.structure,
        bullishBOS: structure.bullishBOS,
        bearishBOS: structure.bearishBOS,
        structureMatches,

        bosLevel: structure.bosLevel,
        bosAgeCandles: structure.bosAgeCandles,
       bosChecks: structure.bosChecks,
        current15mClose: structure.price,

        rejectionReason
      });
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
  if (
    typeof content !== "string" ||
    !content.trim()
  ) {
    throw new Error("EMPTY_AI_RESPONSE");
  }

  let text = content.trim();

  text = text
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  try {
    const parsed = JSON.parse(text);

    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed)
    ) {
      return parsed;
    }
  } catch {}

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
    const parsed = JSON.parse(jsonText);

    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed)
    ) {
      throw new Error("INVALID_AI_OBJECT");
    }

    return parsed;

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

          max_completion_tokens: 1000,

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
If evidence is unclear, choose WAIT.

STRICT RULES:

1. Never approve a trade if technical conditions are incomplete.

2. Never approve a trade if stop loss or take profit levels are invalid.

3. Never approve a trade if risk distance is below 0.8 ATR or above 2.5 ATR.

4. Never approve a trade if market room is less than 1.5R.

5. Do not interpret null market room as zero market room.

6. If market room is null, it means no confirmed nearby support or resistance level was found in the supplied data.

7. When market room is null, do not automatically reject the trade only for that reason. Evaluate the remaining technical evidence conservatively.

8. If market room is a valid number, strictly enforce the 1.5R minimum.

9. Never approve a trade against the 1H trend.

10. If evidence is insufficient or contradictory, return WAIT.

Return exactly one JSON object.

Required format:
{
  "decision": "BUY",
  "confidence": 80,
  "reason": "Short explanation"
}

Decision must be BUY, SELL, or WAIT.
Confidence must be an integer from 0 to 100.
If uncertain, return WAIT with low confidence.
`
            },

            {
              role: "user",
              content: String(prompt || "")
            }
          ]
        })
      },
      AI_TIMEOUT_MS
    );

    const choice = response?.choices?.[0];

    const message = choice?.message;

    const content = message?.content;

    if (
      typeof content !== "string" ||
      !content.trim()
    ) {
      console.error(
        "AI EMPTY RESPONSE DETAILS:",
        {
          model: response?.model || GROQ_MODEL,

          finishReason:
            choice?.finish_reason || null,

          messageKeys: message
            ? Object.keys(message)
            : [],

          usage: response?.usage || null
        }
      );

      throw new Error("EMPTY_AI_RESPONSE");
    }

    const parsed = extractAIJSON(content);

    const decision = String(
      parsed.decision || "WAIT"
    )
      .trim()
      .toUpperCase();

    if (!["BUY", "SELL", "WAIT"].includes(decision)) {
      throw new Error("INVALID_AI_DECISION");
    }

    // confidence باید عدد صحیح واقعی باشد.
    // null، رشته خالی و boolean نباید به عدد تبدیل شوند.

    if (
      typeof parsed.confidence !== "number" ||
      !Number.isFinite(parsed.confidence) ||
      !Number.isInteger(parsed.confidence) ||
      parsed.confidence < 0 ||
      parsed.confidence > 100
    ) {
      throw new Error("INVALID_AI_CONFIDENCE");
    }

    const confidence = parsed.confidence;

    return {
      ok: true,
      decision,
      confidence,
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

    bosLevel:
      analysis.structureData?.bosLevel,

    bosAgeCandles:
      analysis.structureData?.bosAgeCandles,

    rsi5M:
      analysis.entryData?.rsi,

    atr5M:
      analysis.entryData?.atr,

    entry:
      analysis.levels?.entry,

    stopLoss:
      analysis.levels?.sl,

    takeProfit1:
      analysis.levels?.tp1,

    takeProfit2:
      analysis.levels?.tp2,

    takeProfit3:
      analysis.levels?.tp3,

    riskATR:
      analysis.levels?.riskATR,

    marketRoom:
      analysis.marketRoom,

    technicalReady:
      analysis.technicalReady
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

function reviewPro(analysis, ai) {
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

  if (!ai || !ai.ok) {
    stats.diagnostics.proRejected++;

    return {
      status: "AI_UNAVAILABLE",
      decision: "WAIT",
      confidence: 0,
      reason: ai?.error || "AI_UNAVAILABLE",
      approved: false
    };
  }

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

function reviewIdea(analysis, ai) {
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

  if (!ai || !ai.ok) {
    stats.diagnostics.aiIdeaRejected++;

    return {
      status: "AI_UNAVAILABLE",
      decision: "WAIT",
      confidence: 0,
      tradable: false,
      reason: ai?.error || "AI_UNAVAILABLE"
    };
  }

  const matchingSide = ai.decision === analysis.side;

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
// PUSH NOTIFICATIONS
// ======================================================

const VAPID_PUBLIC_KEY =
  process.env.VAPID_PUBLIC_KEY || "";

const VAPID_PRIVATE_KEY =
  process.env.VAPID_PRIVATE_KEY || "";

let vapidConfigured = false;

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

    vapidConfigured = true;

  } catch (error) {
    console.error("VAPID ERROR:", error.message);
  }
}

// ======================================================
// SEND PUSH — VALIDATE AGAIN BEFORE OUTBOUND REQUEST
// ======================================================

async function sendPush(subscription, payload) {
  if (!vapidConfigured) {
    return false;
  }

  if (!isValidPushSubscription(subscription)) {
    console.warn("INVALID PUSH SUBSCRIPTION REJECTED");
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

    if (
      error.statusCode === 404 ||
      error.statusCode === 410
    ) {
      subscriptions = subscriptions.filter(
        s => s.endpoint !== subscription.endpoint
      );

      try {
        await deleteSubscription(subscription.endpoint);
      } catch (dbError) {
        databaseReady = false;
        databaseError = dbError.message;
        console.error("NEON SUBSCRIPTION DELETE ERROR:", dbError.message);
      }
    }

    return false;
  }
}
// ======================================================
// NOTIFY PRO SIGNAL
// PER-SUBSCRIPTION DEDUPLICATION
// ======================================================

async function notifyProSignal(signal) {
  if (!vapidConfigured || subscriptions.length === 0) {
    return {
      sent: 0,
      skipped: true,
      failed: 0
    };
  }

  const candleTime =
    signal.candleTimes?.m5 ||
    signal.entryData?.candleTime ||
    signal.updatedAt;

  const notificationKey = [
    signal.symbol,
    signal.side,
    candleTime
  ].join("|");

  // سازگاری با تاریخچه نسخه قبلی:
  // کلیدهای قدیمی global همچنان ارسال مجدد نمی‌شوند.
  if (pushNotified.includes(notificationKey)) {
    return {
      sent: 0,
      skipped: true,
      failed: 0,
      reason: "LEGACY_DUPLICATE_SIGNAL"
    };
  }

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

  let sent = 0;
  let skipped = 0;
  let failed = 0;

  for (const subscription of [...subscriptions]) {
    const endpoint = subscription?.endpoint;

    if (
      typeof endpoint !== "string" ||
      !endpoint
    ) {
      failed++;
      continue;
    }

    const endpointHash = crypto
      .createHash("sha256")
      .update(endpoint)
      .digest("hex");

    const subscriptionNotificationKey =
      `${notificationKey}|${endpointHash}`;

    // فقط دستگاهی که قبلاً اعلان را دریافت کرده رد می‌شود.
    if (
      pushNotified.includes(
        subscriptionNotificationKey
      )
    ) {
      skipped++;
      continue;
    }

    const ok = await sendPush(
      subscription,
      payload
    );

    if (ok) {
      sent++;

      // ثبت فوری موفقیت هر دستگاه
      pushNotified.push(
        subscriptionNotificationKey
      );

      if (pushNotified.length > MAX_PUSH_HISTORY) {
        pushNotified = pushNotified.slice(
          -MAX_PUSH_HISTORY
        );
      }

      try {
        await persistPushNotification(subscriptionNotificationKey);
      } catch (dbError) {
        databaseReady = false;
        databaseError = dbError.message;
        console.error("NEON PUSH HISTORY ERROR:", dbError.message);
      }

    } else {
      failed++;
    }
  }

  return {
    sent,
    skipped,
    failed,
    total: subscriptions.length
  };
}

// ======================================================
// SCAN ONE SYMBOL
// ONE AI REQUEST FOR BOTH ENGINES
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

  stats.diagnostics.aiCalls++;

  const ai = await callAI(
    buildAIPrompt(analysis)
  );

  if (ai.ok) {
    stats.diagnostics.aiSuccess++;
  }

  const pro = reviewPro(analysis, ai);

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
  }

  const idea = reviewIdea(analysis, ai);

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
  }

  return result;
}

// ======================================================
// RESET DIAGNOSTICS
// ======================================================

function resetDiagnostics() {
  stats.diagnostics = createDiagnostics();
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

  if (shuttingDown) {
    return {
      ok: false,
      status: "SERVER_SHUTTING_DOWN"
    };
  }

  isScanning = true;

  const startedAt = now();

  scanStartedAt = new Date(startedAt).toISOString();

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

    console.log("SYMBOLS SELECTED:", symbols.length);

    if (symbols.length === 0) {
      throw new Error("NO_SYMBOLS_AVAILABLE_FOR_SCAN");
    }

    for (const symbol of symbols) {
      if (shuttingDown) break;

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

    // اسکن نیمه‌کاره نباید اسکن موفق محسوب شود.

    if (
      shuttingDown ||
      scanCompletedSymbols !== scanTotalSymbols
    ) {
      lastScanError = "SCAN_INTERRUPTED_BY_SHUTDOWN";

      scanDurationMs = now() - startedAt;

      console.warn(
        "SCAN INTERRUPTED:",
        scanCompletedSymbols,
        "/",
        scanTotalSymbols
      );

      return {
        ok: false,
        status: "SCAN_INTERRUPTED_BY_SHUTDOWN",

        symbolsScanned: scanCompletedSymbols,

        totalSymbols: scanTotalSymbols,

        durationMs: scanDurationMs
      };
    }

    stats.scans++;

    lastScanTime = new Date().toISOString();

    lastScanError = null;

    scanDurationMs = now() - startedAt;

    console.log("SCAN COMPLETED:", scanDurationMs, "ms");

    console.log(
      "TECHNICAL READY:",
      stats.diagnostics.technicalReady
    );

    console.log("PRO SIGNALS:", proSignals.length);

    console.log("AI IDEAS:", aiIdeas.length);

    try {
      await persistScanHistory();
      databaseReady = true;
      databaseError = null;
    } catch (dbError) {
      databaseReady = false;
      databaseError = dbError.message;
      console.error("NEON SCAN HISTORY SAVE ERROR:", dbError.message);
    }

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

    console.error("SCAN ERROR:", error.message);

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
// AUTO SCAN TIMER — 60 SECONDS AFTER SCAN COMPLETION
// ======================================================

function scheduleNextScan() {
  if (shuttingDown) return;

  if (scanTimer) {
    clearTimeout(scanTimer);
    scanTimer = null;
  }

  // Wait a full 60 seconds after the previous scan completes.
  const delay = SCAN_INTERVAL_MS;

  nextScheduledScanAt =
    new Date(now() + delay).toISOString();

  console.log(
    "NEXT SCAN IN:",
    Math.round(delay / 1000),
    "SECONDS"
  );

  scanTimer = setTimeout(async () => {
    try {
      if (!isScanning && !shuttingDown) {
        await runScan();
      }

    } catch (error) {
      console.error(
        "SCHEDULED SCAN ERROR:",
        error.message
      );

    } finally {
      scheduleNextScan();
    }

  }, delay);
}

// ======================================================
// START SCANNER
// ======================================================

async function startScanner() {
  if (scanTimer) {
    clearTimeout(scanTimer);
    scanTimer = null;
  }

  if (shuttingDown) return;

  console.log(
    "SCANNER STARTED — TARGET 60 SECOND START INTERVAL"
  );

  try {
    await runScan();

  } catch (error) {
    console.error("INITIAL SCAN ERROR:", error.message);

  } finally {
    scheduleNextScan();
  }
}

// ======================================================
// HOME
// ======================================================

app.get("/", (req, res) => {
  res.json({
    name: "FAROGH TRADER PRO",

    version: "STABLE FINAL",

    status: "ONLINE",

    market: "Bybit USDT Linear",

    dataMode: "PUBLIC MARKET DATA",

    demoEndpoint: BYBIT_BASE_URL,

    autoTrading: false,

    demoTrading: false,

    scanInterval: 60,

    excludedSymbols: EXCLUDED_SYMBOLS.size
  });
});

// ======================================================
// API STATUS
// ======================================================

app.get("/api/status", (req, res) => {
  try {
    const currentProSignals = proSignals.length;

    const currentAiIdeas = aiIdeas.length;

    const scanElapsed = isScanning
      ? now() - (
          scanStartedAt
            ? new Date(scanStartedAt).getTime()
            : now()
        )
      : scanDurationMs;

    res.json({
      ok: true,

      online: true,

      status: isScanning
        ? "SCANNING"
        : "ONLINE",

      version: "STABLE FINAL",

      scanCount: stats.scans || 0,

      lastScan: lastScanTime || null,

      lastScanTime: lastScanTime || null,

      scanDurationMs: scanElapsed,

      symbols: scanTotalSymbols || 0,

      watchSignals:
        signals.filter(signal => signal.pro?.approved !== true).length,

      tradableSignals: currentProSignals,

      specialSignals: currentAiIdeas,

      currentProSignals,

      currentAiIdeas,

      totalProSignals: stats.proSignals || 0,

      totalAiIdeas: stats.aiIdeas || 0,

      aiConfigured: Boolean(GROQ_API_KEY),

      aiModel: GROQ_MODEL,

      aiApproved: stats.diagnostics.proApproved,

      aiRejected: stats.diagnostics.proRejected,

      aiCallsThisScan: stats.diagnostics.aiCalls,

      aiIdeaSignals: currentAiIdeas,

      aiUnavailable: stats.diagnostics.aiErrors,

      scanProgress: {
        startedAt: scanStartedAt,

        completedSymbols: scanCompletedSymbols,

        totalSymbols: scanTotalSymbols,

        percentage:
          scanTotalSymbols > 0
            ? round(
                (
                  scanCompletedSymbols /
                  scanTotalSymbols
                ) * 100,
                2
              )
            : 0,

        durationMs: scanElapsed
      },

      nextScheduledScanAt,

      lastScanError,

      autoTrading: false,

      demoTrading: false,

      capital: TOTAL_CAPITAL,

      engines: ENGINES,

      stats,

      filters: {
        excludedSymbols: EXCLUDED_SYMBOLS.size,

        minRiskATR: MIN_RISK_ATR,

        maxRiskATR: MAX_RISK_ATR,

        minRoomToLevelR: MIN_ROOM_TO_LEVEL_R,

        minAIConfidence: MIN_AI_CONFIDENCE,

        bosLookbackCandles: BOS_LOOKBACK_CANDLES,

        bosMaxSwingAge: BOS_MAX_SWING_AGE
      },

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

      pushConfigured: vapidConfigured,

      subscriptions: subscriptions.length,

      push: {
        configured: vapidConfigured,

        subscriptions: subscriptions.length,

        notifiedHistory: pushNotified.length
      },

      persistence: {
        provider: "NEON_POSTGRESQL",
        ready: databaseReady,
        error: databaseError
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

    signals,

    proSignals,

    aiIdeas,

    currentProSignals: proSignals.length,

    currentAiIdeas: aiIdeas.length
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

app.get("/api/scan", scanRateLimit, async (req, res) => {
  try {
    if (isScanning) {
      return res.status(409).json({
        ok: false,
        status: "SCAN_ALREADY_RUNNING"
      });
    }

    const result = await runScan();

    if (
      result.status === "SCAN_ALREADY_RUNNING"
    ) {
      return res.status(409).json(result);
    }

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

app.get("/api/vapid", (req, res) => {
  res.json({
    publicKey: VAPID_PUBLIC_KEY
  });
});

// ======================================================
// PUSH SUBSCRIPTION VALIDATION — SSRF PROTECTION
// ======================================================

function isAllowedPushHost(hostname) {
  const host = String(hostname || "").toLowerCase();

  const exactHosts = new Set([
    "fcm.googleapis.com",
    "updates.push.services.mozilla.com",
    "web.push.apple.com"
  ]);

  if (exactHosts.has(host)) {
    return true;
  }

  // Windows Push: فقط دامنه معتبر و زیردامنه‌های آن
  const windowsHost = "notify.windows.com";

  if (
    host === windowsHost ||
    host.endsWith("." + windowsHost)
  ) {
    return true;
  }

  return false;
}

function isValidPushSubscription(subscription) {
  if (
    !subscription ||
    typeof subscription !== "object" ||
    Array.isArray(subscription)
  ) {
    return false;
  }

  if (
    typeof subscription.endpoint !== "string" ||
    subscription.endpoint.length < 10 ||
    subscription.endpoint.length > 4096
  ) {
    return false;
  }

  try {
    const endpointURL = new URL(subscription.endpoint);

    if (endpointURL.protocol !== "https:") {
      return false;
    }

    if (
      endpointURL.username ||
      endpointURL.password ||
      endpointURL.port ||
      endpointURL.hash ||
      endpointURL.search
    ) {
      return false;
    }

    if (!isAllowedPushHost(endpointURL.hostname)) {
      return false;
    }

    if (
      !endpointURL.pathname ||
      endpointURL.pathname === "/"
    ) {
      return false;
    }

  } catch {
    return false;
  }

  if (
    !subscription.keys ||
    typeof subscription.keys !== "object" ||
    Array.isArray(subscription.keys)
  ) {
    return false;
  }

  if (
    typeof subscription.keys.p256dh !== "string" ||
    subscription.keys.p256dh.length < 20 ||
    subscription.keys.p256dh.length > 512
  ) {
    return false;
  }

  if (
    typeof subscription.keys.auth !== "string" ||
    subscription.keys.auth.length < 10 ||
    subscription.keys.auth.length > 256
  ) {
    return false;
  }

  return true;
}
// ======================================================
// SUBSCRIPTION
// ======================================================

app.post("/api/subscribe", subscribeRateLimit, async (req, res) => {
  const subscription = req.body;

  if (!isValidPushSubscription(subscription)) {
    return res.status(400).json({
      ok: false,
      error: "INVALID_SUBSCRIPTION"
    });
  }

  const index = subscriptions.findIndex(
    s => s.endpoint === subscription.endpoint
  );

  if (index < 0 && subscriptions.length >= 200) {
    return res.status(429).json({
      ok: false,
      error: "SUBSCRIPTION_LIMIT_REACHED",
      maximum: 200
    });
  }

  try {
    await upsertSubscription(subscription);

    if (index >= 0) {
      subscriptions[index] = subscription;
    } else {
      subscriptions.push(subscription);
    }

    databaseReady = true;
    databaseError = null;

    return res.json({
      ok: true,
      subscribed: true,
      total: subscriptions.length,
      persisted: true
    });
  } catch (error) {
    databaseReady = false;
    databaseError = error.message;
    console.error("NEON SUBSCRIBE ERROR:", error.message);
    return res.status(503).json({
      ok: false,
      error: "SUBSCRIPTION_STORAGE_UNAVAILABLE",
      persisted: false
    });
  }
});
// ======================================================
// REMOVE PUSH SUBSCRIPTION
// ======================================================

app.post("/api/unsubscribe", unsubscribeRateLimit, async (req, res) => {
  const endpoint = req.body?.endpoint;

  if (
    typeof endpoint !== "string" ||
    endpoint.length < 10 ||
    endpoint.length > 4096
  ) {
    return res.status(400).json({
      ok: false,
      error: "ENDPOINT_REQUIRED"
    });
  }

  try {
    const before = subscriptions.length;
    await deleteSubscription(endpoint);

    subscriptions = subscriptions.filter(
      s => s.endpoint !== endpoint
    );

    databaseReady = true;
    databaseError = null;

    return res.json({
      ok: true,
      removed: subscriptions.length < before,
      total: subscriptions.length
    });
  } catch (error) {
    databaseReady = false;
    databaseError = error.message;
    console.error("NEON UNSUBSCRIBE ERROR:", error.message);
    return res.status(503).json({
      ok: false,
      error: "SUBSCRIPTION_STORAGE_UNAVAILABLE"
    });
  }
});

// ======================================================
// TEST PUSH
// ======================================================

app.post("/api/test-push", testPushRateLimit, async (req, res) => {
  if (!vapidConfigured) {
    return res.status(503).json({
      ok: false,
      error: "PUSH_NOT_CONFIGURED",
      sent: 0,
      total: subscriptions.length
    });
  }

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
    ok: sent > 0,
    sent,
    total: subscriptions.length
  });
});

// ======================================================
// DEMO POSITION MODE — READ-ONLY VERIFICATION ONLY
// Does not switch modes, place orders, or modify positions.
// ======================================================

const demoPositionModeRateLimit = rateLimit({
  keyPrefix: "demo-position-mode",
  windowMs: 60 * 1000,
  maxRequests: 1
});

async function getBybitDemoPositionMode(symbol) {
  if (BYBIT_BASE_URL !== "https://api-demo.bybit.com") {
    const error = new Error("BYBIT_DEMO_HOST_MISMATCH");
    error.code = "BYBIT_DEMO_HOST_MISMATCH";
    throw error;
  }

  const keyInfo = await getBybitDemoApiKeyInfo();
  if (!keyInfo.valid || keyInfo.readOnly !== true) {
    const error = new Error("READ_ONLY_API_KEY_REQUIRED");
    error.code = "READ_ONLY_API_KEY_REQUIRED";
    error.keyReadOnly = keyInfo.readOnly === true;
    throw error;
  }

  const params = new URLSearchParams({
    category: "linear",
    symbol
  });
  const queryString = params.toString();
  const timestamp = String(Date.now());
  const preSign = timestamp + BYBIT_API_KEY + BYBIT_RECV_WINDOW + queryString;
  const signature = crypto
    .createHmac("sha256", BYBIT_API_SECRET)
    .update(preSign)
    .digest("hex");

  const response = await scheduleBybitRequest(() => fetchJSON(
    `${BYBIT_BASE_URL}/v5/position/list?${queryString}`,
    {
      method: "GET",
      headers: {
        "X-BAPI-API-KEY": BYBIT_API_KEY,
        "X-BAPI-TIMESTAMP": timestamp,
        "X-BAPI-RECV-WINDOW": BYBIT_RECV_WINDOW,
        "X-BAPI-SIGN": signature
      }
    },
    BYBIT_TIMEOUT_MS
  ));

  if (!response || Number(response.retCode) !== 0 || !response.result) {
    const error = new Error("BYBIT_POSITION_MODE_QUERY_FAILED");
    error.code = "BYBIT_POSITION_MODE_QUERY_FAILED";
    error.bybitRetCode = Number.isFinite(Number(response?.retCode))
      ? Number(response.retCode)
      : null;
    throw error;
  }

  const positions = Array.isArray(response.result.list)
    ? response.result.list
    : null;

  if (!positions) {
    const error = new Error("BYBIT_POSITION_LIST_INVALID");
    error.code = "BYBIT_POSITION_LIST_INVALID";
    throw error;
  }

  const positionIdxs = [...new Set(
    positions
      .map(position => Number(position?.positionIdx))
      .filter(index => Number.isInteger(index) && [0, 1, 2].includes(index))
  )].sort((a, b) => a - b);

  let positionMode = "UNKNOWN";
  const hasHedgeIndex = positionIdxs.includes(1) || positionIdxs.includes(2);

  // Either 1 or 2 independently identifies a Hedge-side position.
  // Requiring both would incorrectly return UNKNOWN when only one side is present.
  if (hasHedgeIndex && !positionIdxs.includes(0)) {
    positionMode = "HEDGE";
  } else if (positionIdxs.includes(0) && !hasHedgeIndex) {
    positionMode = "ONE_WAY";
  }

  return {
    symbol,
    category: "linear",
    positionMode,
    positionIdxs,
    positionsReturned: positions.length,
    endpoint: BYBIT_BASE_URL
  };
}

app.get("/api/demo-position-mode", demoPositionModeRateLimit, requireAdminApiAuth, async (req, res) => {
  const symbol = String(req.query.symbol || "BTCUSDT").toUpperCase();

  if (!/^[A-Z0-9]{2,30}USDT$/.test(symbol)) {
    return res.status(400).json({
      ok: false,
      error: "INVALID_LINEAR_USDT_SYMBOL",
      demoTrading: false,
      autoTrading: false,
      orderExecution: "DISABLED"
    });
  }

  try {
    const result = await getBybitDemoPositionMode(symbol);
    return res.json({
      ok: true,
      connection: "CONNECTED_TO_BYBIT_DEMO",
      modeStatus: result.positionMode === "UNKNOWN" ? "NOT_CONFIRMED" : "READ_SUCCESS",
      symbol: result.symbol,
      category: result.category,
      positionMode: result.positionMode,
      positionIdxs: result.positionIdxs,
      positionsReturned: result.positionsReturned,
      readOnly: true,
      demoTrading: false,
      autoTrading: false,
      orderExecution: "DISABLED",
      endpoint: result.endpoint
    });
  } catch (error) {
    const code = error.code || "BYBIT_POSITION_MODE_QUERY_FAILED";
    const missingCredentials = code === "BYBIT_API_CREDENTIALS_MISSING";
    const readOnlyRequired = code === "READ_ONLY_API_KEY_REQUIRED";
    return res.status(missingCredentials ? 503 : readOnlyRequired ? 403 : 502).json({
      ok: false,
      connection: "NOT_VERIFIED",
      modeStatus: "READ_FAILED",
      error: missingCredentials
        ? "BYBIT_API_CREDENTIALS_MISSING"
        : readOnlyRequired
          ? "READ_ONLY_API_KEY_REQUIRED"
          : code,
      bybitRetCode: Number.isFinite(Number(error.bybitRetCode))
        ? Number(error.bybitRetCode)
        : null,
      readOnly: typeof error.keyReadOnly === "boolean" ? error.keyReadOnly : null,
      demoTrading: false,
      autoTrading: false,
      orderExecution: "DISABLED",
      endpoint: BYBIT_BASE_URL
    });
  }
});

// ======================================================
// DEMO WALLET BALANCE — READ-ONLY; NO TRADING OPERATIONS
// ======================================================

app.get("/api/demo-wallet-balance", demoWalletRateLimit, requireAdminApiAuth, async (req, res) => {
  try {
    const balance = await getBybitDemoUsdtBalance();

    return res.json({
      ok: true,
      connection: "CONNECTED_TO_BYBIT_DEMO",
      balanceStatus: "READ_SUCCESS",
      accountType: balance.accountType,
      coin: balance.coin,
      walletBalance: balance.walletBalance,
      coinEquity: balance.coinEquity,
      totalAccountEquity: balance.totalAccountEquity,
      readOnly: true,
      demoTrading: false,
      autoTrading: false,
      orderExecution: "DISABLED",
      endpoint: balance.endpoint
    });

  } catch (error) {
    const code = error.code || "BYBIT_WALLET_BALANCE_QUERY_FAILED";
    const missingCredentials = code === "BYBIT_API_CREDENTIALS_MISSING";
    const hostMismatch = code === "BYBIT_DEMO_HOST_MISMATCH";
    const readOnlyRequired = code === "READ_ONLY_API_KEY_REQUIRED";

    return res.status(missingCredentials ? 503 : readOnlyRequired ? 403 : 502).json({
      ok: false,
      connection: "NOT_VERIFIED",
      balanceStatus: readOnlyRequired
        ? "BLOCKED_READ_ONLY_KEY_REQUIRED"
        : code === "BYBIT_WALLET_BALANCE_QUERY_FAILED" && Number(error.bybitRetCode) === 10005
          ? "PERMISSION_DENIED"
          : "READ_FAILED",
      error: missingCredentials
        ? "BYBIT_API_CREDENTIALS_MISSING"
        : hostMismatch
          ? "BYBIT_DEMO_HOST_MISMATCH"
          : readOnlyRequired
            ? "READ_ONLY_API_KEY_REQUIRED"
            : code === "BYBIT_WALLET_BALANCE_QUERY_FAILED"
              ? "BYBIT_WALLET_BALANCE_QUERY_FAILED"
              : code,
      bybitRetCode: Number.isFinite(Number(error.bybitRetCode))
        ? Number(error.bybitRetCode)
        : null,
      readOnly: typeof error.keyReadOnly === "boolean"
        ? error.keyReadOnly
        : null,
      demoTrading: false,
      autoTrading: false,
      orderExecution: "DISABLED",
      endpoint: BYBIT_BASE_URL
    });
  }
});

// ======================================================
// DEMO STATUS — READ-ONLY PERMISSION CHECK; ORDERING DISABLED
// ======================================================

app.get("/api/demo-status", demoPermissionRateLimit, requireAdminApiAuth, async (req, res) => {
  try {
    const permissionInfo = await getBybitDemoApiKeyInfo();

    res.json({
      ok: true,
      connection: "CONNECTED_TO_BYBIT_DEMO",
      credentialsValid: true,
      keyType: permissionInfo.keyType,
      readOnly: permissionInfo.readOnly,
      permissions: {
        contractOrder: permissionInfo.orderPermission,
        contractPosition: permissionInfo.positionPermission
      },
      permissionsReadyForTrading: permissionInfo.canTrade,
      accountPositionMode: "NOT_VERIFIED_BY_THIS_ENDPOINT",
      positionModeCheckEndpoint: "/api/demo-position-mode",
      demoTrading: false,
      autoTrading: false,
      orderExecution: "DISABLED_PENDING_SEPARATE_VALIDATION",
      endpoint: BYBIT_BASE_URL
    });

  } catch (error) {
    const missingCredentials = error.code === "BYBIT_API_CREDENTIALS_MISSING";
    const hostMismatch = error.code === "BYBIT_DEMO_HOST_MISMATCH";

    res.status(missingCredentials ? 503 : 502).json({
      ok: false,
      connection: "NOT_VERIFIED",
      credentialsConfigured: Boolean(BYBIT_API_KEY && BYBIT_API_SECRET),
      error: missingCredentials
        ? "BYBIT_API_CREDENTIALS_MISSING"
        : hostMismatch
          ? "BYBIT_DEMO_HOST_MISMATCH"
          : "BYBIT_PERMISSION_CHECK_FAILED",
      bybitRetCode: Number.isFinite(Number(error.bybitRetCode))
        ? Number(error.bybitRetCode)
        : null,
      demoTrading: false,
      autoTrading: false,
      orderExecution: "DISABLED",
      endpoint: BYBIT_BASE_URL
    });
  }
});

// ======================================================
// HEALTH CHECK
// ======================================================

app.get("/api/health", async (req, res) => {
  let dbConnected = false;
  let dbError = null;

  try {
    await dbPool.query("SELECT 1");
    dbConnected = true;
    databaseReady = true;
    databaseError = null;
  } catch (error) {
    dbError = error.message;
    databaseReady = false;
    databaseError = error.message;
  }

  return res.status(dbConnected ? 200 : 503).json({
    ok: dbConnected,
    server: "ONLINE",
    scanning: isScanning,
    lastScanTime,
    lastScanError,
    persistence: {
      provider: "NEON_POSTGRESQL",
      connected: dbConnected,
      error: dbError
    },
    uptimeSeconds: Math.floor(process.uptime()),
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
  console.error("EXPRESS ERROR:", error.message);

  if (res.headersSent) {
    return next(error);
  }

  if (error instanceof SyntaxError && error.status === 400) {
    return res.status(400).json({
      ok: false,
      error: "INVALID_JSON_BODY"
    });
  }

  res.status(500).json({
    ok: false,
    error: "INTERNAL_SERVER_ERROR"
  });
});

// ======================================================
// SERVER START
// ======================================================

async function bootServer() {
  try {
    await initializeDatabase();
  } catch (error) {
    console.error("FATAL: NEON DATABASE INITIALIZATION FAILED:", error.message);
    try { await dbPool.end(); } catch {}
    process.exit(1);
    return;
  }

  server = app.listen(PORT, () => {
  console.log("====================================");

  console.log(" FAROGH TRADER PRO");

  console.log(" STABLE FINAL");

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

  console.log("EXCLUDED SYMBOLS:", EXCLUDED_SYMBOLS.size);

  console.log("MAX SCAN SYMBOLS:", MAX_SCAN_SYMBOLS);

  console.log("MIN RISK ATR:", MIN_RISK_ATR);

  console.log("MAX RISK ATR:", MAX_RISK_ATR);

  console.log("MIN ROOM TO LEVEL R:", MIN_ROOM_TO_LEVEL_R);

  console.log("MIN AI CONFIDENCE:", MIN_AI_CONFIDENCE);

  console.log("BOS LOOKBACK:", BOS_LOOKBACK_CANDLES);

  console.log("BOS MAX SWING AGE:", BOS_MAX_SWING_AGE);

  console.log("GROQ CONFIGURED:", Boolean(GROQ_API_KEY));

  console.log("GROQ MODEL:", GROQ_MODEL);

  console.log("BYBIT REQUEST GAP:", BYBIT_MIN_REQUEST_GAP_MS);

  console.log("BYBIT COOLDOWN:", BYBIT_RATE_LIMIT_COOLDOWN_MS);

  console.log("BYBIT MAX RETRIES:", BYBIT_MAX_RETRIES);

  console.log("AUTO TRADING: false");

  console.log("DEMO TRADING: false");

  console.log("VAPID CONFIGURED:", vapidConfigured);

  console.log("PUSH SUBSCRIPTIONS:", subscriptions.length);

  console.log("PUSH HISTORY:", pushNotified.length);

  console.log("====================================");

  startScanner();
  });
}

bootServer();

// ======================================================
// GRACEFUL SHUTDOWN
// ======================================================

function shutdown(signal) {
  if (shuttingDown) return;

  shuttingDown = true;

  console.log("SHUTDOWN SIGNAL:", signal);

  if (scanTimer) {
    clearTimeout(scanTimer);
    scanTimer = null;
  }

  const finishShutdown = async () => {
    const scanWaitDeadline = now() + 25000;
    while (isScanning && now() < scanWaitDeadline) {
      await sleep(250);
    }

    try {
      await dbPool.end();
    } catch (error) {
      console.error("DATABASE SHUTDOWN ERROR:", error.message);
    }

    console.log("FAROGH TRADER PRO STOPPED");
    process.exit(0);
  };

  if (server) {
    server.close(finishShutdown);
  } else {
    finishShutdown();
  }

  // در صورت گیرکردن درخواست خارجی، سرور برای همیشه باز نمی‌ماند.
  setTimeout(() => {
    console.error("FORCED SHUTDOWN");

    process.exit(1);
  }, 30000).unref();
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
