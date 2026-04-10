#!/usr/bin/env node
/**
 * Simmer Weather + ETH Trading Bot (Combined)
 * - Weather: Open-Meteo 预报 vs Simmer 市场价格
 * - ETH 15min: Binance 技术指标 + Simmer fast markets
 * - 使用 $SIM 虚拟货币
 */

const https = require('https');
const http = require('http');

const API_KEY = process.env.SIMMER_API_KEY;
const BASE = 'https://api.simmer.markets';
const TRADE_SIZE = 5; // $SIM
const MIN_EDGE = 0.06;
const POLL_INTERVAL_WEATHER = 15 * 60 * 1000;
const POLL_INTERVAL_ETH = 5 * 1000;
// MAX_TRADES_DAY removed — let Simmer API handle limits (Pro: up to 5000/day)
const MIN_TIME_HOURS = 2;

const OPEN_METEO = 'https://api.open-meteo.com/v1/forecast';

const CITIES = {
  'singapore': [1.35, 103.82], 'shenzhen': [22.54, 114.06], 'kuala lumpur': [3.14, 101.69],
  'wuhan': [30.59, 114.30], 'shanghai': [31.23, 121.47], 'beijing': [39.90, 116.40],
  'hong kong': [22.32, 114.17], 'tokyo': [35.68, 139.69], 'new york': [40.71, -74.01],
  'london': [51.51, -0.13], 'los angeles': [34.05, -118.24], 'chicago': [41.88, -87.63],
  'sydney': [-33.87, 151.21], 'bangkok': [13.76, 100.50], 'taipei': [25.03, 121.57],
  'guangzhou': [23.13, 113.26], 'chengdu': [30.57, 104.07], 'hangzhou': [30.27, 120.15],
  'miami': [25.76, -80.19], 'houston': [29.76, -95.37], 'dallas': [32.78, -96.80],
  'phoenix': [33.45, -112.07], 'san francisco': [37.77, -122.42], 'seattle': [47.61, -122.33],
  'denver': [39.74, -104.99], 'atlanta': [33.75, -84.39], 'boston': [42.36, -71.06],
  'washington': [38.91, -77.04], 'philadelphia': [39.95, -75.17], 'minneapolis': [44.98, -93.27],
  'portland': [45.52, -122.68], 'las vegas': [36.17, -115.14], 'orlando': [28.54, -81.38],
  'nashville': [36.16, -86.78], 'austin': [30.27, -97.74], 'charlotte': [35.23, -80.84],
};

const WEIGHTS = { rsi: 0.25, momentum: 0.25, vwap: 0.20, sma: 0.15, skew: 0.15 };


const KELLY_FRACTION = 0.20;
const KELLY_MAX_PCT = 0.05;
const TOTAL_BALANCE = 100;
const MAX_TRADE_USD = 5;
const state = {
  weatherTraded: new Set(),
  ethTraded: new Set(),
  tradesToday: 0,
  today: new Date().toISOString().slice(0, 10),
  fcCache: {},
  fcCacheTime: 0,
};

function log(msg) { console.log(`[${new Date().toLocaleTimeString('zh-CN',{timeZone:'Asia/Shanghai'})}] ${msg}`); }

function fetch(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = (url.startsWith('https') ? https : http).get(url, { headers, timeout: 10000 }, res => {
      let d = ''; res.on('data', c => d += c);
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch { reject(new Error('JSON: ' + d.slice(0, 100))); } });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
  });
}

