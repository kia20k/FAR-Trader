// ======================================================
// FAR TRADER V8.2 PROFESSIONAL
// BYBIT USDT PERPETUAL FUTURES
// 100 SYMBOL AUTO SCANNER
// TREND 1H | STRUCTURE 15M | ENTRY 5M
// ======================================================

const express = require("express");
const cors = require("cors");
const webpush = require("web-push");
require("dotenv").config();

const app = express();

app.use(cors());
app.use(express.json({ limit: "1mb" }));

const PORT = process.env.PORT || 3000;
const BYBIT = "https://api.bybit.com";

const VERSION = "8.2";

const SCAN_INTERVAL = 60000;

const MAX_SYMBOLS = 100;
const MIN_TURNOVER = 5000000;

const MIN_SCORE = 80;
const SPECIAL_SCORE = 92;

const CONCURRENCY = 8;

const SIGNAL_COOLDOWN = 30 * 60 * 1000;

let signals = [];
let history = [];

let lastScan = null;
let scanning = false;
let lastError = null;

let scanCount = 0;
let scannedSymbols = 0;

let instrumentCache = [];
let instrumentCacheTime = 0;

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

    return values.reduce((a, b) => a + b, 0)
        / values.length;
}

function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
}

function safeNumber(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
}

// ======================================================
// BYBIT REQUEST
// ======================================================

async function apiRequest(url, retries = 3) {

    for (let attempt = 0; attempt < retries; attempt++) {

        try {

            const response = await fetch(url, {
                signal: AbortSignal.timeout(15000),
                headers: {
                    "User-Agent": "FAR-Trader-V8.2"
                }
            });

            if (!response.ok) {
                throw new Error(
                    "Bybit HTTP " + response.status
                );
            }

            const data = await response.json();

            if (data.retCode !== 0) {
                throw new Error(
                    data.retMsg || "Bybit API error"
                );
            }

            return data.result;

        } catch (error) {

            if (attempt === retries - 1) {
                throw error;
            }

            await sleep(500 * (attempt + 1));
        }
    }
}

// ======================================================
// CONCURRENCY
// ======================================================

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
                    "Worker:",
                    error.message
                );

                results[current] = null;
            }
        }
    }

    await Promise.all(
        Array.from(
            {
                length: Math.min(limit, items.length)
            },
            () => worker()
        )
    );

    return results;
}

// ======================================================
// INSTRUMENTS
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
            `${BYBIT}/v5/market/instruments-info` +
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

        await sleep(200);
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
// TOP 100 VOLUME SYMBOLS
// ======================================================

async function getTopSymbols() {

    const instruments = await getInstruments();

    const result = await apiRequest(
        `${BYBIT}/v5/market/tickers?category=linear`
    );

    const allowed = new Set(
        instruments.map(item => item.symbol)
    );

    return (result.list || [])

        .filter(item =>

            allowed.has(item.symbol) &&

            safeNumber(item.turnover24h) >=
            MIN_TURNOVER &&

            safeNumber(item.lastPrice) > 0

        )

        .sort((a, b) =>

            safeNumber(b.turnover24h) -
            safeNumber(a.turnover24h)

        )

        .slice(0, MAX_SYMBOLS)

        .map(item => ({

            symbol: item.symbol,

            price: safeNumber(item.lastPrice),

            turnover: safeNumber(item.turnover24h),

            change24h:
                safeNumber(item.price24hPcnt) * 100

        }));
}

// ======================================================
// CANDLES
// ======================================================

async function getCandles(symbol, interval, limit = 120) {

    const url =
        `${BYBIT}/v5/market/kline` +
        `?category=linear` +
        `&symbol=${encodeURIComponent(symbol)}` +
        `&interval=${interval}` +
        `&limit=${limit}`;

    const result = await apiRequest(url);

    const intervalMs =
        Number(interval) * 60 * 1000;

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

    return average(
        ranges.slice(-period)
    );
}

// ======================================================
// SUPPORT / RESISTANCE
// ======================================================

