// ======================================================
// FAR TRADER V7.0 PROFESSIONAL
// BYBIT USDT PERPETUAL FUTURES SCANNER
// Trend 1H | Structure 15M | Entry 5M
// ======================================================

const express = require("express");
const cors = require("cors");
const webpush = require("web-push");
require("dotenv").config();

const app = express();

app.use(cors());
app.use(express.json({ limit: "1mb" }));

const PORT = process.env.PORT || 3000;

const BYBIT_URL = "https://api.bybit.com";

const VERSION = "7.0";

const SCAN_INTERVAL = 60000;

const MAX_SYMBOLS = 20;

const MIN_TURNOVER = 10000000;

const MIN_SCORE = 80;

const SPECIAL_SCORE = 90;

const CONCURRENCY = 4;

const SIGNAL_COOLDOWN = 30 * 60 * 1000;

let signals = [];

let history = [];

let lastScan = null;

let scanning = false;

let lastError = null;

let instrumentCache = [];

let instrumentCacheTime = 0;

let scanCount = 0;

const subscriptions = new Map();

const notificationHistory = new Map();

// ======================================================
// PUSH CONFIGURATION
// ======================================================

const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY;

const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY;

if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
    webpush.setVapidDetails(
        "mailto:admin@example.com",
        VAPID_PUBLIC_KEY,
        VAPID_PRIVATE_KEY
    );
}

// ======================================================
// HELPERS
// ======================================================

const sleep = ms =>
    new Promise(resolve => setTimeout(resolve, ms));

function round(value, digits = 8) {
    if (!Number.isFinite(value)) return 0;

    return Number(value.toFixed(digits));
}

function average(values) {
    if (!values.length) return 0;

    return values.reduce((a, b) => a + b, 0) /
        values.length;
}

