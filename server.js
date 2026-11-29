// ======================================================
// FAR TRADER V8.4 PROFESSIONAL
// BYBIT USDT PERPETUAL FUTURES
// TOP 100 VOLUME SCANNER
// TREND 1H | STRUCTURE 15M | ENTRY 5M
// SIGNAL ONLY - NO AUTO TRADING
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

const VERSION = "8.4";

const SCAN_INTERVAL = 60000;

const MAX_SYMBOLS = 100;
const MIN_TURNOVER = 5000000;

const MIN_SCORE = 80;
const SPECIAL_SCORE = 92;

const CONCURRENCY = 6;

const SIGNAL_COOLDOWN = 30 * 60 * 1000;

const REQUEST_TIMEOUT = 12000;

const EXCLUDED_SYMBOLS = new Set([
    "XRPUSDT"
]);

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

let lastScanDuration = 0;

// ======================================================
// PUSH CONFIGURATION
// ======================================================

const VAPID_PUBLIC_KEY =
    process.env.VAPID_PUBLIC_KEY || "";

const VAPID_PRIVATE_KEY =
    process.env.VAPID_PRIVATE_KEY || "";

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

    } catch (error) {
        console.error("VAPID error:", error.message);
    }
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
    if (!values || !values.length) return 0;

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

function isValidPrice(value) {
    return Number.isFinite(value) && value > 0;
}

function isTradeSide(side) {
    return side === "BUY" || side === "SELL";
}

function tradable(signal) {

    return Boolean(
        signal &&
        isTradeSide(signal.side) &&
        signal.entry > 0 &&
        signal.stopLoss > 0 &&
        signal.takeProfit1 > 0 &&
        signal.takeProfit2 > 0 &&
        signal.takeProfit3 > 0 &&
        signal.riskReward >= 3 &&
        signal.pullbackConfirmed &&
        signal.candleConfirmed &&
        signal.volumeStrong &&
        !signal.fakeBreakout
    );
}

// ======================================================
// BYBIT REQUEST
// ======================================================

async function apiRequest(url, retries = 3) {

    let lastFailure = null;

    for (let attempt = 0; attempt < retries; attempt++) {

        try {

            const response = await fetch(url, {
                signal: AbortSignal.timeout(REQUEST_TIMEOUT),
                headers: {
                    "User-Agent": "FAR-Trader-V8.4"
                }
            });

            if (!response.ok) {
                throw new Error("Bybit HTTP " + response.status);
            }

            const data = await response.json();

            if (data.retCode !== 0) {
                throw new Error(
                    data.retMsg || "Bybit API error"
                );
            }

            return data.result;

        } catch (error) {

            lastFailure = error;

            if (attempt < retries - 1) {
                await sleep(700 * (attempt + 1));
            }
        }
    }

    throw lastFailure || new Error("Bybit request failed");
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
                    "Worker error:",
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
            url += "&cursor=" + encodeURIComponent(cursor);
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
        item.contractType === "LinearPerpetual" &&
        !EXCLUDED_SYMBOLS.has(item.symbol)

    );

    instrumentCacheTime = Date.now();

    return instrumentCache;
}

// ======================================================
// TOP VOLUME SYMBOLS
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
            !EXCLUDED_SYMBOLS.has(item.symbol) &&
            safeNumber(item.turnover24h) >= MIN_TURNOVER &&
            isValidPrice(safeNumber(item.lastPrice))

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

            candle.time + intervalMs <= now &&
            isValidPrice(candle.open) &&
            isValidPrice(candle.close) &&
            candle.high >= candle.low

        )

        .sort((a, b) => a.time - b.time);
}

// ======================================================
// EMA
// ======================================================

