// ======================================================
// FAROGH TRADER V8.6 PROFESSIONAL
// BYBIT USDT LINEAR PERPETUAL FUTURES
// TOP 50 BY 24H TURNOVER
// TREND 1H | STRUCTURE 15M | ENTRY 5M
// CLOSED CANDLE CONFIRMATION
// ATR RISK MANAGEMENT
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
const VERSION = "8.6";

const CONFIG = {
    INTERVAL: 60000,
    MAX_SYMBOLS: 50,
    MIN_SCORE: 85,
    SPECIAL_SCORE: 92,
    CATEGORY: "linear",
    BASE_URL: "https://api.bybit.com",
    CONCURRENCY: 5,
    KLINE_LIMIT: 120,
    VOLUME_MULTIPLIER: 1.20,
    STRUCTURE_LOOKBACK: 20,
    ENTRY_LOOKBACK: 3
};

const SUB_FILE = path.join(__dirname, "subscriptions.json");
const ALERT_FILE = path.join(__dirname, "sent-alerts.json");

let subscriptions = [];
let sentAlerts = [];
let signals = [];

let scanning = false;
let lastScan = null;
let lastError = null;
let scanCount = 0;
let scanDurationMs = 0;
let symbolsScanned = 0;
let lastSymbolCount = 0;

const pushConfigured = Boolean(
    process.env.VAPID_PUBLIC_KEY &&
    process.env.VAPID_PRIVATE_KEY
);

if (pushConfigured) {
    webpush.setVapidDetails(
        process.env.VAPID_EMAIL || "mailto:admin@example.com",
        process.env.VAPID_PUBLIC_KEY,
        process.env.VAPID_PRIVATE_KEY
    );
}

// ======================================================
// STORAGE
// ======================================================

function loadJSON(file, fallback) {
    try {
        if (fs.existsSync(file)) {
            return JSON.parse(fs.readFileSync(file, "utf8"));
        }
    } catch (error) {
        console.log("Storage load error:", error.message);
    }

    return fallback;
}

function saveJSON(file, data) {
    try {
        fs.writeFileSync(file, JSON.stringify(data, null, 2));
    } catch (error) {
        console.log("Storage save error:", error.message);
    }
}

subscriptions = loadJSON(SUB_FILE, []);
sentAlerts = loadJSON(ALERT_FILE, []);

if (!Array.isArray(subscriptions)) subscriptions = [];
if (!Array.isArray(sentAlerts)) sentAlerts = [];

// ======================================================
// BYBIT REQUEST
// ======================================================

async function bybitRequest(endpoint, params = {}) {
    const query = new URLSearchParams(params).toString();

    const response = await fetch(
        `${CONFIG.BASE_URL}${endpoint}?${query}`,
        {
            signal: AbortSignal.timeout(15000)
        }
    );

    if (!response.ok) {
        throw new Error("Bybit HTTP " + response.status);
    }

    const data = await response.json();

    if (data.retCode !== 0) {
        throw new Error(data.retMsg || "Bybit API error");
    }

    return data.result;
}

// ======================================================
// GET VALID LINEAR PERPETUAL CONTRACTS
// ======================================================

async function getValidSymbols() {
    let cursor = "";
    const valid = new Set();

    for (let page = 0; page < 3; page++) {
        const params = {
            category: CONFIG.CATEGORY,
            limit: "1000"
        };

        if (cursor) params.cursor = cursor;

        const result = await bybitRequest(
            "/v5/market/instruments-info",
            params
        );

        for (const item of result.list || []) {
            if (
                item.status === "Trading" &&
                item.contractType === "LinearPerpetual" &&
                item.settleCoin === "USDT" &&
                item.symbol.endsWith("USDT")
            ) {
                valid.add(item.symbol);
            }
        }

        cursor = result.nextPageCursor || "";

        if (!cursor) break;
    }

    return valid;
}

// ======================================================
// TOP 50 SYMBOLS BY TURNOVER
// ======================================================

