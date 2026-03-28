/**
 * MindOfTrader — Market Intelligence Backend
 * Production-grade Node.js/Express server
 * Real NSE data: NIFTY, BANKNIFTY, VIX, OI, FII/DII, PCR, Trend
 *
 * Deploy: Railway / Render / Vercel Functions / AWS EC2
 * Cost: Free tier on Railway/Render for 500 req/day
 */

const express    = require('express');
const cors       = require('cors');
const axios      = require('axios');
const NodeCache  = require('node-cache');
const rateLimit  = require('express-rate-limit');
const helmet     = require('helmet');
const compression= require('compression');

const app   = express();
const cache = new NodeCache({ stdTTL: 15, checkperiod: 10 }); // 15s default TTL

// ── SECURITY + PERF ──────────────────────────────────────
app.use(helmet({ contentSecurityPolicy: false }));
app.use(compression());
app.use(cors({
  origin: [
    'https://mindoftrader.com',
    'https://www.mindoftrader.com',
    'http://localhost:3000',
    'http://localhost:5500',
    'http://127.0.0.1:5500',
  ],
  methods: ['GET'],
  credentials: false,
}));
app.use(express.json());

// Rate limiting — 300 req/min per IP
const limiter = rateLimit({
  windowMs: 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests', code: 429 }
});
app.use('/api/', limiter);

// ── CONSTANTS ────────────────────────────────────────────
const NSE_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36',
  'Accept': 'application/json, text/plain, */*',
  'Accept-Language': 'en-US,en;q=0.9',
  'Accept-Encoding': 'gzip, deflate, br',
  'Connection': 'keep-alive',
  'Referer': 'https://www.nseindia.com/',
  'Cookie': '',  // NSE requires a session cookie — rotated below
};

const YAHOO_SYMBOLS = {
  nifty:     '^NSEI',
  banknifty: '^NSEBANK',
  vix:       '^INDIAVIX',
  sensex:    '^BSESN',
  finnifty:  'NIFTY_FIN_SERVICE.NS',
  midcap:    '^NSEMDCP50',
  usdinr:    'USDINR=X',
  sgxnifty:  'IN.F.NIFTY1!',
};

// ── NSE COOKIE REFRESHER ─────────────────────────────────
let nseSession = { cookie: '', expires: 0 };

async function getNSECookie() {
  if (Date.now() < nseSession.expires) return nseSession.cookie;
  try {
    const resp = await axios.get('https://www.nseindia.com/', {
      headers: { 'User-Agent': NSE_HEADERS['User-Agent'] },
      timeout: 8000,
      maxRedirects: 3,
    });
    const cookies = resp.headers['set-cookie'];
    if (cookies) {
      nseSession.cookie = cookies.map(c => c.split(';')[0]).join('; ');
      nseSession.expires = Date.now() + 10 * 60 * 1000; // 10 min
    }
    return nseSession.cookie;
  } catch (e) {
    return '';
  }
}