function post(path, body) {
  return new Promise((resolve, reject) => {
    const p = JSON.stringify(body);
    const u = new URL(BASE + path);
    const req = https.request({
      hostname: u.hostname, path: u.pathname + u.search, method: 'POST',
      headers: { Authorization: `Bearer ${API_KEY}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(p) },
      timeout: 20000,
    }, res => {
      let d = ''; res.on('data', c => d += c);
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch { reject(new Error('JSON: ' + d.slice(0, 100))); } });
    });
    req.on('error', reject); req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.write(p); req.end();
  });
}
function sGet(path) { return fetch(BASE + path, { Authorization: `Bearer ${API_KEY}` }); }

// === WEATHER ===

function parseWeatherQ(q) {
  const m = q.match(/highest temperature in ([\w\s]+?) be (\d+)°C on (\w+ \d+)/i);
  return m ? { city: m[1].trim().toLowerCase(), temp: +m[2], dateStr: m[3] } : null;
}

async function getForecast(city, dateStr) {
  const coords = CITIES[city];
  if (!coords) return null;
  const key = `${city}_${dateStr}`;
  if (state.fcCache[key] && Date.now() - state.fcCacheTime < 3600000) return state.fcCache[key];
  try {
    const url = `${OPEN_METEO}?latitude=${coords[0]}&longitude=${coords[1]}&daily=temperature_2m_max&timezone=auto&forecast_days=7`;
    const data = await fetch(url);
    if (!data.daily?.time) return null;
    const months = {january:'01',february:'02',march:'03',april:'04',may:'05',june:'06',july:'07',august:'08',september:'09',october:'10',november:'11',december:'12'};
    const pad = dateStr.replace(/(\w+)\s+(\d+)/, (_, m, d) => `${months[m.toLowerCase()]}-${d.padStart(2,'0')}`);
    const idx = data.daily.time.findIndex(t => t.includes(pad));
    if (idx === -1) return null;
    const fc = { maxTemp: data.daily.temperature_2m_max[idx] };
    state.fcCache[key] = fc;
    state.fcCacheTime = Date.now();
    return fc;
  } catch (e) { log(`  ⚠️ 预报失败(${city}): ${e.message}`); return null; }
}

function estProb(forecastMax, target) {
  const sigma = 2.0, z = Math.abs(forecastMax - target) / sigma;
  return Math.min(0.95, Math.max(0.02, Math.exp(-0.5 * z * z) / (sigma * 2.5066)));
}

async function weatherCycle() {
  log('🌤️ Weather 扫描...');
  const data = await sGet('/api/sdk/markets?q=temperature&status=active&limit=50');
  const markets = (data.markets || []).filter(m => {
    if (m.status !== 'active' || !m.resolves_at) return false;
    const ttl = (new Date(m.resolves_at) - Date.now()) / 3600000;
    if (ttl < MIN_TIME_HOURS || ttl > 120) return false;
    if (state.weatherTraded.has(m.id)) return false;
    const p = parseWeatherQ(m.question);
    return p && CITIES[p.city];
  });

  log(`  找到 ${markets.length} 个市场`);
  for (const m of markets) {
    const parsed = parseWeatherQ(m.question);
    const fc = await getForecast(parsed.city, parsed.dateStr);
    if (!fc) continue;

    const ourProb = estProb(fc.maxTemp, parsed.temp);
    const edge = ourProb - m.current_probability;
    log(`  🌡️ ${parsed.city} ${parsed.temp}°C | 预报${fc.maxTemp}°C | 市场${(m.current_probability*100).toFixed(0)}% 我方${(ourProb*100).toFixed(0)}% edge=${(edge*100).toFixed(1)}%`);

    if (Math.abs(edge) < MIN_EDGE) continue;

    try {
      const ctx = await sGet(`/api/sdk/context/${m.id}`);
      if (ctx?.position?.has_position) { log('    已持仓，跳过'); continue; }
    } catch {}

    let side = ourProb > m.current_probability ? 'yes' : 'no';
    if (side === 'yes' && ourProb < 0.1) continue;
    if (side === 'no' && m.current_probability > 0.9) continue;

    const reasoning = `Open-Meteo: ${parsed.city} max ${fc.maxTemp}°C vs target ${parsed.temp}°C, edge=${(edge*100).toFixed(1)}%`;
    log(`    ✅ 买 ${side.toUpperCase()}`);

    try {
      const r = await post('/api/sdk/trade', { market_id: m.id, side, amount: TRADE_SIZE, venue: 'sim', reasoning, source: 'sdk:xiaolin-weather' });
      if (r.success || r.shares_bought) {
        log(`    🎯 成功! ${r.shares_bought?.toFixed(2)} shares`);
        state.weatherTraded.add(m.id); state.tradesToday++;
      } else { log(`    ❌ ${r.error || JSON.stringify(r).slice(0,100)}`); }
    } catch (e) { log(`    ❌ ${e.message}`); }
    await new Promise(r => setTimeout(r, 500));
  }
}

// === ETH 15min ===

const ETH_DELAY_SEC = 60; // 开盘后等120s再下单

async function ethCycle(getKlines) {
  let fmData;
  try {
    fmData = await sGet('/api/sdk/fast-markets?asset=ETH&window=15m&limit=10');
  } catch (e) { log(`📡 ETH API error: ${e.message}`); return; }
  const markets = Array.isArray(fmData) ? fmData : (fmData.markets || []);
  const now = Date.now();
  const live = markets.filter(m => {
    if (!m.resolves_at) return false;
    if (m.outcome !== null) return false;
    const ttl = (new Date(m.resolves_at) - now) / 60000;
    if (ttl > 16 || ttl < 0) return false;
    // 用 opens_at 判断是否已开盘（比 is_live_now 更可靠）
    const opensAt = m.opens_at ? new Date(m.opens_at).getTime() : (new Date(m.resolves_at).getTime() - 900000);
    if (now < opensAt) return false;
    const openedSec = (now - opensAt) / 1000;
    if (openedSec < ETH_DELAY_SEC) return false;
    return !state.ethTraded.has(m.id);
  });
  if (!live.length) return;

  live.sort((a, b) => new Date(a.resolves_at) - new Date(b.resolves_at));
  const m = live[0];
  const ttl = ((new Date(m.resolves_at) - now) / 60000).toFixed(1);

  // 获取 K线（使用缓存）
  let klines;
  try {
    klines = await getKlines();
  } catch (e) { log(`📡 ETH K线获取失败: ${e.message}`); return; }
  if (!Array.isArray(klines)) return;

  const closes = klines.map(k => +k[4]);

  // RSI
  const rsi = (() => {
    if (closes.length < 15) return 0.5;
    let g = 0, l = 0;
    for (let i = closes.length - 14; i < closes.length; i++) {
      const d = closes[i] - closes[i-1]; if (d > 0) g += d; else l -= d;
    }
    return l === 0 ? 1 : 1 - 1/(1 + g/l);
  })();

  // Momentum
  const mom = (() => {
    const prev = closes[closes.length - 6];
    return prev ? 0.5 + ((closes[closes.length-1] - prev) / prev) * 50 : 0.5;
  })();

  // VWAP
  const vwap = (() => {
    let vp = 0, v = 0;
    for (const k of klines) { const tp = (+k[2]+ +k[3]+ +k[4])/3; vp += tp * +k[5]; v += +k[5]; }
    return v ? 0.5 + ((closes[closes.length-1] - vp/v) / (vp/v)) * 100 : 0.5;
  })();

  // SMA
  const sma = (() => {
    if (closes.length < 20) return 0.5;
    const s5 = closes.slice(-5).reduce((a,b)=>a+b)/5;
    const l20 = closes.slice(-20).reduce((a,b)=>a+b)/20;
    return 0.5 + ((s5 - l20) / l20) * 100;
  })();

  // Skew
  const skew = (() => {
    const sorted = [...closes].sort((a,b)=>a-b);
    const median = sorted[Math.floor(sorted.length/2)];
    return 0.5 + ((closes[closes.length-1] - median) / median) * 100;
  })();

  const score = rsi*WEIGHTS.rsi + mom*WEIGHTS.momentum + vwap*WEIGHTS.vwap + sma*WEIGHTS.sma + skew*WEIGHTS.skew;
  const votes = [rsi, mom, vwap, sma, skew].filter(v => v > 0.5).length;
  const dir = votes >= 3 ? 'up' : 'down';
  const conf = Math.abs(score - 0.5) * 2;
  const mktPrice = m.external_price_yes || 0.5;
  const edge = Math.abs(score - mktPrice);

  log(`📡 ETH ${m.question?.slice(0,45)} | 剩余${ttl}min | RSI=${(rsi*100).toFixed(0)} Mom=${(mom*100).toFixed(0)} VWAP=${(vwap*100).toFixed(0)} SMA=${(sma*100).toFixed(0)} Skew=${(skew*100).toFixed(0)}`);
  log(`   投票${votes}/5 ${dir} | 置信${(conf*100).toFixed(1)}% | edge=${(edge*100).toFixed(1)}%`);

  if (conf < 0.1 || edge < MIN_EDGE) {
    log(`   ⏸️ 置信度或edge不足，跳过`);
    return;
  }

  // 满足交易条件时才查 context（省掉跳过时的 1-3s）
  try {
    const ctx = await sGet(`/api/sdk/context/${m.id}`);
    if (ctx?.positions?.polymarket?.has_position) { log(`   ⏸️ 已有仓位，跳过`); return; }
  } catch {}

  const side = dir === 'up' ? 'yes' : 'no';
  const ep = side === 'yes' ? mktPrice : (1 - mktPrice);
  if (ep > 0.95 || ep < 0.05) {
    log(`   ⏸️ 入场价 ${ep.toFixed(3)} 过高/过低，跳过`);
    return;
  }
  const reasoning = `RSI=${(rsi*100).toFixed(0)} Mom=${(mom*100).toFixed(0)} VWAP=${(vwap*100).toFixed(0)} SMA=${(sma*100).toFixed(0)} Skew=${(skew*100).toFixed(0)}, votes=${votes}/5, edge=${(edge*100).toFixed(1)}%`;
  log(`   ✅ 买 ${side.toUpperCase()}`);

  try {
    const kellyFull = Math.min(edge / Math.max(ep, 0.10), 0.95);
    const kellyBet = kellyFull * KELLY_FRACTION * TOTAL_BALANCE;
    const amt = Math.max(1, Math.min(kellyBet, KELLY_MAX_PCT * TOTAL_BALANCE, MAX_TRADE_USD));
    log(`   📏 Kelly: full=${(kellyFull*100).toFixed(0)}% raw=$${kellyBet.toFixed(2)} → $${amt.toFixed(2)} @ ${ep.toFixed(3)}`);
    const r = await post('/api/sdk/trade', { market_id: m.id, side, amount: amt, venue: 'sim', reasoning, source: 'sdk:xiaolin-eth15min' });
    if (r.success || r.shares_bought) {
      log(`   🎯 成功! ${r.shares_bought?.toFixed(2)} shares`);
      state.ethTraded.add(m.id); state.tradesToday++;
    } else { log(`   ❌ ${r.error || JSON.stringify(r).slice(0,100)}`); }
  } catch (e) { log(`   ❌ ${e.message}`); }
}

// === 止盈检查 ===
const TAKE_PROFIT_PCT = 0.70;

async function redeemResolved() {
  try {
    const pos = await sGet('/api/sdk/positions?venue=sim');
    const arr = Array.isArray(pos) ? pos : (pos.positions || []);
    const redeeming = new Set();
    for (const p of arr) {
      if (p.redeemable && p.redeemable_side && p.market_id && !redeeming.has(p.market_id)) {
        redeeming.add(p.market_id);
        const q = (p.question || p.market_id || '?').slice(0, 50);
        const pnl = (p.pnl || 0).toFixed(2);
        log(`   💰 赎回 ${q} | PnL $${pnl}`);
        await post('/api/sdk/redeem', { market_id: p.market_id, side: p.redeemable_side });
        log(`   ✅ 赎回成功`);
      }
    }
  } catch (e) {}
}

// === MAIN ===

async function main() {
  log('🚀 Simmer Weather + ETH Bot 启动');
  log(`📈 Weather $SIM/trade | Edge ≥${MIN_EDGE*100}% | ETH 每5s | Redeem 每60s`);
  
  let lastW = 0, lastE = 0, lastR = 0;
  const REDEEM_INTERVAL = 60 * 1000; // 60秒
  const KLINE_CACHE_MS = 10000; // K线缓存10秒
  let klineCache = { data: null, ts: 0 };

  async function getKlines() {
    const now = Date.now();
    if (klineCache.data && now - klineCache.ts < KLINE_CACHE_MS) return klineCache.data;
    const r = await fetch('https://data-api.binance.vision/api/v3/klines?symbol=ETHUSDT&interval=1m&limit=30');
    if (Array.isArray(r)) { klineCache = { data: r, ts: now }; }
    return r;
  }

  while (true) {
    const now = Date.now();
    const today = new Date().toISOString().slice(0, 10);
    if (today !== state.today) { state.today = today; state.tradesToday = 0; state.weatherTraded.clear(); state.ethTraded.clear(); }

    // 慢循环: Weather (15min) + Redeem (60s)
    if (now - lastW > POLL_INTERVAL_WEATHER) {
      try { await weatherCycle(); } catch (e) { log(`💥 Weather: ${e.message}`); }
      lastW = now;
    }
    if (now - lastR > REDEEM_INTERVAL) {
      try { await redeemResolved(); log('🔄 Redeem 检查完成'); } catch (e) { log(`💥 Redeem: ${e.message}`); }
      lastR = now;
    }

    // ETH 交易已禁用
    try { await ethCycle(getKlines); } catch (e) { log(`💥 ETH: ${e.message}`); }

    await new Promise(r => setTimeout(r, 30000)); // ETH 关闭，改 30s
  }
}

main().catch(e => { console.error('Fatal:', e); process.exit(1); });