async function getTopSymbols() {
    const [tickerResult, validSymbols] = await Promise.all([
        bybitRequest("/v5/market/tickers", {
            category: CONFIG.CATEGORY
        }),
        getValidSymbols()
    ]);

    return (tickerResult.list || [])
        .filter(item =>
            validSymbols.has(item.symbol) &&
            Number(item.turnover24h) > 0 &&
            Number(item.lastPrice) > 0
        )
        .sort((a, b) =>
            Number(b.turnover24h) -
            Number(a.turnover24h)
        )
        .slice(0, CONFIG.MAX_SYMBOLS)
        .map(item => ({
            symbol: item.symbol,
            price: Number(item.lastPrice),
            turnover: Number(item.turnover24h)
        }));
}

// ======================================================
// GET CLOSED CANDLES
// ======================================================

async function getCandles(symbol, interval) {
    const result = await bybitRequest(
        "/v5/market/kline",
        {
            category: CONFIG.CATEGORY,
            symbol,
            interval,
            limit: String(CONFIG.KLINE_LIMIT)
        }
    );

    const intervalMs = Number(interval) * 60000;
    const now = Date.now();

    return (result.list || [])
        .map(item => ({
            time: Number(item[0]),
            open: Number(item[1]),
            high: Number(item[2]),
            low: Number(item[3]),
            close: Number(item[4]),
            volume: Number(item[5])
        }))
        .filter(candle =>
            candle.time + intervalMs <= now &&
            candle.open > 0 &&
            candle.close > 0 &&
            candle.high >= candle.low
        )
        .sort((a, b) => a.time - b.time);
}

// ======================================================
// EMA
// ======================================================

function ema(values, period) {
    if (values.length < period) return null;

    const multiplier = 2 / (period + 1);

    let result = values
        .slice(0, period)
        .reduce((a, b) => a + b, 0) / period;

    for (let i = period; i < values.length; i++) {
        result =
            values[i] * multiplier +
            result * (1 - multiplier);
    }

    return result;
}

// ======================================================
// RSI - WILDER
// ======================================================

function rsi(values, period = 14) {
    if (values.length <= period) return 50;

    let gain = 0;
    let loss = 0;

    for (let i = 1; i <= period; i++) {
        const change = values[i] - values[i - 1];

        if (change > 0) gain += change;
        else loss -= change;
    }

    let avgGain = gain / period;
    let avgLoss = loss / period;

    for (let i = period + 1; i < values.length; i++) {
        const change = values[i] - values[i - 1];

        const currentGain = Math.max(change, 0);
        const currentLoss = Math.max(-change, 0);

        avgGain =
            (avgGain * (period - 1) + currentGain) / period;

        avgLoss =
            (avgLoss * (period - 1) + currentLoss) / period;
    }

    if (avgLoss === 0) return 100;

    const rs = avgGain / avgLoss;

    return 100 - 100 / (1 + rs);
}

// ======================================================
// ATR
// ======================================================

function atr(candles, period = 14) {
    if (candles.length < period + 1) return 0;

    const ranges = [];

    for (let i = 1; i < candles.length; i++) {
        const current = candles[i];
        const previous = candles[i - 1];

        ranges.push(
            Math.max(
                current.high - current.low,
                Math.abs(current.high - previous.close),
                Math.abs(current.low - previous.close)
            )
        );
    }

    const recent = ranges.slice(-period);

    return recent.reduce((a, b) => a + b, 0) / recent.length;
}

// ======================================================
// STRUCTURE 15M
// ======================================================

function getStructure(candles) {
    const recent = candles.slice(
        -(CONFIG.STRUCTURE_LOOKBACK + 1),
        -1
    );

    if (recent.length < CONFIG.STRUCTURE_LOOKBACK) {
        return null;
    }

    return {
        support: Math.min(...recent.map(x => x.low)),
        resistance: Math.max(...recent.map(x => x.high))
    };
}

// ======================================================
// 5M VOLUME CONFIRMATION
// ======================================================

function getVolumeConfirmation(candles) {
    if (candles.length < 22) {
        return {
            confirmed: false,
            ratio: 0
        };
    }

    const current = candles[candles.length - 1];

    const previous = candles.slice(-21, -1);

    const average =
        previous.reduce((sum, item) => sum + item.volume, 0) /
        previous.length;

    const ratio = average > 0
        ? current.volume / average
        : 0;

    return {
        confirmed: ratio >= CONFIG.VOLUME_MULTIPLIER,
        ratio
    };
}

// ======================================================
// 5M ENTRY TRIGGER
// ======================================================