// ── YAHOO FINANCE FETCHER ────────────────────────────────
async function fetchYahoo(symbol) {
  const cKey = `yahoo_${symbol}`;
  const cached = cache.get(cKey);
  if (cached) return cached;

  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1m&range=1d&includePrePost=false`;
  try {
    const resp = await axios.get(url, {
      timeout: 6000,
      headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' }
    });
    const result = resp.data?.chart?.result?.[0];
    if (!result) return null;
    const meta      = result.meta;
    const price     = meta.regularMarketPrice || meta.chartPreviousClose;
    const prevClose = meta.chartPreviousClose || meta.previousClose || price;
    const change    = parseFloat((price - prevClose).toFixed(2));
    const changePct = parseFloat(((change / prevClose) * 100).toFixed(2));
    // Historical for mini-chart
    const timestamps = result.timestamp || [];
    const closes     = result.indicators?.quote?.[0]?.close || [];
    const history    = timestamps.slice(-30).map((t, i) => ({
      t: t * 1000,
      c: closes[closes.length - 30 + i] || price,
    })).filter(d => d.c != null);

    const data = { price, prevClose, change, changePct, history, live: true, ts: Date.now() };
    cache.set(cKey, data, 15); // 15s
    return data;
  } catch (e) {
    return null;
  }
}

// ── NSE OPTION CHAIN (OI + PCR) ─────────────────────────
async function fetchOptionChain(symbol = 'NIFTY') {
  const cKey = `oc_${symbol}`;
  const cached = cache.get(cKey);
  if (cached) return cached;

  try {
    const cookie = await getNSECookie();
    const url = `https://www.nseindia.com/api/option-chain-indices?symbol=${symbol}`;
    const resp = await axios.get(url, {
      timeout: 8000,
      headers: { ...NSE_HEADERS, Cookie: cookie },
    });
    const data = resp.data;
    if (!data?.records?.data) return null;

    const records = data.records.data;
    const expiries = [...new Set(records.map(r => r.expiryDate))].sort(
      (a, b) => new Date(a) - new Date(b)
    );
    const nearExpiry = expiries[0];

    let totalCallOI = 0, totalPutOI = 0;
    let callOIByStrike = [], putOIByStrike = [];
    let maxCallOI = { strike: 0, oi: 0 };
    let maxPutOI  = { strike: 0, oi: 0 };

    records.filter(r => r.expiryDate === nearExpiry).forEach(r => {
      const strike = r.strikePrice;
      if (r.CE) {
        totalCallOI += r.CE.openInterest || 0;
        callOIByStrike.push({ strike, oi: r.CE.openInterest || 0, chg: r.CE.changeinOpenInterest || 0, ltp: r.CE.lastPrice || 0 });
        if ((r.CE.openInterest || 0) > maxCallOI.oi) maxCallOI = { strike, oi: r.CE.openInterest };
      }
      if (r.PE) {
        totalPutOI += r.PE.openInterest || 0;
        putOIByStrike.push({ strike, oi: r.PE.openInterest || 0, chg: r.PE.changeinOpenInterest || 0, ltp: r.PE.lastPrice || 0 });
        if ((r.PE.openInterest || 0) > maxPutOI.oi) maxPutOI = { strike, oi: r.PE.openInterest };
      }
    });

    const pcr = totalCallOI > 0 ? parseFloat((totalPutOI / totalCallOI).toFixed(2)) : 1.0;
    const underlyingValue = data.records.underlyingValue || 0;

    // Top 5 call / put strikes by OI (support/resistance)
    const topCalls = callOIByStrike.sort((a,b) => b.oi - a.oi).slice(0, 5);
    const topPuts  = putOIByStrike.sort((a,b)  => b.oi - a.oi).slice(0, 5);

    // ATM strike
    const atmStrike = Math.round(underlyingValue / 50) * 50;

    const result = {
      symbol, pcr, underlyingValue, expiry: nearExpiry,
      totalCallOI, totalPutOI,
      maxCallOI,   // Key resistance (where calls are written — ceiling)
      maxPutOI,    // Key support (where puts are written — floor)
      topCalls, topPuts, atmStrike,
      live: true, ts: Date.now()
    };
    cache.set(cKey, result, 30); // 30s
    return result;
  } catch (e) {
    console.error('OC fetch error:', e.message);
    return null;
  }
}

// ── NSE FII/DII DATA ─────────────────────────────────────
async function fetchFIIDII() {
  const cKey = 'fiidii';
  const cached = cache.get(cKey);
  if (cached) return cached;

  try {
    const cookie = await getNSECookie();
    const url = 'https://www.nseindia.com/api/fiidiiTradeReact';
    const resp = await axios.get(url, {
      timeout: 8000,
      headers: { ...NSE_HEADERS, Cookie: cookie },
    });
    const rows = resp.data;
    if (!Array.isArray(rows)) return null;

    // Rows: Date, FII Buy, FII Sell, FII Net, DII Buy, DII Sell, DII Net
    const today = rows[0];
    const parse = v => parseFloat((v || '0').toString().replace(/,/g, '')) || 0;

    const data = {
      date:       today['Date'] || new Date().toISOString().split('T')[0],
      fiiBuy:     parse(today['Buy Value']),
      fiiSell:    parse(today['Sell Value']),
      fiiNet:     parse(today['Net Value']),
      diiBuy:     parse(today['Buy Value.1']),
      diiSell:    parse(today['Sell Value.1']),
      diiNet:     parse(today['Net Value.1']),
      live: true, ts: Date.now()
    };
    cache.set(cKey, data, 300); // 5 min — FII updates 1-2x/day
    return data;
  } catch (e) {
    console.error('FII/DII error:', e.message);
    return null;
  }
}