function ema(values, period) {

    if (!values || values.length < period) return null;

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

    if (!values || values.length <= period) return 50;

    let gains = 0;
    let losses = 0;

    for (let i = 1; i <= period; i++) {

        const change = values[i] - values[i - 1];

        if (change > 0) gains += change;
        else losses -= change;
    }

    let avgGain = gains / period;
    let avgLoss = losses / period;

    for (let i = period + 1; i < values.length; i++) {

        const change = values[i] - values[i - 1];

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

    if (!candles || candles.length < period + 1) return 0;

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

    return average(ranges.slice(-period));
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

    if (candles.length < 22) return false;

    const last = candles[candles.length - 1];

    const previous = candles.slice(-21, -1);

    const avg = average(
        previous.map(c => c.volume)
    );

    if (!avg) return false;

    return last.volume >= avg * 1.3;
}

// ======================================================
// FALSE BREAKOUT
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

    if (candles.length < 60 || !atrValue) return false;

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
// SCORE ENGINE
// ======================================================

function calculateDirectionScore(data, side) {

    let score = 0;

    if (
        side === "BUY" &&
        data.trend1H === "BULLISH"
    ) score += 25;

    if (
        side === "SELL" &&
        data.trend1H === "BEARISH"
    ) score += 25;

    if (
        side === "BUY" &&
        data.trend15M === "BULLISH"
    ) score += 20;

    if (
        side === "SELL" &&
        data.trend15M === "BEARISH"
    ) score += 20;

    if (
        side === "BUY" &&
        data.trend5M === "BULLISH"
    ) score += 15;

    if (
        side === "SELL" &&
        data.trend5M === "BEARISH"
    ) score += 15;

    if (validRSI(data.rsi15M, side)) score += 5;

    if (validRSI(data.rsi5M, side)) score += 5;

    if (data.volumeStrong) score += 5;

    return clamp(score, 0, 100);
}

function calculateReadinessScore(data, side) {

    let score = calculateDirectionScore(data, side);

    if (data.pullbackConfirmed) score += 10;

    if (data.candleConfirmed) score += 10;

    return clamp(score, 0, 100);
}

// ======================================================
// RISK MANAGEMENT
// ======================================================

function calculateRisk(side, candles, entry, atrValue, levels) {

    if (!isValidPrice(entry) || !atrValue) return null;

    let stopLoss = 0;

    let risk = 0;

    let rewardRoom = 0;

    if (side === "BUY") {

        const swingLow = Math.min(
            ...candles.slice(-11, -1).map(c => c.low)
        );

        stopLoss = Math.min(
            swingLow - atrValue * 0.25,
            entry - atrValue
        );

        risk = entry - stopLoss;

        rewardRoom = levels.resistance - entry;
    }

    if (side === "SELL") {

        const swingHigh = Math.max(
            ...candles.slice(-11, -1).map(c => c.high)
        );

        stopLoss = Math.max(
            swingHigh + atrValue * 0.25,
            entry + atrValue
        );

        risk = stopLoss - entry;

        rewardRoom = entry - levels.support;
    }

    if (
        risk <= 0 ||
        stopLoss <= 0 ||
        rewardRoom <= 0
    ) {
        return null;
    }

    if (rewardRoom < risk * 3) {
        return null;
    }

    let tp1, tp2, tp3;

    if (side === "BUY") {

        tp1 = entry + risk;
        tp2 = entry + risk * 2;
        tp3 = entry + risk * 3;

        if (
            tp1 <= entry ||
            tp2 <= tp1 ||
            tp3 <= tp2 ||
            tp3 > levels.resistance
        ) {
            return null;
        }
    }

    if (side === "SELL") {

        tp1 = entry - risk;
        tp2 = entry - risk * 2;
        tp3 = entry - risk * 3;

        if (
            tp1 >= entry ||
            tp2 >= tp1 ||
            tp3 >= tp2 ||
            tp3 < levels.support
        ) {
            return null;
        }
    }

    return {

        entry: round(entry),
        stopLoss: round(stopLoss),
        takeProfit1: round(tp1),
        takeProfit2: round(tp2),
        takeProfit3: round(tp3),
        riskReward: 3

    };
}

// ======================================================
// CANDIDATE STATUS
// ======================================================

function getCandidateStatus(data) {

    const side = data.side;

    if (data.fakeBreakout) {
        return "BLOCKED_FAKE_BREAKOUT";
    }

    if (!data.trendAligned) {
        return "WAIT";
    }

    if (!data.pullbackConfirmed) {
        return "WAIT_PULLBACK";
    }

    if (!data.candleConfirmed) {
        return "WAIT_CONFIRMATION";
    }

    if (!data.volumeStrong) {
        return "WAIT_VOLUME";
    }

    if (!validRSI(data.rsi15M, side) ||
        !validRSI(data.rsi5M, side)) {
        return "WAIT_RSI";
    }

    if (data.lateEntry) {
        return "BLOCKED_LATE_ENTRY";
    }

    if (!data.riskData) {
        return "BLOCKED_RISK";
    }

    return "READY";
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
            !entryPrice ||
            !levels.support ||
            !levels.resistance
        ) {
            return null;
        }

        const volumeStrong = checkVolume(m5);

        const fakeBreakout =
            detectFakeBreakout(m5);

        const lateEntry =
            isLateEntry(m5, atr5, item.change24h);

        const buyPullback =
            detectPullback(m5, "BUY", atr5);

        const sellPullback =
            detectPullback(m5, "SELL", atr5);

        const buyCandle =
            candleConfirmation(m5, "BUY");

        const sellCandle =
            candleConfirmation(m5, "SELL");

        const buyAligned =
            trend1H === "BULLISH" &&
            trend15M === "BULLISH" &&
            trend5M === "BULLISH";

        const sellAligned =
            trend1H === "BEARISH" &&
            trend15M === "BEARISH" &&
            trend5M === "BEARISH";

        const buyData = {

            side: "BUY",

            trend1H,
            trend15M,
            trend5M,

            trendAligned: buyAligned,

            rsi15M: rsi15,
            rsi5M: rsi5,

            pullbackConfirmed: buyPullback,
            candleConfirmed: buyCandle,

            volumeStrong,
            fakeBreakout,
            lateEntry

        };

        const sellData = {

            side: "SELL",

            trend1H,
            trend15M,
            trend5M,

            trendAligned: sellAligned,

            rsi15M: rsi15,
            rsi5M: rsi5,

            pullbackConfirmed: sellPullback,
            candleConfirmed: sellCandle,

            volumeStrong,
            fakeBreakout,
            lateEntry

        };

        const buyDirection =
            calculateDirectionScore(buyData, "BUY");

        const sellDirection =
            calculateDirectionScore(sellData, "SELL");

        const buyReadiness =
            calculateReadinessScore(buyData, "BUY");

        const sellReadiness =
            calculateReadinessScore(sellData, "SELL");

        const candidateSide =
            buyDirection >= sellDirection ? "BUY" : "SELL";

        const selectedData =
            candidateSide === "BUY" ? buyData : sellData;

        const directionScore =
            candidateSide === "BUY"
                ? buyDirection
                : sellDirection;

        const readinessScore =
            candidateSide === "BUY"
                ? buyReadiness
                : sellReadiness;

        const riskData = calculateRisk(
            candidateSide,
            m5,
            entryPrice,
            atr5,
            levels
        );

        const candidateStatus =
            getCandidateStatus({
                ...selectedData,
                riskData
            });

        const allConditionsValid =

            directionScore >= MIN_SCORE &&

            selectedData.trendAligned &&

            selectedData.pullbackConfirmed &&

            selectedData.candleConfirmed &&

            selectedData.volumeStrong &&

            !fakeBreakout &&

            !lateEntry &&

            validRSI(rsi15, candidateSide) &&

            validRSI(rsi5, candidateSide) &&

            riskData !== null;

        const side =
            allConditionsValid
                ? candidateSide
                : "WAIT";

        const finalRisk =
            allConditionsValid ? riskData : null;

        const signal = {

            symbol,

            side,

            candidateSide,

            candidateStatus,

            score: round(readinessScore, 0),

            directionScore: round(directionScore, 0),

            readinessScore: round(readinessScore, 0),

            buyScore: round(buyReadiness, 0),

            sellScore: round(sellReadiness, 0),

            price: round(item.price),

            entry: finalRisk ? finalRisk.entry : 0,

            stopLoss: finalRisk ? finalRisk.stopLoss : 0,

            takeProfit1:
                finalRisk ? finalRisk.takeProfit1 : 0,

            takeProfit2:
                finalRisk ? finalRisk.takeProfit2 : 0,

            takeProfit3:
                finalRisk ? finalRisk.takeProfit3 : 0,

            riskReward:
                finalRisk ? finalRisk.riskReward : 0,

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
                selectedData.pullbackConfirmed,

            candleConfirmed:
                selectedData.candleConfirmed,

            lateEntry,

            trendAligned:
                selectedData.trendAligned,

            turnover24h: round(item.turnover, 0),

            change24h: round(item.change24h, 2),

            candleTime: last.time,

            updatedAt: new Date().toISOString()

        };

        signal.isTradable = tradable(signal);

        signal.signalType =
            signal.isTradable && signal.score >= SPECIAL_SCORE
                ? "SPECIAL"
                : signal.isTradable && signal.score >= MIN_SCORE
                    ? "STRONG"
                    : "WATCH";

        return signal;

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

    if (!pushConfigured) {
        return {
            success: false,
            reason: "VAPID keys not configured"
        };
    }

    if (subscriptions.size === 0) {
        return {
            success: false,
            reason: "No active subscriptions"
        };
    }

    const payload = JSON.stringify({

        title,

        body: message,

        icon: "./icon-192.png",

        badge: "./icon-192.png",

        data: {
            url: "/"
        }

    });

    let sent = 0;
    let failed = 0;

    for (const [id, subscription] of subscriptions) {

        try {

            await webpush.sendNotification(
                subscription,
                payload
            );

            sent++;

        } catch (error) {

            failed++;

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

    return {
        success: sent > 0,
        sent,
        failed
    };
}

// ======================================================
// NOTIFICATIONS
// ======================================================

async function notifyNewSignals(newSignals) {

    for (const signal of newSignals) {

        if (!tradable(signal)) continue;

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

        const special =
            signal.score >= SPECIAL_SCORE;

        const title = special

            ? `⭐ FAR Trader V8.4 | ${signal.side} ویژه`

            : `FAR Trader V8.4 | ${signal.side} قوی`;

        const message =

            `${signal.symbol}` +
            ` | امتیاز: ${signal.score}` +
            ` | ورود: ${signal.entry}` +
            ` | SL: ${signal.stopLoss}` +
            ` | TP1: ${signal.takeProfit1}` +
            ` | TP2: ${signal.takeProfit2}` +
            ` | TP3: ${signal.takeProfit3}`;

        const result = await sendPush(title, message);

        if (result.success) {
            notificationHistory.set(key, Date.now());
        }
    }
}

// ======================================================
// SCANNER
// ======================================================

async function scanMarket() {

    if (scanning) return;

    scanning = true;

    lastError = null;

    const started = Date.now();

    console.log("FAR Trader V8.4 scanning...");

    try {

        const topSymbols = await getTopSymbols();

        const results = await mapLimit(

            topSymbols,

            CONCURRENCY,

            analyzeSymbol

        );

        const valid = results

            .filter(Boolean)

            .sort((a, b) => {

                if (a.isTradable !== b.isTradable) {
                    return a.isTradable ? -1 : 1;
                }

                if (
                    a.candidateStatus !== b.candidateStatus
                ) {
                    const order = {
                        READY: 0,
                        WAIT_CONFIRMATION: 1,
                        WAIT_PULLBACK: 2,
                        WAIT_VOLUME: 3,
                        WAIT_RSI: 4,
                        WAIT: 5,
                        BLOCKED_LATE_ENTRY: 6,
                        BLOCKED_RISK: 7,
                        BLOCKED_FAKE_BREAKOUT: 8
                    };

                    return (
                        (order[a.candidateStatus] ?? 9) -
                        (order[b.candidateStatus] ?? 9)
                    );
                }

                return b.readinessScore - a.readinessScore;
            });

        const previousMap = new Map(

            signals
                .filter(s => tradable(s))
                .map(s => [
                    s.symbol,
                    s.side
                ])

        );

        const newSignals = valid.filter(signal =>

            tradable(signal) &&

            previousMap.get(signal.symbol) !== signal.side

        );

        signals = valid;

        scannedSymbols = topSymbols.length;

        history.unshift({

            time: new Date().toISOString(),

            count: valid.length,

            tradableSignals: valid.filter(
                s => tradable(s)
            ).length,

            watchSignals: valid.filter(
                s => s.side === "WAIT"
            ).length,

            strongSignals: valid.filter(

                s =>
                    tradable(s) &&
                    s.score >= MIN_SCORE

            ).length,

            specialSignals: valid.filter(

                s =>
                    tradable(s) &&
                    s.score >= SPECIAL_SCORE

            ).length

        });

        history = history.slice(0, 100);

        lastScan = new Date().toISOString();

        scanCount++;

        lastScanDuration = Date.now() - started;

        await notifyNewSignals(newSignals);

        console.log(

            "V8.4 completed:",

            valid.length,

            "analyses",

            "| Tradable:",

            valid.filter(s => tradable(s)).length,

            "| Watch:",

            valid.filter(s => s.side === "WAIT").length,

            "| Special:",

            valid.filter(
                s => tradable(s) && s.score >= SPECIAL_SCORE
            ).length,

            "| Duration:",

            lastScanDuration,

            "ms"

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

<meta name="theme-color" content="#08111f">

<title>FAR Trader V8.4</title>

<style>

body {
    background:#08111f;
    color:white;
    font-family:Arial,sans-serif;
    text-align:center;
    padding:25px 12px;
}

.box {
    background:#142238;
    padding:25px;
    border-radius:16px;
    max-width:520px;
    margin:auto;
}

.green {
    color:#22d3a6;
}

a {
    color:#22d3a6;
    display:block;
    margin:17px;
    text-decoration:none;
}

</style>

</head>

<body>

<div class="box">

<h1>FAR Trader V8.4 🚀</h1>

<h2 class="green">Backend Online</h2>

<p>Professional Futures Scanner</p>

<p>Bybit USDT Perpetual</p>

<p>Top 100 Volume Symbols</p>

<p>Trend 1H | Structure 15M | Entry 5M</p>

<p>Auto Scan: 60 Seconds</p>

<a href="/api/status">وضعیت سرور</a>

<a href="/api/signals">تمام تحلیل‌ها</a>

<a href="/api/tradable-signals">فرصت‌های ورود</a>

<a href="/api/watch-signals">فرصت‌های در انتظار</a>

<a href="/api/strong-signals">سیگنال‌های قوی</a>

<a href="/api/special-signals">سیگنال‌های ویژه</a>

<a href="/api/history">تاریخچه اسکن</a>

</div>

</body>
</html>

    `);

});

// ======================================================
// STATUS
// ======================================================

app.get("/api/status", (req, res) => {

    const tradableCount =
        signals.filter(s => tradable(s)).length;

    res.json({

        online: true,

        version: VERSION,

        scanning,

        lastScan,

        error: lastError,

        signalCount: signals.length,

        tradableSignals: tradableCount,

        watchSignals: signals.filter(
            s => s.side === "WAIT"
        ).length,

        strongSignals: signals.filter(
            s => tradable(s) && s.score >= MIN_SCORE
        ).length,

        specialSignals: signals.filter(
            s => tradable(s) && s.score >= SPECIAL_SCORE
        ).length,

        symbols: scannedSymbols,

        scanCount,

        scanDurationMs: lastScanDuration,

        pushConfigured,

        subscriptions: subscriptions.size,

        interval: SCAN_INTERVAL,

        maxSymbols: MAX_SYMBOLS,

        minTurnover: MIN_TURNOVER,

        minScore: MIN_SCORE,

        specialScore: SPECIAL_SCORE,

        concurrency: CONCURRENCY,

        excludedSymbols: Array.from(EXCLUDED_SYMBOLS)

    });

});

// ======================================================
// ALL ANALYSES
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
// TRADABLE SIGNALS
// ======================================================

app.get("/api/tradable-signals", (req, res) => {

    const result = signals.filter(s => tradable(s));

    res.json({

        success: true,

        version: VERSION,

        count: result.length,

        signals: result

    });

});

// ======================================================
// WATCH SIGNALS
// ======================================================

app.get("/api/watch-signals", (req, res) => {

    const result = signals.filter(s =>

        s.side === "WAIT" &&
        s.candidateSide &&
        s.directionScore >= 40

    );

    res.json({

        success: true,

        version: VERSION,

        count: result.length,

        signals: result

    });

});

// ======================================================
// STRONG SIGNALS
// ======================================================

app.get("/api/strong-signals", (req, res) => {

    const strong = signals.filter(

        s =>
            tradable(s) &&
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
            tradable(s) &&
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

        message: "V8.4 scan started"

    });

});

// ======================================================
// PUSH PUBLIC KEY
// ======================================================

app.get("/api/push/public-key", (req, res) => {

    res.json({

        publicKey: VAPID_PUBLIC_KEY || null,

        configured: pushConfigured

    });

});

// Backward compatibility with old frontend.

app.get("/api/push/key", (req, res) => {

    res.json({

        publicKey: VAPID_PUBLIC_KEY || null,

        configured: pushConfigured

    });

});

// ======================================================
// PUSH SUBSCRIBE
// ======================================================

app.post("/api/push/subscribe", (req, res) => {

    const subscription = req.body;

    if (
        !subscription ||
        typeof subscription.endpoint !== "string" ||
        !subscription.keys ||
        !subscription.keys.p256dh ||
        !subscription.keys.auth
    ) {

        return res.status(400).json({

            success: false,

            message: "Invalid subscription"

        });

    }

    subscriptions.set(
        subscription.endpoint,
        subscription
    );

    res.json({

        success: true,

        message: "Push subscription saved",

        subscriptions: subscriptions.size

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
        success: true,
        subscriptions: subscriptions.size
    });

});

// ======================================================
// PUSH TEST
// ======================================================

app.post("/api/push/test", async (req, res) => {

    try {

        const result = await sendPush(
            "FAR Trader V8.4",
            "آزمایش اعلان FAR Trader V8.4"
        );

        res.json(result);

    } catch (error) {

        res.status(500).json({

            success: false,

            error: error.message

        });

    }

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