function getEntryTrigger(candles, side) {
    if (candles.length < 10) return false;

    const current = candles[candles.length - 1];

    const previous = candles.slice(
        -(CONFIG.ENTRY_LOOKBACK + 1),
        -1
    );

    const previousHigh = Math.max(
        ...previous.map(x => x.high)
    );

    const previousLow = Math.min(
        ...previous.map(x => x.low)
    );

    if (side === "BUY") {
        return (
            current.close > previousHigh &&
            current.close > current.open
        );
    }

    return (
        current.close < previousLow &&
        current.close < current.open
    );
}

// ======================================================
// 15M STRUCTURE CONFIRMATION
// ======================================================

function confirmStructure(candles, structure, side) {
    const current = candles[candles.length - 1];

    if (!current || !structure) return false;

    if (side === "BUY") {
        return current.close > structure.resistance;
    }

    return current.close < structure.support;
}

// ======================================================
// ANALYZE ONE SYMBOL
// ======================================================

async function analyzeSymbol(item) {
    const symbol = item.symbol;

    try {
        const [h1, m15, m5] = await Promise.all([
            getCandles(symbol, "60"),
            getCandles(symbol, "15"),
            getCandles(symbol, "5")
        ]);

        if (
            h1.length < 60 ||
            m15.length < 30 ||
            m5.length < 30
        ) {
            return null;
        }

        const close1h = h1.map(x => x.close);

        const ema20 = ema(close1h, 20);
        const ema50 = ema(close1h, 50);

        const last1h = h1[h1.length - 1];
        const previous1h = h1[h1.length - 2];

        const bullish =
            ema20 > ema50 &&
            last1h.close > ema20 &&
            ema20 > ema(close1h.slice(0, -1), 20);

        const bearish =
            ema20 < ema50 &&
            last1h.close < ema20 &&
            ema20 < ema(close1h.slice(0, -1), 20);

        const currentPrice = m5[m5.length - 1].close;

        if (!bullish && !bearish) {
            return {
                symbol,
                side: "WAIT",
                score: 40,
                price: currentPrice,
                entry: null,
                stopLoss: null,
                takeProfit1: null,
                takeProfit2: null,
                takeProfit3: null,
                status: "WAIT",
                ready: false,
                special: false,
                reason: "روند یک ساعته تأیید نشده",
                updatedAt: new Date().toISOString()
            };
        }

        const side = bullish ? "BUY" : "SELL";

        const structure = getStructure(m15);

        if (!structure) return null;

        const current15 = m15[m15.length - 1];

        const rsiValue = rsi(
            m5.map(x => x.close)
        );

        const atrValue = atr(m5);

        const volume = getVolumeConfirmation(m5);

        const trigger = getEntryTrigger(m5, side);

        const structureConfirmed =
            confirmStructure(m15, structure, side);

        let score = 50;

        score += 15;

        const trendStrength =
            side === "BUY"
                ? ema20 > ema50 && last1h.close > ema20
                : ema20 < ema50 && last1h.close < ema20;

        if (trendStrength) score += 5;

        if (structureConfirmed) score += 10;

        if (trigger) score += 10;

        if (volume.confirmed) score += 10;

        const rsiConfirmed =
            side === "BUY"
                ? rsiValue >= 52 && rsiValue <= 70
                : rsiValue >= 30 && rsiValue <= 48;

        if (rsiConfirmed) score += 5;

        score = Math.min(100, score);

        const ready =
            structureConfirmed &&
            trigger &&
            volume.confirmed &&
            rsiConfirmed &&
            score >= CONFIG.MIN_SCORE &&
            atrValue > 0;

        let reason = "در انتظار تأیید شرایط ورود";

        if (!structureConfirmed) {
            reason = "در انتظار شکست ساختار ۱۵ دقیقه";
        } else if (!trigger) {
            reason = "در انتظار شکست کندل ۵ دقیقه";
        } else if (!volume.confirmed) {
            reason = "حجم معاملات کافی نیست";
        } else if (!rsiConfirmed) {
            reason = "RSI شرایط ورود را تأیید نمی‌کند";
        } else if (score < CONFIG.MIN_SCORE) {
            reason = "امتیاز کمتر از حد مجاز";
        }

        let entry = null;
        let stopLoss = null;
        let tp1 = null;
        let tp2 = null;
        let tp3 = null;

        if (ready) {
            entry = currentPrice;

            const risk = Math.max(
                atrValue * 1.5,
                entry * 0.002
            );

            if (side === "BUY") {
                stopLoss = entry - risk;
                tp1 = entry + risk;
                tp2 = entry + risk * 1.5;
                tp3 = entry + risk * 2;
            } else {
                stopLoss = entry + risk;
                tp1 = entry - risk;
                tp2 = entry - risk * 1.5;
                tp3 = entry - risk * 2;
            }

            reason = "تمام شروط ورود تأیید شده‌اند";
        }

        return {
            symbol,
            side,
            score,
            price: currentPrice,

            entry,
            stopLoss,

            takeProfit1: tp1,
            takeProfit2: tp2,
            takeProfit3: tp3,

            support: structure.support,
            resistance: structure.resistance,

            rsi: Number(rsiValue.toFixed(2)),
            volumeRatio: Number(volume.ratio.toFixed(2)),

            status: ready ? "READY" : "WAIT",
            ready,

            special: ready && score >= CONFIG.SPECIAL_SCORE,

            reason,

            triggerCandleTime: m5[m5.length - 1].time,

            updatedAt: new Date().toISOString()
        };

    } catch (error) {
        console.log("ANALYZE ERROR:", symbol, error.message);
        return null;
    }
}