// ── NSE MARKET STATUS ────────────────────────────────────
async function fetchMarketStatus() {
  const cKey = 'mkt_status';
  const cached = cache.get(cKey);
  if (cached) return cached;

  try {
    const cookie = await getNSECookie();
    const resp = await axios.get('https://www.nseindia.com/api/marketStatus', {
      timeout: 5000,
      headers: { ...NSE_HEADERS, Cookie: cookie },
    });
    const data = resp.data;
    const result = {
      status: data?.marketState?.[0]?.marketStatus || 'Closed',
      tradeDate: data?.marketState?.[0]?.tradeDate || '',
      live: true, ts: Date.now()
    };
    cache.set(cKey, result, 60);
    return result;
  } catch (e) {
    return { status: getSessionStatusIST(), live: false, ts: Date.now() };
  }
}

// ── TREND DETECTION ENGINE ───────────────────────────────
// Multi-factor trend detection:
// 1. Price vs prev close (momentum)
// 2. OI structure (PCR, max pain)
// 3. VIX (volatility regime)
// 4. FII flow (institutional direction)
// 5. Intraday price structure (EMA crossover on 1-min closes)

function detectTrend({ nifty, vix, oc, fii }) {
  let bullScore = 0, bearScore = 0, chopScore = 0;
  const signals = [];

  // ── 1. PRICE MOMENTUM ──
  if (nifty) {
    const pct = nifty.changePct;
    if (pct > 0.5)  { bullScore += 3; signals.push({ label: 'Price', val: `+${pct.toFixed(2)}%`, bias: 'bull' }); }
    else if (pct < -0.5) { bearScore += 3; signals.push({ label: 'Price', val: `${pct.toFixed(2)}%`, bias: 'bear' }); }
    else { chopScore += 2; signals.push({ label: 'Price', val: `${pct.toFixed(2)}%`, bias: 'chop' }); }

    // Intraday structure via last 15 closes (EMA9 vs EMA21)
    if (nifty.history && nifty.history.length >= 21) {
      const closes = nifty.history.map(h => h.c).filter(Boolean);
      const ema = (arr, n) => {
        const k = 2 / (n + 1);
        return arr.slice(0, n).reduce((a, c, i, ar) => {
          if (i === 0) return c;
          return a + k * (ar[i] - a); // simplified
        }, arr[0]);
      };
      const last = closes.slice(-21);
      const ema9  = ema(last, 9);
      const ema21 = ema(last, 21);
      if (ema9 > ema21 * 1.0005) { bullScore += 2; signals.push({ label: 'EMA', val: 'EMA9>EMA21', bias: 'bull' }); }
      else if (ema9 < ema21 * 0.9995) { bearScore += 2; signals.push({ label: 'EMA', val: 'EMA9<EMA21', bias: 'bear' }); }
      else { chopScore += 2; signals.push({ label: 'EMA', val: 'EMA Cross', bias: 'chop' }); }
    }
  }

  // ── 2. OI / PCR ──
  if (oc) {
    const { pcr, maxCallOI, maxPutOI, underlyingValue } = oc;
    // PCR interpretation
    if (pcr > 1.3)      { bullScore += 2; signals.push({ label: 'PCR', val: pcr.toFixed(2), bias: 'bull' }); }
    else if (pcr > 1.0) { bullScore += 1; signals.push({ label: 'PCR', val: pcr.toFixed(2), bias: 'bull' }); }
    else if (pcr < 0.7) { bearScore += 2; signals.push({ label: 'PCR', val: pcr.toFixed(2), bias: 'bear' }); }
    else if (pcr < 0.9) { bearScore += 1; signals.push({ label: 'PCR', val: pcr.toFixed(2), bias: 'bear' }); }
    else                { chopScore += 1; signals.push({ label: 'PCR', val: pcr.toFixed(2), bias: 'chop' }); }

    // Max pain / OI walls — where is price relative to max call/put OI?
    if (maxCallOI.strike && underlyingValue) {
      if (underlyingValue > maxCallOI.strike) { bullScore += 2; signals.push({ label: 'OI Wall', val: `Above ${maxCallOI.strike}`, bias: 'bull' }); }
      else if (underlyingValue < maxPutOI.strike) { bearScore += 2; signals.push({ label: 'OI Floor', val: `Below ${maxPutOI.strike}`, bias: 'bear' }); }
      else { signals.push({ label: 'OI', val: `In range`, bias: 'chop' }); }
    }
  }

  // ── 3. VIX REGIME ──
  if (vix) {
    const v = vix.price;
    if (v > 22)      { bearScore += 2; chopScore += 1; signals.push({ label: 'VIX', val: v.toFixed(1)+' HIGH', bias: 'bear' }); }
    else if (v > 17) { chopScore += 2; signals.push({ label: 'VIX', val: v.toFixed(1)+' ELEV', bias: 'chop' }); }
    else if (v < 12) { bullScore += 1; signals.push({ label: 'VIX', val: v.toFixed(1)+' LOW', bias: 'bull' }); }
    else             { signals.push({ label: 'VIX', val: v.toFixed(1), bias: 'neutral' }); }
  }

  // ── 4. FII FLOW ──
  if (fii) {
    const net = fii.fiiNet;
    if (net > 1000)       { bullScore += 3; signals.push({ label: 'FII', val: `+₹${(net/100).toFixed(0)}Cr`, bias: 'bull' }); }
    else if (net > 500)   { bullScore += 1; signals.push({ label: 'FII', val: `+₹${(net/100).toFixed(0)}Cr`, bias: 'bull' }); }
    else if (net < -1000) { bearScore += 3; signals.push({ label: 'FII', val: `-₹${(Math.abs(net)/100).toFixed(0)}Cr`, bias: 'bear' }); }
    else if (net < -500)  { bearScore += 1; signals.push({ label: 'FII', val: `-₹${(Math.abs(net)/100).toFixed(0)}Cr`, bias: 'bear' }); }
  }

  // ── FINAL VERDICT ──
  const total = bullScore + bearScore + chopScore;
  const bullPct = total ? Math.round((bullScore / total) * 100) : 33;
  const bearPct = total ? Math.round((bearScore / total) * 100) : 33;
  const chopPct = 100 - bullPct - bearPct;

  let trend, strength, label, voice;
  if (bullScore > bearScore + 2 && bullScore > chopScore) {
    trend = 'TRENDING_UP';
    strength = bullPct > 70 ? 'STRONG' : 'MODERATE';
    label = strength === 'STRONG' ? 'STRONG UPTREND' : 'UPTREND';
    voice = strength === 'STRONG'
      ? ['BUYERS IN\nCONTROL', 'BULLS\nDOMINATING', 'STRONG\nMOMENTUM']
      : ['MARKET\nBIAS UP', 'BUYERS\nSTEPPING IN', 'UPSIDE\nBIAS'];
  } else if (bearScore > bullScore + 2 && bearScore > chopScore) {
    trend = 'TRENDING_DOWN';
    strength = bearPct > 70 ? 'STRONG' : 'MODERATE';
    label = strength === 'STRONG' ? 'STRONG DOWNTREND' : 'DOWNTREND';
    voice = strength === 'STRONG'
      ? ['SELLERS\nIN CONTROL', 'BEARS\nDOMINATING', 'STRONG\nSELL PRESSURE']
      : ['MARKET\nBIAS DOWN', 'SELLERS\nACTIVE', 'DOWNSIDE\nBIAS'];
  } else if (chopScore >= bullScore && chopScore >= bearScore) {
    trend = 'SIDEWAYS';
    strength = 'RANGING';
    label = 'SIDEWAYS / CHOP';
    voice = ['NO CLEAR\nDIRECTION', 'MARKET\nRANGING', 'CHOP ZONE\nPATIENCE', 'WAIT FOR\nBREAKOUT'];
  } else {
    // Slight bias
    if (bullScore >= bearScore) {
      trend = 'SLIGHT_UP'; strength = 'WEAK'; label = 'SLIGHT BULLISH BIAS';
      voice = ['SLIGHT\nUP BIAS', 'MIXED\nSLIGHT BULL'];
    } else {
      trend = 'SLIGHT_DOWN'; strength = 'WEAK'; label = 'SLIGHT BEARISH BIAS';
      voice = ['SLIGHT\nDOWN BIAS', 'MIXED\nSLIGHT BEAR'];
    }
  }

  return {
    trend, strength, label, voice,
    scores: { bull: bullScore, bear: bearScore, chop: chopScore, bullPct, bearPct, chopPct },
    signals,
    ts: Date.now()
  };
}

