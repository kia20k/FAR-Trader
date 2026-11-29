// ======================================================
// FAR TRADER V8.5 PROFESSIONAL
// BYBIT USDT PERPETUAL FUTURES
// TOP 100 VOLUME SCANNER
// TREND 1H | STRUCTURE 15M | ENTRY 5M
// READY SIGNALS ONLY FOR PUSH NOTIFICATIONS
// NO AUTO TRADING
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
const VERSION = "8.5";

const CONFIG = {
    INTERVAL: 60000,
    MAX_SYMBOLS: 100,
    MIN_SCORE: 85,
    SPECIAL_SCORE: 92,
    CATEGORY: "linear",
    BASE_URL: "https://api.bybit.com"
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

const pushConfigured =
    !!(process.env.VAPID_PUBLIC_KEY &&
       process.env.VAPID_PRIVATE_KEY);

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
    } catch (e) {
        console.log("Storage load error:", e.message);
    }

    return fallback;
}

function saveJSON(file, data) {
    try {
        fs.writeFileSync(file, JSON.stringify(data, null, 2));
    } catch (e) {
        console.log("Storage save error:", e.message);
    }
}

subscriptions = loadJSON(SUB_FILE, []);
sentAlerts = loadJSON(ALERT_FILE, []);

if (!Array.isArray(subscriptions)) subscriptions = [];
if (!Array.isArray(sentAlerts)) sentAlerts = [];

// ======================================================
// BYBIT API
// ======================================================