// ======================================================
// LIMITED CONCURRENCY
// ======================================================

async function mapLimit(items, limit, callback) {
    const results = new Array(items.length);

    let index = 0;

    async function worker() {
        while (true) {
            const current = index++;

            if (current >= items.length) return;

            results[current] = await callback(items[current]);
        }
    }

    const workers = Array.from(
        { length: Math.min(limit, items.length) },
        () => worker()
    );

    await Promise.all(workers);

    return results;
}

// ======================================================
// PUSH NOTIFICATIONS
// ======================================================

async function sendPush(signal) {
    if (!pushConfigured || !signal.ready) return;

    const alertKey =
        `${signal.symbol}_${signal.side}_${signal.triggerCandleTime}`;

    if (sentAlerts.includes(alertKey)) return;

    const payload = JSON.stringify({
        title: `🚀 FAROGH Trader | ${signal.side}`,

        body:
            `${signal.symbol}\n` +
            `امتیاز: ${signal.score}/100\n` +
            `ورود: ${signal.entry}\n` +
            `حد ضرر: ${signal.stopLoss}\n` +
            `TP1: ${signal.takeProfit1}\n` +
            `TP2: ${signal.takeProfit2}\n` +
            `TP3: ${signal.takeProfit3}`,

        url: "https://kia20k.github.io/FAR-Trader/"
    });

    let success = false;

    for (const sub of [...subscriptions]) {
        try {
            await webpush.sendNotification(sub, payload);
            success = true;

        } catch (error) {
            console.log("PUSH ERROR:", error.message);

            if (
                error.statusCode === 404 ||
                error.statusCode === 410
            ) {
                subscriptions = subscriptions.filter(
                    x => x.endpoint !== sub.endpoint
                );

                saveJSON(SUB_FILE, subscriptions);
            }
        }
    }

    if (success) {
        sentAlerts.push(alertKey);

        if (sentAlerts.length > 2000) {
            sentAlerts = sentAlerts.slice(-1000);
        }

        saveJSON(ALERT_FILE, sentAlerts);
    }
}

// ======================================================
// MAIN SCANNER
// ======================================================

async function runScan() {
    if (scanning) return;

    scanning = true;

    const start = Date.now();

    try {
        const topSymbols = await getTopSymbols();

        symbolsScanned = topSymbols.length;

        if (!topSymbols.length) {
            throw new Error("No valid USDT perpetual symbols found");
        }

        const results = await mapLimit(
            topSymbols,
            CONFIG.CONCURRENCY,
            analyzeSymbol
        );

        signals = results
            .filter(Boolean)
            .sort((a, b) => b.score - a.score);

        for (const signal of signals) {
            if (
                signal.ready &&
                signal.score >= CONFIG.MIN_SCORE
            ) {
                await sendPush(signal);
            }
        }

        lastSymbolCount = topSymbols.length;

        lastScan = new Date().toISOString();

        lastError = null;

        scanCount++;

    } catch (error) {
        lastError = error.message;

        console.log("SCAN ERROR:", error.message);

    } finally {
        scanDurationMs = Date.now() - start;

        scanning = false;
    }
}