// ── MENTOR MESSAGE ENGINE ────────────────────────────────
function getMentorMessage({ trend, vix, nifty, oc, fii, traderState }) {
  const messages = [];
  const v = vix?.price || 14;
  const pct = nifty?.changePct || 0;
  const pcr = oc?.pcr || 1.0;
  const fiiNet = fii?.fiiNet || 0;

  // Trend-based
  if (trend === 'TRENDING_UP' || trend === 'SLIGHT_UP') {
    messages.push('Market bias is up. Wait for a clean pullback entry — do not chase.');
    messages.push(`NIFTY up ${pct.toFixed(2)}% today. Structure favors buyers. Identify your entry level.`);
    if (pcr > 1.2) messages.push(`PCR at ${pcr} — put writers are confident. Support is building below.`);
  } else if (trend === 'TRENDING_DOWN' || trend === 'SLIGHT_DOWN') {
    messages.push('Bearish structure. Do not buy weakness — wait for stabilization first.');
    messages.push(`Market down ${Math.abs(pct).toFixed(2)}%. Sellers in control. Avoid long entries without confirmation.`);
    if (pcr < 0.8) messages.push(`PCR at ${pcr} — call writing heavy. Resistance overhead is strong.`);
  } else {
    messages.push('Market is ranging. Your worst trades happen in chop. Sit on hands.');
    messages.push('No directional conviction today. Wait for a breakout with volume before entering.');
  }

  // VIX overlays
  if (v > 20) {
    messages.push(`VIX at ${v.toFixed(1)} — extreme volatility. Reduce position size by 50%. Wide stops or no trades.`);
  } else if (v > 16) {
    messages.push(`VIX elevated at ${v.toFixed(1)}. Options are expensive. Favor defined-risk setups today.`);
  }

  // FII context
  if (fiiNet > 800) {
    messages.push(`FII bought ₹${(fiiNet/100).toFixed(0)}Cr today. Institutional support — dips likely to be bought.`);
  } else if (fiiNet < -800) {
    messages.push(`FII sold ₹${(Math.abs(fiiNet)/100).toFixed(0)}Cr today. Institutional selling — rallies may be sold.`);
  }

  // OI walls
  if (oc?.maxCallOI?.strike) {
    messages.push(`Max Call OI at ${oc.maxCallOI.strike} — strong resistance. Price acceptance above this confirms breakout.`);
  }
  if (oc?.maxPutOI?.strike) {
    messages.push(`Max Put OI at ${oc.maxPutOI.strike} — key support. A break below shifts bias to bearish.`);
  }

  // Return random 2 messages
  const shuffled = messages.sort(() => 0.5 - Math.random());
  return shuffled.slice(0, 2);
}