async function bybitRequest(endpoint, params = {}) {

    const query = new URLSearchParams(params).toString();

    const url =
        `${CONFIG.BASE_URL}${endpoint}?${query}`;

    const response = await fetch(url, {
        signal: AbortSignal.timeout(15000)
    });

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
// GET TOP VOLUME SYMBOLS
// ======================================================

async function getTopSymbols() {

    const result = await bybitRequest(
        "/v5/market/tickers",
        {
            category: CONFIG.CATEGORY
        }
    );

    return result.list
        .filter(x =>
            x.symbol.endsWith("USDT") &&
            Number(x.turnover24h) > 0
        )
        .sort((a, b) =>
            Number(b.turnover24h) -
            Number(a.turnover24h)
        )
        .slice(0, CONFIG.MAX_SYMBOLS)
        .map(x => ({
            symbol: x.symbol,
            price: Number(x.lastPrice),
            turnover: Number(x.turnover24h)
        }));
}

// ======================================================
// GET CANDLES
// ======================================================

async function getCandles(symbol, interval) {

    const result = await bybitRequest(
        "/v5/market/kline",
        {
            category: CONFIG.CATEGORY,
            symbol,
            interval,
            limit: "120"
        }
    );

    return result.list
        .map(x => ({
            time: Number(x[0]),
            open: Number(x[1]),
            high: Number(x[2]),
            low: Number(x[3]),
            close: Number(x[4]),
            volume: Number(x[5])
        }))
        .reverse()
        .slice(0, -1);
}

// ======================================================
// TECHNICAL INDICATORS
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

function rsi(values, period = 14) {

    if (values.length <= period) return 50;

    let gains = 0;
    let losses = 0;

    for (
        let i = values.length - period;
        i < values.length;
        i++
    ) {
        const change = values[i] - values[i - 1];

        if (change > 0) gains += change;
        else losses -= change;
    }

    if (losses === 0) return 100;

    const rs = gains / losses;

    return 100 - (100 / (1 + rs));
}

function atr(candles, period = 14) {

    if (candles.length < period + 1) return 0;

    const ranges = [];

    for (let i = 1; i < candles.length; i++) {

        const c = candles[i];
        const p = candles[i - 1];

        ranges.push(
            Math.max(
                c.high - c.low,
                Math.abs(c.high - p.close),
                Math.abs(c.low - p.close)
            )
        );
    }

    return ranges
        .slice(-period)
        .reduce((a, b) => a + b, 0) / period;
}

// ======================================================
// SUPPORT / RESISTANCE
// ======================================================

function getStructure(candles) {

    const recent = candles.slice(-24);

    return {
        support: Math.min(...recent.map(x => x.low)),
        resistance: Math.max(...recent.map(x => x.high))
    };
}

// ======================================================
// CANDLE CONFIRMATION
// ======================================================

function candleConfirmation(candles) {

    const current = candles[candles.length - 1];
    const previous = candles[candles.length - 2];

    if (!current || !previous) {
        return {
            buy: false,
            sell: false
        };
    }

    const avgVolume =
        candles.slice(-21, -1)
        .reduce((a, b) => a + b.volume, 0) / 20;

    const volumeConfirmed =
        current.volume > avgVolume * 1.15;

    const buy =
        current.close > previous.high &&
        current.close > current.open;

    const sell =
        current.close < previous.low &&
        current.close < current.open;

    return {
        buy,
        sell,
        volumeConfirmed,
        avgVolume
    };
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

        const bullish =
            ema20 > ema50 &&
            last1h.close > ema20;

        const bearish =
            ema20 < ema50 &&
            last1h.close < ema20;

        const structure = getStructure(m15);

        const current15 = m15[m15.length - 1];

        const currentPrice =
            m5[m5.length - 1].close;

        const rsiValue =
            rsi(m5.map(x => x.close));

        const confirmation =
            candleConfirmation(m5);

        const atrValue = atr(m5);

        let side = null;
        let score = 45;
        let reason = "در انتظار شرایط مناسب";

        if (bullish) {
            side = "BUY";
            score += 20;
        }

        if (bearish) {
            side = "SELL";
            score += 20;
        }

        if (!side) {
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
                reason: "روند یک ساعته مشخص نیست"
            };
        }

        const nearSupport =
            Math.abs(currentPrice - structure.support) /
            currentPrice < 0.008;

        const nearResistance =
            Math.abs(currentPrice - structure.resistance) /
            currentPrice < 0.008;

        const structureConfirmed =
            side === "BUY"
                ? nearSupport || current15.close > structure.resistance
                : nearResistance || current15.close < structure.support;

        if (structureConfirmed) score += 10;

        const trigger =
            side === "BUY"
                ? confirmation.buy && rsiValue >= 52 && rsiValue <= 72
                : confirmation.sell && rsiValue >= 28 && rsiValue <= 48;

        if (trigger) score += 15;

        if (confirmation.volumeConfirmed) {
            score += 10;
        }

        score = Math.min(100, score);

        if (!trigger) {
            reason = "در انتظار تأیید کندل و RSI";
        } else if (!confirmation.volumeConfirmed) {
            reason = "در انتظار افزایش حجم";
        } else if (!structureConfirmed) {
            reason = "در انتظار تأیید ساختار ۱۵ دقیقه";
        } else if (score < CONFIG.MIN_SCORE) {
            reason = "امتیاز کمتر از حد مجاز";
        }

        const ready =
            trigger &&
            confirmation.volumeConfirmed &&
            structureConfirmed &&
            score >= CONFIG.MIN_SCORE;

        let entry = null;
        let stopLoss = null;
        let tp1 = null;
        let tp2 = null;
        let tp3 = null;

        if (ready) {

            entry = currentPrice;

            const risk = Math.max(
                atrValue * 1.25,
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

            reason = "تأیید کامل شرایط ورود";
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
            status: ready ? "READY" : "WAIT",
            ready,
            special: ready && score >= CONFIG.SPECIAL_SCORE,
            reason,
            updatedAt: new Date().toISOString()
        };

    } catch (error) {

        console.log(symbol, error.message);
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

            const i = index++;

            if (i >= items.length) return;

            results[i] = await callback(items[i]);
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

    const candleTime = Math.floor(Date.now() / 300000);

    const alertKey =
        `${signal.symbol}_${signal.side}_${candleTime}`;

    if (sentAlerts.includes(alertKey)) return;

    const payload = JSON.stringify({

        title: `🚀 FAR TRADER | ${signal.side}`,

        body:
            `${signal.symbol}\n` +
            `امتیاز: ${signal.score}/100\n` +
            `Entry: ${signal.entry}\n` +
            `SL: ${signal.stopLoss}\n` +
            `TP1: ${signal.takeProfit1}\n` +
            `TP2: ${signal.takeProfit2}\n` +
            `TP3: ${signal.takeProfit3}`,

        url: "/FAR-Trader/"

    });

    let success = false;

    for (const sub of subscriptions) {

        try {

            await webpush.sendNotification(
                sub,
                payload
            );

            success = true;

        } catch (error) {

            if (error.statusCode === 404 ||
                error.statusCode === 410) {

                subscriptions = subscriptions.filter(
                    x => x.endpoint !== sub.endpoint
                );

                saveJSON(SUB_FILE, subscriptions);
            }

            console.log("Push error:", error.message);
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

        const results = await mapLimit(
            topSymbols,
            5,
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
        version: VERSION,
        message: "FAR Trader V8.5 Professional"
    });
});

app.get("/api/status", (req, res) => {

    const ready = signals.filter(x => x.ready);

    res.json({

        online: true,
        version: VERSION,
        scanning,
        lastScan,
        error: lastError,

        signalCount: signals.length,

        tradableSignals: ready.length,

        watchSignals:
            signals.filter(x => !x.ready).length,

        strongSignals:
            ready.filter(x => x.score >= 85).length,

        specialSignals:
            ready.filter(x => x.score >= 92).length,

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

app.get("/api/signals", (req, res) => {

    res.json({

        success: true,
        version: VERSION,

        updatedAt: lastScan,

        count: signals.length,

        signals

    });
});

app.get("/api/ready", (req, res) => {

    const ready = signals.filter(x => x.ready);

    res.json({
        success: true,
        count: ready.length,
        signals: ready
    });
});

app.get("/api/vapid-public-key", (req, res) => {

    res.json({
        publicKey: process.env.VAPID_PUBLIC_KEY || null
    });
});

app.post("/api/subscribe", (req, res) => {

    const subscription =
        req.body.subscription || req.body;

    if (!subscription.endpoint) {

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

app.post("/api/test-push", async (req, res) => {

    if (!pushConfigured) {

        return res.status(400).json({
            success: false,
            error: "VAPID not configured"
        });
    }

    let sent = 0;

    for (const sub of subscriptions) {

        try {

            await webpush.sendNotification(
                sub,
                JSON.stringify({
                    title: "🧪 FAR Trader V8.5",
                    body: "آزمایش اعلان با موفقیت انجام شد."
                })
            );

            sent++;

        } catch (error) {

            console.log(error.message);
        }
    }

    res.json({
        success: true,
        sent
    });
});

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
        message: "Scan started"
    });
});

// ======================================================
// START SERVER
// ======================================================

app.listen(PORT, () => {

    console.log("--------------------------------");
    console.log("FAR TRADER V8.5");
    console.log("BYBIT FUTURES SCANNER");
    console.log("PORT:", PORT);
    console.log("PUSH:", pushConfigured);
    console.log("--------------------------------");

    runScan();

    setInterval(
        runScan,
        CONFIG.INTERVAL
    );
});