// ======================================================
// API ROUTES
// ======================================================

app.get("/", (req, res) => {
    res.json({
        online: true,
        name: "FAROGH Trader",
        version: VERSION,
        message: "FAROGH Trader V8.6 Professional"
    });
});

// STATUS

app.get("/api/status", (req, res) => {
    const ready = signals.filter(x => x.ready);

    res.json({
        online: true,
        name: "FAROGH Trader",
        version: VERSION,

        scanning,
        lastScan,
        error: lastError,

        signalCount: signals.length,

        tradableSignals: ready.length,

        watchSignals:
            signals.filter(x => !x.ready).length,

        strongSignals:
            ready.filter(x => x.score >= CONFIG.MIN_SCORE).length,

        specialSignals:
            ready.filter(x => x.score >= CONFIG.SPECIAL_SCORE).length,

        symbols: symbolsScanned,

        scanCount,
        scanDurationMs,

        pushConfigured,
        subscriptions: subscriptions.length,

        interval: CONFIG.INTERVAL,
        maxSymbols: CONFIG.MAX_SYMBOLS,

        minScore: CONFIG.MIN_SCORE,
        specialScore: CONFIG.SPECIAL_SCORE
    });
});

// ALL SIGNALS

app.get("/api/signals", (req, res) => {
    res.json({
        success: true,
        name: "FAROGH Trader",
        version: VERSION,
        updatedAt: lastScan,
        count: signals.length,
        signals
    });
});

// READY SIGNALS

app.get("/api/ready", (req, res) => {
    const ready = signals.filter(x => x.ready);

    res.json({
        success: true,
        count: ready.length,
        signals: ready
    });
});

// VAPID KEY

app.get("/api/vapid-public-key", (req, res) => {
    res.json({
        publicKey: process.env.VAPID_PUBLIC_KEY || null
    });
});

// SUBSCRIBE

app.post("/api/subscribe", (req, res) => {
    const subscription =
        req.body.subscription || req.body;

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
        saveJSON(SUB_FILE, subscriptions);
    }

    res.json({
        success: true,
        subscriptions: subscriptions.length
    });
});

// TEST PUSH

app.post("/api/test-push", async (req, res) => {
    if (!pushConfigured) {
        return res.status(400).json({
            success: false,
            error: "VAPID not configured"
        });
    }

    if (!subscriptions.length) {
        return res.status(400).json({
            success: false,
            error: "No active subscriptions"
        });
    }

    let sent = 0;

    for (const sub of [...subscriptions]) {
        try {
            await webpush.sendNotification(
                sub,
                JSON.stringify({
                    title: "🧪 FAROGH Trader V8.6",
                    body: "آزمایش اعلان با موفقیت انجام شد."
                })
            );

            sent++;

        } catch (error) {
            console.log("TEST PUSH ERROR:", error.message);

            if (
                error.statusCode === 404 ||
                error.statusCode === 410
            ) {
                subscriptions = subscriptions.filter(
                    x => x.endpoint !== sub.endpoint
                );

                saveJSON(SUB_FILE, subscriptions);
            }
        }
    }

    res.json({
        success: true,
        sent,
        subscriptions: subscriptions.length
    });
});

// MANUAL SCAN

app.post("/api/scan", async (req, res) => {
    if (scanning) {
        return res.json({
            success: true,
            message: "Scan already running"
        });
    }

    runScan().catch(console.error);

    res.json({
        success: true,
        message: "FAROGH Trader scan started"
    });
});

// ======================================================
// START SERVER
// ======================================================

app.listen(PORT, () => {
    console.log("--------------------------------");
    console.log("FAROGH TRADER V8.6");
    console.log("BYBIT USDT PERPETUAL");
    console.log("TOP 50 VOLUME");
    console.log("PORT:", PORT);
    console.log("PUSH:", pushConfigured);
    console.log("--------------------------------");

    runScan();

    setInterval(runScan, CONFIG.INTERVAL);
});