function getLevels(candles) {

    const recent = candles.slice(-41, -1);

    if (!recent.length) {
        return {
            support: 0,
            resistance: 0
        };
    }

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
// TREND
// ======================================================

function getTrend(candles) {

    const closes = candles.map(c => c.close);

    const e20 = ema(closes, 20);
    const e50 = ema(closes, 50);

    const price = closes[closes.length - 1];

    if (!e20 || !e50) return "NEUTRAL";

    if (price > e20 && e20 > e50) {
        return "BULLISH";
    }

    if (price < e20 && e20 < e50) {
        return "BEARISH";
    }

    return "NEUTRAL";
}

// ======================================================
// VOLUME
// ======================================================

function checkVolume(candles) {

    const last = candles[candles.length - 1];

    const previous = candles.slice(-21, -1);

    const avg = average(
        previous.map(c => c.volume)
    );

    if (!avg) return false;

    return last.volume >= avg * 1.3;
}

// ======================================================
// FALSE BREAKOUT DETECTION
// ======================================================

function detectFakeBreakout(candles) {

    if (candles.length < 25) return false;

    const last = candles[candles.length - 1];

    const previous = candles.slice(-21, -1);

    const high = Math.max(
        ...previous.map(c => c.high)
    );

    const low = Math.min(
        ...previous.map(c => c.low)
    );

    const range = last.high - last.low;

    if (range <= 0) return false;

    const upperWick =
        last.high - Math.max(last.open, last.close);

    const lowerWick =
        Math.min(last.open, last.close) - last.low;

    const failedBullBreak =
        last.high > high &&
        last.close < high &&
        upperWick / range > 0.35;

    const failedBearBreak =
        last.low < low &&
        last.close > low &&
        lowerWick / range > 0.35;

    return failedBullBreak || failedBearBreak;
}

// ======================================================
// PULLBACK
// ======================================================

function detectPullback(candles, side, atrValue) {

    if (candles.length < 60 || !atrValue) {
        return false;
    }

    const closes = candles.map(c => c.close);

    const e20 = ema(closes, 20);
    const e50 = ema(closes, 50);

    if (!e20 || !e50) return false;

    const recent = candles.slice(-5, -1);

    const last = candles[candles.length - 1];

    const tolerance = atrValue * 0.35;

    if (side === "BUY") {

        const touched = recent.some(c =>

            c.low <= e20 + tolerance &&
            c.low >= e50 - tolerance

        );

        return (

            touched &&

            last.close > last.open &&

            last.close > e20

        );
    }

    if (side === "SELL") {

        const touched = recent.some(c =>

            c.high >= e20 - tolerance &&
            c.high <= e50 + tolerance

        );

        return (

            touched &&

            last.close < last.open &&

            last.close < e20

        );
    }

    return false;
}

// ======================================================
// CANDLE CONFIRMATION
// ======================================================

function candleConfirmation(candles, side) {

    if (candles.length < 3) return false;

    const last = candles[candles.length - 1];

    const previous = candles[candles.length - 2];

    if (side === "BUY") {

        return (

            last.close > last.open &&

            last.close > previous.high &&

            last.close > previous.close

        );
    }

    if (side === "SELL") {

        return (

            last.close < last.open &&

            last.close < previous.low &&

            last.close < previous.close

        );
    }

    return false;
}

// ======================================================
// LATE ENTRY FILTER
// ======================================================

function isLateEntry(candles, atrValue, change24h) {

    if (!atrValue) return true;

    const closes = candles.map(c => c.close);

    const e20 = ema(closes, 20);

    const price = closes[closes.length - 1];

    if (!e20) return true;

    const extension =
        Math.abs(price - e20) / atrValue;

    if (extension > 1.8) return true;

    if (Math.abs(change24h) > 35) return true;

    return false;
}

// ======================================================
// RSI FILTER
// ======================================================

function validRSI(value, side) {

    if (side === "BUY") {
        return value >= 45 && value <= 68;
    }

    if (side === "SELL") {
        return value >= 32 && value <= 55;
    }

    return false;
}

// ======================================================
// ANALYSIS ENGINE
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

        const closes15 = m15.map(c => c.close);

        const closes5 = m5.map(c => c.close);

        const e20 = ema(closes5, 20);

        const e50 = ema(closes5, 50);

        const rsi15 = rsi(closes15);

        const rsi5 = rsi(closes5);

        const levels = getLevels(m15);

        const atr15 = atr(m15);

        const atr5 = atr(m5);

        const last = m5[m5.length - 1];

        const entryPrice = last.close;

        if (
            !atr15 ||
            !atr5 ||
            !e20 ||
            !e50 ||
            !entryPrice
        ) {
            return null;
        }

        const volumeStrong = checkVolume(m5);

        const fakeBreakout =
            detectFakeBreakout(m5);

        const buyPullback =
            detectPullback(m5, "BUY", atr5);

        const sellPullback =
            detectPullback(m5, "SELL", atr5);

        const buyCandle =
            candleConfirmation(m5, "BUY");

        const sellCandle =
            candleConfirmation(m5, "SELL");

        let buyScore = 0;

        let sellScore = 0;

        // 1H TREND - 25

        if (trend1H === "BULLISH") buyScore += 25;

        if (trend1H === "BEARISH") sellScore += 25;

        // 15M TREND - 20

        if (trend15M === "BULLISH") buyScore += 20;

        if (trend15M === "BEARISH") sellScore += 20;

        // 5M EMA - 15

        if (
            entryPrice > e20 &&
            e20 > e50
        ) {
            buyScore += 15;
        }

        if (
            entryPrice < e20 &&
            e20 < e50
        ) {
            sellScore += 15;
        }

        // RSI - 10

        if (validRSI(rsi15, "BUY")) buyScore += 5;

        if (validRSI(rsi5, "BUY")) buyScore += 5;

        if (validRSI(rsi15, "SELL")) sellScore += 5;

        if (validRSI(rsi5, "SELL")) sellScore += 5;

        // PULLBACK - 10

        if (buyPullback) buyScore += 10;

        if (sellPullback) sellScore += 10;

        // CANDLE - 10

        if (buyCandle) buyScore += 10;

        if (sellCandle) sellScore += 10;

        // VOLUME - 5

        if (volumeStrong) {

            if (last.close > last.open) {
                buyScore += 5;
            }

            if (last.close < last.open) {
                sellScore += 5;
            }
        }

        // SUPPORT / RESISTANCE - 5

        const supportDistance =
            Math.abs(entryPrice - levels.support) /
            entryPrice;

        const resistanceDistance =
            Math.abs(levels.resistance - entryPrice) /
            entryPrice;

        if (supportDistance < 0.006) {
            buyScore += 5;
        }

        if (resistanceDistance < 0.006) {
            sellScore += 5;
        }

        buyScore = clamp(buyScore, 0, 100);

        sellScore = clamp(sellScore, 0, 100);

        // SIDE SELECTION

        let side = "WAIT";

        let score = Math.max(
            buyScore,
            sellScore
        );

        const buyValid =

            buyScore >= MIN_SCORE &&

            buyScore > sellScore &&

            trend1H === "BULLISH" &&

            trend15M === "BULLISH" &&

            trend5M === "BULLISH" &&

            buyPullback &&

            buyCandle &&

            volumeStrong;

        const sellValid =

            sellScore >= MIN_SCORE &&

            sellScore > buyScore &&

            trend1H === "BEARISH" &&

            trend15M === "BEARISH" &&

            trend5M === "BEARISH" &&

            sellPullback &&

            sellCandle &&

            volumeStrong;

        if (!fakeBreakout) {

            if (buyValid) side = "BUY";

            if (sellValid) side = "SELL";
        }

        // LATE ENTRY PROTECTION

        if (
            side !== "WAIT" &&
            isLateEntry(
                m5,
                atr5,
                item.change24h
            )
        ) {
            side = "WAIT";
        }

        // RISK MANAGEMENT

        let entry = 0;
        let stopLoss = 0;

        let takeProfit1 = 0;
        let takeProfit2 = 0;
        let takeProfit3 = 0;

        let riskReward = 0;

        if (side === "BUY") {

            entry = entryPrice;

            const swingLow = Math.min(
                ...m5.slice(-11, -1).map(c => c.low)
            );

            stopLoss = Math.min(
                swingLow - atr5 * 0.25,
                entry - atr5
            );

            const risk = entry - stopLoss;

            const rewardRoom =
                levels.resistance - entry;

            if (
                risk <= 0 ||
                stopLoss <= 0 ||
                rewardRoom < risk * 1.2
            ) {
                side = "WAIT";
            } else {

                takeProfit1 = entry + risk;
                takeProfit2 = entry + risk * 2;
                takeProfit3 = entry + risk * 3;

                riskReward = 3;
            }
        }

        if (side === "SELL") {

            entry = entryPrice;

            const swingHigh = Math.max(
                ...m5.slice(-11, -1).map(c => c.high)
            );

            stopLoss = Math.max(
                swingHigh + atr5 * 0.25,
                entry + atr5
            );

            const risk = stopLoss - entry;

            const rewardRoom =
                entry - levels.support;

            if (
                risk <= 0 ||
                rewardRoom < risk * 1.2
            ) {
                side = "WAIT";
            } else {

                takeProfit1 = entry - risk;
                takeProfit2 = entry - risk * 2;
                takeProfit3 = entry - risk * 3;

                riskReward = 3;
            }
        }

        if (side === "WAIT") {

            entry = 0;
            stopLoss = 0;

            takeProfit1 = 0;
            takeProfit2 = 0;
            takeProfit3 = 0;

            riskReward = 0;
        }

        return {

            symbol,

            side,

            score: round(score, 0),

            buyScore,

            sellScore,

            price: round(item.price),

            entry: round(entry),

            stopLoss: round(stopLoss),

            takeProfit1: round(takeProfit1),

            takeProfit2: round(takeProfit2),

            takeProfit3: round(takeProfit3),

            riskReward,

            support: round(levels.support),

            resistance: round(levels.resistance),

            trend1H,

            trend15M,

            trend5M,

            rsi15M: round(rsi15, 2),

            rsi5M: round(rsi5, 2),

            volumeStrong,

            fakeBreakout,

            pullbackConfirmed:
                side === "BUY"
                    ? buyPullback
                    : side === "SELL"
                        ? sellPullback
                        : false,

            candleConfirmed:
                side === "BUY"
                    ? buyCandle
                    : side === "SELL"
                        ? sellCandle
                        : false,

            turnover24h: round(item.turnover, 0),

            change24h: round(item.change24h, 2),

            candleTime: last.time,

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

    for (const [id, subscription] of subscriptions) {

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
// NOTIFICATIONS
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

            ? `⭐ FAR Trader V8.2 | ${signal.side} ویژه`

            : `FAR Trader V8.2 | ${signal.side}`;

        const message =

            `${signal.symbol}` +
            ` | امتیاز: ${signal.score}` +
            ` | ورود: ${signal.entry}` +
            ` | SL: ${signal.stopLoss}` +
            ` | TP1: ${signal.takeProfit1}` +
            ` | TP2: ${signal.takeProfit2}` +
            ` | TP3: ${signal.takeProfit3}`;

        await sendPush(title, message);
    }
}

// ======================================================
// SCANNER
// ======================================================

async function scanMarket() {

    if (scanning) return;

    scanning = true;

    lastError = null;

    console.log("FAR Trader V8.2 scanning...");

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

        scannedSymbols = topSymbols.length;

        history.unshift({

            time: new Date().toISOString(),

            count: valid.length,

            strongSignals: valid.filter(

                s => s.side !== "WAIT"

            ).length,

            specialSignals: valid.filter(

                s =>
                    s.side !== "WAIT" &&
                    s.score >= SPECIAL_SCORE

            ).length

        });

        history = history.slice(0, 100);

        lastScan = new Date().toISOString();

        scanCount++;

        await notifyNewSignals(newSignals);

        console.log(

            "V8.2 completed:",

            valid.length,

            "symbols",

            "| Active:",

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
// ROOT
// ======================================================

app.get("/", (req, res) => {

    res.send(`

    <!DOCTYPE html>
    <html lang="fa" dir="rtl">

    <head>

        <meta charset="UTF-8">

        <meta name="viewport"
              content="width=device-width, initial-scale=1">

        <title>FAR Trader V8.2</title>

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

            <h1>FAR Trader V8.2 🚀</h1>

            <h2 class="green">
                Backend Online
            </h2>

            <p>Professional Futures Scanner</p>

            <p>Bybit USDT Perpetual</p>

            <p>Top 100 Volume Symbols</p>

            <p>Trend 1H | Structure 15M | Entry 5M</p>

            <p>Auto Scan: 60 Seconds</p>

            <a href="/api/status">API Status</a>

            <a href="/api/signals">API Signals</a>

            <a href="/api/strong-signals">Strong Signals</a>

            <a href="/api/special-signals">Special Signals</a>

        </div>

    </body>

    </html>

    `);

});

// ======================================================
// STATUS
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
            s => s.side !== "WAIT" &&
            s.score >= MIN_SCORE
        ).length,

        specialSignals: signals.filter(
            s =>
                s.side !== "WAIT" &&
                s.score >= SPECIAL_SCORE
        ).length,

        symbols: scannedSymbols,

        scanCount,

        pushConfigured: Boolean(
            VAPID_PUBLIC_KEY &&
            VAPID_PRIVATE_KEY
        ),

        subscriptions: subscriptions.size,

        interval: SCAN_INTERVAL,

        maxSymbols: MAX_SYMBOLS,

        minScore: MIN_SCORE,

        specialScore: SPECIAL_SCORE

    });

});

// ======================================================
// SIGNALS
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
// STRONG SIGNALS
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
// SPECIAL SIGNALS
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
// HISTORY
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

        message: "V8.2 scan started"

    });

});

// ======================================================
// PUSH KEY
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
// START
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