// ── IST SESSION HELPER ───────────────────────────────────
function getSessionStatusIST() {
  const now = new Date();
  const ist = new Date(now.toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
  const h = ist.getHours(), m = ist.getMinutes();
  const day = ist.getDay();
  if (day === 0 || day === 6) return 'closed';
  const mins = h * 60 + m;
  if (mins >= 555 && mins < 570) return 'premarket';
  if (mins >= 570 && mins < 930) return 'open';
  if (mins >= 930 && mins < 960) return 'closing';
  return 'closed';
}

// ════════════════════════════════════════════════════════
// API ROUTES
// ════════════════════════════════════════════════════════

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'ok', ts: Date.now(), uptime: process.uptime() });
});

// ── MASTER MARKET SNAPSHOT ────────────────────────────────
// Single endpoint — frontend calls only this
// Returns: quotes + OI + FII/DII + trend + mentor + session
app.get('/api/market/snapshot', async (req, res) => {
  const cKey = 'snapshot';
  const cached = cache.get(cKey);
  if (cached) return res.json(cached);

  try {
    // Parallel fetch — all sources simultaneously
    const [nifty, banknifty, vix, sensex, usdinr, oc, fii, mktStatus] = await Promise.allSettled([
      fetchYahoo(YAHOO_SYMBOLS.nifty),
      fetchYahoo(YAHOO_SYMBOLS.banknifty),
      fetchYahoo(YAHOO_SYMBOLS.vix),
      fetchYahoo(YAHOO_SYMBOLS.sensex),
      fetchYahoo(YAHOO_SYMBOLS.usdinr),
      fetchOptionChain('NIFTY'),
      fetchFIIDII(),
      fetchMarketStatus(),
    ]);

    const get = r => r.status === 'fulfilled' ? r.value : null;
    const n   = get(nifty);
    const bn  = get(banknifty);
    const v   = get(vix);
    const s   = get(sensex);
    const usd = get(usdinr);
    const o   = get(oc);
    const f   = get(fii);
    const ms  = get(mktStatus);

    const session = ms?.status === 'Open' ? 'open' : getSessionStatusIST();
    const trend   = detectTrend({ nifty: n, vix: v, oc: o, fii: f });
    const mentor  = getMentorMessage({ trend: trend.trend, vix: v, nifty: n, oc: o, fii: f });

    const snapshot = {
      session,
      isLive: !!(n?.live || bn?.live),
      quotes: {
        nifty:     n,
        banknifty: bn,
        vix:       v,
        sensex:    s,
        usdinr:    usd,
      },
      optionChain: o,
      fiidii:      f,
      trend,
      mentor,
      ts: Date.now(),
    };

    cache.set(cKey, snapshot, 12); // 12s cache — fast enough for live feel
    res.json(snapshot);
  } catch (e) {
    console.error('Snapshot error:', e.message);
    res.status(500).json({ error: 'Market data unavailable', ts: Date.now() });
  }
});