async function apiRequest(url) {

    const response = await fetch(url, {
        signal: AbortSignal.timeout(15000),

        headers: {
            "User-Agent": "FAR-Trader-V7"
        }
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

async function mapLimit(items, limit, callback) {

    const results = new Array(items.length);

    let index = 0;

    async function worker() {

        while (true) {

            const current = index++;

            if (current >= items.length) return;

            try {
                results[current] =
                    await callback(items[current]);

            } catch (error) {

                console.error(
                    "Worker error:",
                    error.message
                );

                results[current] = null;
            }
        }
    }

    await Promise.all(
        Array.from(
            { length: Math.min(limit, items.length) },
            () => worker()
        )
    );

    return results;
}

// ======================================================
// BYBIT INSTRUMENTS
// ======================================================

async function getInstruments() {

    if (
        instrumentCache.length &&
        Date.now() - instrumentCacheTime <
        6 * 60 * 60 * 1000
    ) {
        return instrumentCache;
    }

    let cursor = "";

    let all = [];

    for (let page = 0; page < 10; page++) {

        let url =
            `${BYBIT_URL}/v5/market/instruments-info` +
            `?category=linear&limit=1000`;

        if (cursor) {
            url += "&cursor=" +
                encodeURIComponent(cursor);
        }

        const result = await apiRequest(url);

        const list = result.list || [];

        all.push(...list);

        cursor = result.nextPageCursor;

        if (!cursor || !list.length) break;

        await sleep(150);
    }

    instrumentCache = all.filter(item =>

        item.status === "Trading" &&

        item.quoteCoin === "USDT" &&

        item.contractType === "LinearPerpetual"

    );

    instrumentCacheTime = Date.now();

    return instrumentCache;
}

// ======================================================
// TOP VOLUME FUTURES
// ======================================================

async function getTopSymbols() {

    const instruments = await getInstruments();

    const result = await apiRequest(
        `${BYBIT_URL}/v5/market/tickers?category=linear`
    );

    const allowed = new Set(
        instruments.map(item => item.symbol)
    );

    return (result.list || [])

        .filter(item =>

            allowed.has(item.symbol) &&

            Number(item.turnover24h) >= MIN_TURNOVER &&

            Number(item.lastPrice) > 0

        )

        .sort((a, b) =>

            Number(b.turnover24h) -
            Number(a.turnover24h)

        )

        .slice(0, MAX_SYMBOLS)

        .map(item => ({

            symbol: item.symbol,

            price: Number(item.lastPrice),

            turnover: Number(item.turnover24h),

            change24h:
                Number(item.price24hPcnt) * 100

        }));
}

// ======================================================
// CANDLE DATA
// ======================================================

async function getCandles(symbol, interval, limit = 150) {

    const url =
        `${BYBIT_URL}/v5/market/kline` +
        `?category=linear` +
        `&symbol=${symbol}` +
        `&interval=${interval}` +
        `&limit=${limit}`;

    const result = await apiRequest(url);

    const intervalMs = Number(interval) * 60 * 1000;

    const now = Date.now();

    return (result.list || [])

        .map(item => ({

            time: Number(item[0]),

            open: Number(item[1]),

            high: Number(item[2]),

            low: Number(item[3]),

            close: Number(item[4]),

            volume: Number(item[5]),

            turnover: Number(item[6])

        }))

        .filter(candle =>

            candle.time + intervalMs <= now

        )

        .sort((a, b) => a.time - b.time);
}

// ======================================================
// EMA
// ======================================================

function ema(values, period) {

    if (values.length < period) return null;

    const multiplier = 2 / (period + 1);

    let result = average(
        values.slice(0, period)
    );

    for (let i = period; i < values.length; i++) {

        result =
            (values[i] - result) * multiplier +
            result;
    }

    return result;
}

// ======================================================
// RSI
// ======================================================

function rsi(values, period = 14) {

    if (values.length <= period) return 50;

    let gains = 0;

    let losses = 0;

    for (let i = 1; i <= period; i++) {

        const change =
            values[i] - values[i - 1];

        if (change > 0) gains += change;

        else losses -= change;
    }

    let avgGain = gains / period;

    let avgLoss = losses / period;

    for (
        let i = period + 1;
        i < values.length;
        i++
    ) {

        const change =
            values[i] - values[i - 1];

        avgGain =
            (
                avgGain * (period - 1) +
                Math.max(change, 0)
            ) / period;

        avgLoss =
            (
                avgLoss * (period - 1) +
                Math.max(-change, 0)
            ) / period;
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

                Math.abs(
                    current.high - previous.close
                ),

                Math.abs(
                    current.low - previous.close
                )

            )
        );
    }

    return average(
        ranges.slice(-period)
    );
}

// ======================================================
// SUPPORT / RESISTANCE
// ======================================================

function getLevels(candles) {

    const recent = candles.slice(-30);

    return {

        support: Math.min(
            ...recent.map(c => c.low)
        ),

        resistance: Math.max(
            ...recent.map(c => c.high)
        )
    };
}

// ======================================================
// VOLUME
// ======================================================

function averageVolume(candles, period = 20) {

    return average(
        candles.slice(-period).map(c => c.volume)
    );
}

// ======================================================
// TREND
// ======================================================

function getTrend(candles) {

    const closes = candles.map(c => c.close);

    const ema20 = ema(closes, 20);

    const ema50 = ema(closes, 50);

    const price = closes[closes.length - 1];

    if (!ema20 || !ema50) return "NEUTRAL";

    if (
        price > ema20 &&
        ema20 > ema50
    ) {
        return "BULLISH";
    }

    if (
        price < ema20 &&
        ema20 < ema50
    ) {
        return "BEARISH";
    }

    return "NEUTRAL";
}

// ======================================================
// CANDLE CONFIRMATION
// ======================================================

function candleDirection(candle) {

    if (candle.close > candle.open) return "BUY";

    if (candle.close < candle.open) return "SELL";

    return "NEUTRAL";
}

// ======================================================
// ANALYZE SYMBOL
// ======================================================

async function analyzeSymbol(item) {

    try {

        const symbol = item.symbol;

        const [h1, m15, m5] = await Promise.all([

            getCandles(symbol, "60", 120),

            getCandles(symbol, "15", 120),

            getCandles(symbol, "5", 120)

        ]);

        if (
            h1.length < 60 ||
            m15.length < 60 ||
            m5.length < 60
        ) {
            return null;
        }

        const trend1H = getTrend(h1);

        const trend15M = getTrend(m15);

        const trend5M = getTrend(m5);

        const closes15 =
            m15.map(c => c.close);

        const closes5 =
            m5.map(c => c.close);

        const ema20_5 = ema(closes5, 20);

        const ema50_5 = ema(closes5, 50);

        const rsi15 = rsi(closes15);

        const rsi5 = rsi(closes5);

        const levels = getLevels(m15);

        const atrValue = atr(m15);

        const last5 = m5[m5.length - 1];

        const previous5 = m5[m5.length - 2];

        const entryPrice = last5.close;

        if (
            !atrValue ||
            !entryPrice ||
            !ema20_5 ||
            !ema50_5
        ) {
            return null;
        }

        const avgVol = averageVolume(
            m5.slice(0, -1),
            20
        );

        const volumeStrong =
            avgVol > 0 &&
            last5.volume > avgVol * 1.2;

        const bullishCandle =

            last5.close > last5.open &&

            last5.close > previous5.high;

        const bearishCandle =

            last5.close < last5.open &&

            last5.close < previous5.low;

        let buyScore = 0;

        let sellScore = 0;

        // ----------------------------------------------
        // 1H TREND : 25
        // ----------------------------------------------

        if (trend1H === "BULLISH") {

            buyScore += 25;

        }

        if (trend1H === "BEARISH") {

            sellScore += 25;

        }

        // ----------------------------------------------
        // 15M STRUCTURE : 20
        // ----------------------------------------------

        if (trend15M === "BULLISH") {

            buyScore += 20;

        }

        if (trend15M === "BEARISH") {

            sellScore += 20;

        }

        // ----------------------------------------------
        // 5M EMA : 10
        // ----------------------------------------------

        if (
            entryPrice > ema20_5 &&
            ema20_5 > ema50_5
        ) {

            buyScore += 10;

        }

        if (
            entryPrice < ema20_5 &&
            ema20_5 < ema50_5
        ) {

            sellScore += 10;

        }

        // ----------------------------------------------
        // RSI 15M : 10
        // ----------------------------------------------

        if (
            rsi15 >= 50 &&
            rsi15 <= 68
        ) {

            buyScore += 10;

        }

        if (
            rsi15 < 50 &&
            rsi15 >= 32
        ) {

            sellScore += 10;

        }

        // ----------------------------------------------
        // RSI 5M : 10
        // ----------------------------------------------

        if (
            rsi5 >= 45 &&
            rsi5 <= 68
        ) {

            buyScore += 10;

        }

        if (
            rsi5 <= 55 &&
            rsi5 >= 32
        ) {

            sellScore += 10;

        }

        // ----------------------------------------------
        // CANDLE CONFIRMATION : 10
        // ----------------------------------------------

        if (bullishCandle) {

            buyScore += 10;

        }

        if (bearishCandle) {

            sellScore += 10;

        }

        // ----------------------------------------------
        // VOLUME : 5
        // ----------------------------------------------

        if (volumeStrong) {

            if (last5.close > last5.open) {

                buyScore += 5;

            }

            if (last5.close < last5.open) {

                sellScore += 5;

            }

        }

        // ----------------------------------------------
        // SUPPORT / RESISTANCE : 5
        // ----------------------------------------------

        const distanceSupport =
            Math.abs(
                entryPrice - levels.support
            ) / entryPrice;

        const distanceResistance =
            Math.abs(
                levels.resistance - entryPrice
            ) / entryPrice;

        if (distanceSupport < 0.006) {

            buyScore += 5;

        }

        if (distanceResistance < 0.006) {

            sellScore += 5;

        }

        // ----------------------------------------------
        // FINAL SIGNAL
        // ----------------------------------------------

        let side = "WAIT";

        let score = Math.max(
            buyScore,
            sellScore
        );

        if (

            buyScore >= MIN_SCORE &&

            buyScore > sellScore &&

            trend1H === "BULLISH" &&

            bullishCandle

        ) {

            side = "BUY";

            score = buyScore;

        } else if (

            sellScore >= MIN_SCORE &&

            sellScore > buyScore &&

            trend1H === "BEARISH" &&

            bearishCandle

        ) {

            side = "SELL";

            score = sellScore;

        }

        // ----------------------------------------------
        // RISK MANAGEMENT
        // ----------------------------------------------

        let entry = 0;

        let stopLoss = 0;

        let takeProfit1 = 0;

        let takeProfit2 = 0;

        let riskReward = 0;

        if (side === "BUY") {

            entry = entryPrice;

            stopLoss = Math.min(

                levels.support - atrValue * 0.25,

                entry - atrValue

            );

            if (stopLoss <= 0 || stopLoss >= entry) {

                side = "WAIT";

                score = Math.max(buyScore, sellScore);

            } else {

                const risk = entry - stopLoss;

                takeProfit1 = entry + risk * 1.5;

                takeProfit2 = entry + risk * 2.5;

                riskReward = 2.5;

            }
        }

        if (side === "SELL") {

            entry = entryPrice;

            stopLoss = Math.max(

                levels.resistance + atrValue * 0.25,

                entry + atrValue

            );

            const risk = stopLoss - entry;

            if (risk <= 0) {

                side = "WAIT";

                score = Math.max(buyScore, sellScore);

            } else {

                takeProfit1 = entry - risk * 1.5;

                takeProfit2 = entry - risk * 2.5;

                riskReward = 2.5;

            }
        }

        // ----------------------------------------------
        // RESULT
        // ----------------------------------------------

        return {

            symbol,

            side,

            score: round(score, 0),

            price: round(item.price),

            entry: round(entry),

            stopLoss: round(stopLoss),

            takeProfit1: round(takeProfit1),

            takeProfit2: round(takeProfit2),

            riskReward,

            support: round(levels.support),

            resistance: round(levels.resistance),

            trend1H,

            trend15M,

            trend5M,

            rsi15M: round(rsi15, 2),

            rsi5M: round(rsi5, 2),

            volumeStrong,

            turnover24h: round(item.turnover, 0),

            change24h: round(item.change24h, 2),

            candleTime: last5.time,

            updatedAt: new Date().toISOString()

        };

    } catch (error) {

        console.error(
            "Analysis error:",
            item.symbol,
            error.message
        );

        return null;
    }
}

// ======================================================
// PUSH NOTIFICATIONS
// ======================================================

async function sendPush(title, message) {

    if (
        !VAPID_PUBLIC_KEY ||
        !VAPID_PRIVATE_KEY
    ) {
        return;
    }

    const payload = JSON.stringify({

        title,

        body: message,

        icon: "./icon-192.png",

        badge: "./icon-192.png"

    });

    for (
        const [id, subscription]
        of subscriptions.entries()
    ) {

        try {

            await webpush.sendNotification(
                subscription,
                payload
            );

        } catch (error) {

            if (
                error.statusCode === 404 ||
                error.statusCode === 410
            ) {

                subscriptions.delete(id);

            }

            console.error(
                "Push error:",
                error.message
            );
        }
    }
}

// ======================================================
// NEW SIGNAL NOTIFICATION
// ======================================================

async function notifyNewSignals(newSignals) {

    for (const signal of newSignals) {

        if (signal.side === "WAIT") continue;

        const key =
            signal.symbol + "_" + signal.side;

        const previousTime =
            notificationHistory.get(key) || 0;

        if (
            Date.now() - previousTime <
            SIGNAL_COOLDOWN
        ) {
            continue;
        }

        notificationHistory.set(
            key,
            Date.now()
        );

        const special =
            signal.score >= SPECIAL_SCORE;

        const title = special

            ? `⭐ FAR Trader | ${signal.side} ویژه`

            : signal.side === "BUY"

                ? "🟢 FAR Trader | BUY"

                : "🔴 FAR Trader | SELL";

        const message =

            `${signal.symbol} | امتیاز ${signal.score}` +

            ` | ورود: ${signal.entry}` +

            ` | حد ضرر: ${signal.stopLoss}` +

            ` | هدف اول: ${signal.takeProfit1}` +

            ` | هدف دوم: ${signal.takeProfit2}`;

        await sendPush(title, message);
    }
}

// ======================================================
// MARKET SCANNER
// ======================================================

async function scanMarket() {

    if (scanning) return;

    scanning = true;

    lastError = null;

    console.log(
        "FAR Trader V7.0 scanning..."
    );

    try {

        const topSymbols = await getTopSymbols();

        const results = await mapLimit(

            topSymbols,

            CONCURRENCY,

            analyzeSymbol

        );

        const valid = results

            .filter(Boolean)

            .sort((a, b) => b.score - a.score);

        const previousMap = new Map(

            signals.map(s => [
                s.symbol,
                s.side
            ])

        );

        const newSignals = valid.filter(signal =>

            signal.side !== "WAIT" &&

            previousMap.get(signal.symbol) !==
            signal.side

        );

        signals = valid;

        history.unshift({

            time: new Date().toISOString(),

            count: valid.length,

            strongSignals: valid.filter(

                s => s.side !== "WAIT"

            ).length,

            specialSignals: valid.filter(

                s => s.side !== "WAIT" &&
                    s.score >= SPECIAL_SCORE

            ).length

        });

        history = history.slice(0, 100);

        lastScan = new Date().toISOString();

        scanCount++;

        await notifyNewSignals(newSignals);

        console.log(

            "Scan completed:",

            valid.length,

            "symbols",

            "| Strong:",

            valid.filter(
                s => s.side !== "WAIT"
            ).length

        );

    } catch (error) {

        lastError = error.message;

        console.error(
            "Scan failed:",
            error.message
        );

    } finally {

        scanning = false;

    }
}

// ======================================================
// ROOT PAGE
// ======================================================

app.get("/", (req, res) => {

    res.send(`

    <!DOCTYPE html>

    <html lang="en">

    <head>

        <meta charset="UTF-8">

        <meta name="viewport"
              content="width=device-width, initial-scale=1">

        <title>FAR Trader V7.0</title>

        <style>

            body {
                background: #08111f;
                color: white;
                font-family: Arial;
                text-align: center;
                padding: 30px 15px;
            }

            .box {
                background: #142238;
                padding: 25px;
                border-radius: 15px;
                max-width: 500px;
                margin: auto;
            }

            .green {
                color: #22d3a6;
            }

            a {
                color: #22d3a6;
                display: block;
                margin: 15px;
            }

        </style>

    </head>

    <body>

        <div class="box">

            <h1>FAR Trader V7.0 🚀</h1>

            <h2 class="green">
                Backend Online
            </h2>

            <p>Professional Futures Scanner</p>

            <p>Bybit USDT Perpetual</p>

            <p>Trend 1H | Structure 15M | Entry 5M</p>

            <p>Auto Scan: 60 Seconds</p>

            <a href="/api/status">
                API Status
            </a>

            <a href="/api/signals">
                API Signals
            </a>

            <a href="/api/strong-signals">
                Strong Signals
            </a>

        </div>

    </body>

    </html>

    `);

});

// ======================================================
// API STATUS
// ======================================================

app.get("/api/status", (req, res) => {

    res.json({

        online: true,

        version: VERSION,

        scanning,

        lastScan,

        error: lastError,

        signalCount: signals.length,

        strongSignals: signals.filter(

            s => s.side !== "WAIT"

        ).length,

        specialSignals: signals.filter(

            s => s.side !== "WAIT" &&
                s.score >= SPECIAL_SCORE

        ).length,

        symbols: signals.length,

        scanCount,

        pushConfigured: Boolean(

            VAPID_PUBLIC_KEY &&
            VAPID_PRIVATE_KEY

        ),

        subscriptions: subscriptions.size,

        interval: SCAN_INTERVAL

    });

});

// ======================================================
// API SIGNALS
// ======================================================

app.get("/api/signals", (req, res) => {

    res.json({

        success: true,

        version: VERSION,

        lastScan,

        scanning,

        count: signals.length,

        signals

    });

});

// ======================================================
// API STRONG SIGNALS
// ======================================================

app.get("/api/strong-signals", (req, res) => {

    const strong = signals.filter(

        s =>

            s.side !== "WAIT" &&

            s.score >= MIN_SCORE

    );

    res.json({

        success: true,

        count: strong.length,

        signals: strong

    });

});

// ======================================================
// API SPECIAL SIGNALS
// ======================================================

app.get("/api/special-signals", (req, res) => {

    const special = signals.filter(

        s =>

            s.side !== "WAIT" &&

            s.score >= SPECIAL_SCORE

    );

    res.json({

        success: true,

        count: special.length,

        signals: special

    });

});

// ======================================================
// API HISTORY
// ======================================================

app.get("/api/history", (req, res) => {

    res.json({

        success: true,

        history

    });

});

// ======================================================
// MANUAL SCAN
// ======================================================

app.post("/api/scan", (req, res) => {

    if (scanning) {

        return res.json({

            success: false,

            message: "Scan already running"

        });

    }

    scanMarket();

    res.json({

        success: true,

        message: "Scan started"

    });

});

// ======================================================
// PUSH PUBLIC KEY
// ======================================================

app.get("/api/push/public-key", (req, res) => {

    res.json({

        publicKey: VAPID_PUBLIC_KEY || null

    });

});

// ======================================================
// PUSH SUBSCRIBE
// ======================================================

app.post("/api/push/subscribe", (req, res) => {

    if (
        !req.body ||
        !req.body.endpoint ||
        !req.body.keys
    ) {

        return res.status(400).json({

            success: false,

            message: "Invalid subscription"

        });

    }

    subscriptions.set(

        req.body.endpoint,

        req.body

    );

    res.json({

        success: true,

        message: "Push subscription saved"

    });

});

// ======================================================
// PUSH UNSUBSCRIBE
// ======================================================

app.post("/api/push/unsubscribe", (req, res) => {

    const endpoint = req.body?.endpoint;

    if (endpoint) {

        subscriptions.delete(endpoint);

    }

    res.json({

        success: true

    });

});

// ======================================================
// HEALTH
// ======================================================

app.get("/health", (req, res) => {

    res.json({

        status: "ok",

        version: VERSION,

        time: new Date().toISOString()

    });

});

// ======================================================
// START SERVER
// ======================================================

app.listen(PORT, () => {

    console.log(

        `FAR Trader V${VERSION} running on port ${PORT}`

    );

    scanMarket();

    setInterval(() => {

        scanMarket();

    }, SCAN_INTERVAL);

});