// ── INDIVIDUAL ENDPOINTS (for granular refresh) ──────────
app.get('/api/market/quotes', async (req, res) => {
  try {
    const [n, bn, v, s] = await Promise.allSettled([
      fetchYahoo(YAHOO_SYMBOLS.nifty),
      fetchYahoo(YAHOO_SYMBOLS.banknifty),
      fetchYahoo(YAHOO_SYMBOLS.vix),
      fetchYahoo(YAHOO_SYMBOLS.sensex),
    ]);
    res.json({
      nifty:     n.value,
      banknifty: bn.value,
      vix:       v.value,
      sensex:    s.value,
      ts: Date.now()
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/market/oi/:symbol', async (req, res) => {
  const sym = (req.params.symbol || 'NIFTY').toUpperCase();
  if (!['NIFTY','BANKNIFTY','FINNIFTY'].includes(sym)) {
    return res.status(400).json({ error: 'Invalid symbol' });
  }
  const data = await fetchOptionChain(sym);
  if (!data) return res.status(503).json({ error: 'OI data unavailable' });
  res.json(data);
});

app.get('/api/market/fiidii', async (req, res) => {
  const data = await fetchFIIDII();
  if (!data) return res.status(503).json({ error: 'FII/DII data unavailable' });
  res.json(data);
});

app.get('/api/market/trend', async (req, res) => {
  const cKey = 'trend_api';
  const cached = cache.get(cKey);
  if (cached) return res.json(cached);
  const [n, v, o, f] = await Promise.allSettled([
    fetchYahoo(YAHOO_SYMBOLS.nifty),
    fetchYahoo(YAHOO_SYMBOLS.vix),
    fetchOptionChain('NIFTY'),
    fetchFIIDII(),
  ]);
  const trend = detectTrend({
    nifty: n.value, vix: v.value, oc: o.value, fii: f.value
  });
  cache.set(cKey, trend, 20);
  res.json(trend);
});

app.get('/api/market/session', (req, res) => {
  const ist = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
  res.json({
    session: getSessionStatusIST(),
    istTime: ist.toTimeString().split(' ')[0],
    istDate: ist.toDateString(),
    ts: Date.now()
  });
});

// Cache stats (for debugging)
app.get('/api/cache/stats', (req, res) => {
  res.json(cache.getStats());
});

// ── START ────────────────────────────────────────────────
const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`\n🚀 MindOfTrader Market API running on port ${PORT}`);
  console.log(`   Health:   http://localhost:${PORT}/health`);
  console.log(`   Snapshot: http://localhost:${PORT}/api/market/snapshot`);
  console.log(`   OI:       http://localhost:${PORT}/api/market/oi/NIFTY`);
  console.log(`   FII/DII:  http://localhost:${PORT}/api/market/fiidii`);
  console.log(`   Trend:    http://localhost:${PORT}/api/market/trend\n`);
});

module.exports = app;
