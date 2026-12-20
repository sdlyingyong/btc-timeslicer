#!/usr/bin/env node
// PEPE 全量历史 → 5m 基础 + 15m/1h/4h/1d 派生 → 按 UTC 自然年分片（share/pepe/YYYY.js + manifest.js）
//
// 数据源：OKX PEPE-USDT-SWAP 永续（不做现货）。PEPE 现货 2023-04 上线，但 OKX 永续
//         public/instruments 实测 listTime=1683086101049 → 2023-05-03T01:15Z，历史从那时起。
//
// 口径铁律（沿用 btc-timeslicer-ops 的 100 倍量能事故教训）：
//   · OKX 蜡烛第 6 列（index 5）vol   = 张数
//   · OKX 蜡烛第 7 列（index 6）volCcy = 币本位数量（PEPE 个）
//     ✅ 实测 ctVal = 10,000,000 PEPE/张（public/instruments 返回 "ctVal":"10000000"）
//     验证：vol=5605.9 张 → volCcy=56,059,000,000 PEPE，比值正好 1e7。
//     ⇒ 必须存 **volCcy（index 6）**，存 vol 会让量能差 1e7 倍。
//   · 1d 必须由 4h 按 UTC 00:00 聚合（OKX 原生 1D 锚 16:00 UTC，网格错位）。
//     本脚本链：5m → 15m → 1h → 4h → 1d（后者由 4h 按 floor(ts/1440)*1440 聚合）。
//
// 用法：
//   HTTPS_PROXY=http://127.0.0.1:10809 node build_pepe_shards.cjs          # 联网抓全量（一次性，幂等）
//   node build_pepe_shards.cjs --check                                     # 只读校验已产出分片，不联网不写盘
'use strict';
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const REPO = __dirname;
const OUT_DIR = path.join(REPO, 'share', 'pepe');
const INST = 'PEPE-USDT-SWAP';
const CT_VAL = 10000000;   // OKX public/instruments 实测 ctVal=10000000 PEPE/张；volCcy = vol × CT_VAL
const LIST_TS = Math.floor(1683086101049 / 60000);   // 2023-05-03T01:15Z（PEPE-USDT-SWAP 上线）
const PERIODS = ['5m', '15m', '1h', '4h', '1d'];
const STEP = { '5m': 5, '15m': 15, '1h': 60, '4h': 240, '1d': 1440 };
const WIN = { '5m': 8000, '15m': 2000, '1h': 500, '4h': 200, '1d': 60 };
const VOL_STEP_MAX = 20;      // 正常行情历史最大台阶约 2.9 倍；20 倍可拦住 vol/volCcy 混用
const LIMIT = 300;            // OKX 单页上限（实测）
const SLEEP_MS = 250;         // 翻页间隔，避免限频（OKX 偶发返回 WAF HTML，宁可慢一点）
const MAX_PAGES = 4000;       // 4000 × 300 × 5m ≈ 38 年，足够
const CURL_TIMEOUT = 40;
const PROXY = process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '';
const CHECK_ONLY = process.argv.includes('--check');

const sleep = ms => execSync(`sleep ${(ms / 1000).toFixed(3)}`);
const iso = tMin => (tMin === undefined || tMin === null) ? '--' : new Date(tMin * 60000).toISOString().replace('.000Z', 'Z');
const utcYear = tMin => new Date(tMin * 60000).getUTCFullYear();
const r6 = v => Math.round(v * 1e6) / 1e6;   // PEPE volCcy 量级 1e10~1e12，×1e6 仍在 JS 安全整数内

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('PASS  ' + name + (extra ? '  [' + extra + ']' : '')); }
  else { fail++; console.log('FAIL  ' + name + (extra ? '  [' + extra + ']' : '')); }
  return !!cond;
}

// 进度输出（用户铁律：当前步骤 + 已耗时 + 预计剩余；写 stdout 保证管道下不丢）
function progress(stage, detail, elapsedSec, remainSec) {
  const fmt = s => (s == null || !isFinite(s)) ? '?' : (s < 60 ? s.toFixed(0) + 's' : (s / 60).toFixed(1) + 'm');
  process.stdout.write(`\r[${stage}] ${detail} | 已耗时 ${fmt(elapsedSec)} | 预计剩余 ${fmt(remainSec)}   `);
}
function progressDone(msg) { process.stdout.write('\r' + ' '.repeat(110) + '\r' + msg + '\n'); }

// ---------- 抓数 ----------
function fetchJson(url, attempt = 0) {
  const MAX = 5;
  try {
    const px = PROXY ? `-x "${PROXY}" ` : '';
    const out = execSync(`curl -s -m ${CURL_TIMEOUT} -A "Mozilla/5.0" ${px}"${url}"`,
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
    const head = out.slice(0, 1);
    if (head !== '{' && head !== '[') {
      throw new Error('非 JSON 响应（' + out.slice(0, 80).replace(/\s+/g, ' ') + '）');
    }
    const j = JSON.parse(out);
    if (!j || j.code !== '0') throw new Error('OKX code=' + (j && j.code) + ' msg=' + (j && j.msg));
    return Array.isArray(j.data) ? j.data : [];
  } catch (e) {
    if (attempt < MAX - 1) {
      const wait = 1500 * (attempt + 1);
      console.warn(`\nfetch 失败（${e.message || e}）URL=${url}，${wait}ms 后重试 ${attempt + 1}/${MAX - 1}`);
      sleep(wait);
      return fetchJson(url, attempt + 1);
    }
    throw e;
  }
}

// OKX 原始蜡烛 → 内部格式 [tsMin, o, h, l, c, volCcy]。
// ⚠️ v = +c[6]（第 7 列 volCcy，币本位），绝不是 +c[5]（第 6 列 vol，张）。
//    本脚本所有 5 个周期都由这一种口径派生，不会出现历史段/追加段单位不一致。
function parseRows(rows) {
  const out = [];
  for (const c of rows) {
    if (!Array.isArray(c) || c.length < 9) continue;
    if (String(c[8]) !== '1') continue;                 // 只要已收盘
    const ts = Math.floor(+c[0] / 60000);
    const o = +c[1], h = +c[2], l = +c[3], cl = +c[4], v = +c[6];
    if (![ts, o, h, l, cl, v].every(Number.isFinite)) continue;
    if (v < 0) continue;
    out.push([ts, o, h, l, cl, r6(v)]);
  }
  return out;
}

// 5m 全量：market/candles 快照 → history-candles 历史，after 向前翻页到上线时间。
function fetchAll5m() {
  const t0 = Date.now();
  const seen = new Set(), rows = [];
  let after = null, ep = 'market/candles', pages = 0, prevOldest = Infinity;

  while (pages < MAX_PAGES) {
    let url = `https://www.okx.com/api/v5/${ep}?instId=${INST}&bar=5m&limit=${LIMIT}`;
    if (after) url += `&after=${after}`;
    let data;
    try { data = fetchJson(url); }
    catch (e) { throw new Error('取数失败，拒绝静默通过: ' + e.message); }

    if (data.length === 0) {
      if (ep === 'market/candles') { ep = 'market/history-candles'; progressDone('快照端点到底 → 切 history-candles 继续回补'); continue; }
      break;                                            // 历史端点也到底 = 到上线时间了
    }
    for (const b of parseRows(data)) {
      if (!seen.has(b[0])) { seen.add(b[0]); rows.push(b); }
    }
    const oldestMs = Number(data[data.length - 1][0]);
    const oldest = Math.floor(oldestMs / 60000);
    pages++;

    if (pages === 1 || pages % 25 === 0) {
      const elapsed = (Date.now() - t0) / 1000;
      const pagesLeft = Math.max(0, Math.floor((oldest - LIST_TS) / (LIMIT * 5)));
      const perPage = pages === 1 ? 0.5 : elapsed / pages;
      progress('抓取 5m', `页 ${pages} / 已取 ${rows.length} 根 / 最早 ${iso(oldest)}`,
        elapsed, pagesLeft * perPage);
    }
    if (oldest <= LIST_TS) break;                        // 已覆盖上线时间
    if (oldest >= prevOldest) { console.warn(`\n端点 ${ep} 未推进（oldest 未变小），停止翻页`); break; }
    prevOldest = oldest;
    if (data.length < LIMIT && ep === 'market/candles') {
      ep = 'market/history-candles';
      progressDone(`快照端点剩 ${data.length} 根 → 切 history-candles（目标 ${iso(LIST_TS)}）`);
    }
    after = oldestMs;
    sleep(SLEEP_MS);
  }

  progressDone(`抓取完成：${pages} 页 / ${rows.length} 根去重 5m / 最早 ${rows.length ? iso(rows[0][0]) : '--'} / 耗时 ${((Date.now() - t0) / 1000).toFixed(0)}s`);
  if (!rows.length) throw new Error('OKX 返回 0 根可用 5m 蜡烛 —— 取数失败，拒绝静默通过');
  rows.sort((a, b) => a[0] - b[0]);
  return rows;
}

// ---------- 派生 ----------
// 按 step 分钟聚合（slot = floor(ts/step)*step，UTC 网格）。
// 1d 明确由 4h 派生（而不是直接抓 OKX 1D）：4h 已锚 UTC 00/04/08/12/16/20，
// 再按 floor(ts/1440)*1440 聚合即得 00:00 UTC 锚定的日线。
function resample(bars, step) {
  const out = [];
  for (const b of bars) {
    const slot = Math.floor(b[0] / step) * step;
    const last = out[out.length - 1];
    if (!last || last[0] !== slot) out.push([slot, b[1], b[2], b[3], b[4], b[5]]);
    else {
      last[2] = Math.max(last[2], b[2]);
      last[3] = Math.min(last[3], b[3]);
      last[4] = b[4];
      last[5] = r6(last[5] + b[5]);
    }
  }
  return out;
}
function derivePeriods(k5) {
  const k15 = resample(k5, 15);
  const k1h = resample(k15, 60);
  const k4h = resample(k1h, 240);
  const k1d = resample(k4h, 1440);     // ← 1d 由 4h 聚合，UTC 00:00 锚定
  return { '5m': k5, '15m': k15, '1h': k1h, '4h': k4h, '1d': k1d };
}

// ---------- 校验 ----------
function checkPeriods(periods, strict) {
  for (const p of PERIODS) {
    const a = periods[p], g = STEP[p];
    if (!check(p + ' 非空', Array.isArray(a) && a.length > 0, 'n=' + (a ? a.length : 0))) continue;
    let inc = true, gap = 0, mis = 0, gapAt = -1;
    for (let i = 1; i < a.length; i++) {
      if (a[i][0] <= a[i - 1][0]) inc = false;
      if (a[i][0] - a[i - 1][0] !== g) { gap++; if (gapAt < 0) gapAt = i; }
      if (a[i][0] % g !== 0) mis++;
    }
    check(p + ' 时间戳严格递增', inc, inc ? '' : 'non-inc');
    check(p + ' gap=' + gap + ' mis=' + mis, (strict ? (gap === 0 && mis === 0) : (mis === 0)),
      gapAt >= 0 ? '首处 ' + iso(a[gapAt][0]) : '');
    check(p + ' OHLCV 有限非负', a.every(b => b.length >= 6 &&
      [b[1], b[2], b[3], b[4]].every(v => Number.isFinite(v) && v > 0) && Number.isFinite(b[5]) && b[5] >= 0));
  }
  check('1d 全部锚定 UTC 00:00', periods['1d'].every(b => b[0] % 1440 === 0));
  check('5m 起点不早于 PEPE 永续上线', periods['5m'][0][0] >= LIST_TS, iso(periods['5m'][0][0]));

  // 量能口径：滚动均值最大台阶（正常行情 <3，口径混用会 >20）
  let maxStep = 0, maxStepAt = 0, maxStepPer = '';
  for (const p of PERIODS) {
    const a = periods[p];
    const win = Math.min(WIN[p], Math.max(1, Math.floor(a.length / 4)));
    if (a.length <= win * 2) continue;
    const P = new Float64Array(a.length + 1);
    for (let i = 0; i < a.length; i++) P[i + 1] = P[i] + (+a[i][5] || 0);
    for (let i = win; i < a.length - win; i++) {
      const before = (P[i] - P[i - win]) / win, after = (P[i + win] - P[i]) / win;
      if (before <= 0 || after <= 0) continue;
      const r = after / before;
      if (r > maxStep) { maxStep = r; maxStepAt = a[i][0]; maxStepPer = p; }
    }
  }
  check('量能口径（滚动台阶 < ' + VOL_STEP_MAX + '，存 volCcy 不存 vol）', maxStep < VOL_STEP_MAX,
    '×' + maxStep.toFixed(2) + ' @ ' + iso(maxStepAt) + ' (' + maxStepPer + ')');
  return maxStep;
}
function checkCrossYear(periods, years) {
  for (const p of PERIODS) {
    const byYear = new Map();
    for (const b of periods[p]) {
      const y = utcYear(b[0]);
      if (!byYear.has(y)) byYear.set(y, []);
      byYear.get(y).push(b);
    }
    let ok = true, why = '';
    for (let i = 1; i < years.length; i++) {
      const prev = byYear.get(years[i - 1]), cur = byYear.get(years[i]);
      if (!prev || !cur) continue;
      const a = prev[prev.length - 1][0], b = cur[0][0];
      if (b - a !== STEP[p]) { ok = false; why = years[i - 1] + '末' + iso(a) + ' → ' + years[i] + '首' + iso(b) + ' 差' + (b - a); break; }
    }
    check(p + ' 跨年无缝（上年末 + step == 下年首）', ok, why || (years.length - 1) + ' 处衔接');
  }
}
function splitYears(periods) {
  const years = [...new Set(periods['5m'].map(b => utcYear(b[0])))].sort((a, b) => a - b);
  const counts = {}, total = {};
  for (const y of years) counts[y] = {};
  for (const p of PERIODS) {
    for (const b of periods[p]) {
      const y = utcYear(b[0]);
      counts[y][p] = (counts[y][p] || 0) + 1;
    }
    total[p] = periods[p].length;
  }
  return { years, counts, total };
}

// ---------- 写盘 / 读盘 ----------
function shardBody(year, periods) {
  const o = {};
  for (const p of PERIODS) o[p] = periods[p].filter(b => utcYear(b[0]) === year);
  return JSON.stringify(o);
}
function writeAll(periods, years, counts, total) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const files = [];
  for (const y of years) {
    const txt = 'window.PEPEFUT_SHARDS=window.PEPEFUT_SHARDS||{};\n' +
      'window.PEPEFUT_SHARDS[' + y + ']=' + shardBody(y, periods) + ';\n';
    const f = path.join(OUT_DIR, y + '.js');
    const old = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null;
    if (old !== txt) fs.writeFileSync(f, txt);
    files.push({ y, bytes: Buffer.byteLength(txt), changed: old !== txt });
  }
  const manifest = {
    sym: 'PEPE', inst: INST, ctVal: CT_VAL,
    src: 'OKX ' + INST + ' (perpetual only)',
    first: iso(periods['5m'][0][0]),
    last: iso(periods['5m'][periods['5m'].length - 1][0]),
    years: years, counts: counts, total: total,
    builtAt: new Date().toISOString().slice(0, 10)
  };
  const mTxt = 'window.PEPEFUT_MANIFEST=' + JSON.stringify(manifest) + ';\n';
  const mf = path.join(OUT_DIR, 'manifest.js');
  const mOld = fs.existsSync(mf) ? fs.readFileSync(mf, 'utf8') : null;
  if (mOld !== mTxt) fs.writeFileSync(mf, mTxt);

  console.log('\n--- share/pepe/ 产出 ---');
  let sum = 0;
  for (const f of files) {
    sum += f.bytes;
    console.log(`  ${f.y}.js  ${(f.bytes / 1048576).toFixed(2)}MB  ${f.changed ? '（写入）' : '（未变）'}  n5m=${counts[f.y]['5m']}`);
  }
  console.log(`  manifest.js  ${Buffer.byteLength(mTxt)}B`);
  console.log(`  合计 ${(sum / 1048576).toFixed(2)}MB / ${files.length} 片`);
  // 强不变量：源无缺口 ⇒ 每周期根数 == 覆盖槽位数
  const slots = step => Math.floor(periods['5m'][periods['5m'].length - 1][0] / step)
                      - Math.floor(periods['5m'][0][0] / step) + 1;
  for (const p of ['15m', '1h', '4h', '1d']) {
    check('产出 ' + p + ' 根数 == 覆盖槽位数', periods[p].length === slots(STEP[p]),
      periods[p].length + ' vs ' + slots(STEP[p]));
  }
}
function loadShardsFromDisk() {
  const mf = path.join(OUT_DIR, 'manifest.js');
  if (!fs.existsSync(mf)) return null;
  const mm = /window\.PEPEFUT_MANIFEST\s*=\s*(\{[\s\S]*\})\s*;/.exec(fs.readFileSync(mf, 'utf8'));
  if (!mm) return null;
  const manifest = JSON.parse(mm[1]);
  const periods = {};
  for (const p of PERIODS) periods[p] = [];
  for (const y of manifest.years) {
    const f = path.join(OUT_DIR, y + '.js');
    if (!fs.existsSync(f)) throw new Error('缺少分片 ' + f);
    const m = new RegExp('window\\.PEPEFUT_SHARDS\\[' + y + '\\]\\s*=\\s*(\\{[\\s\\S]*\\})\\s*;').exec(fs.readFileSync(f, 'utf8'));
    if (!m) throw new Error('分片解析失败 ' + f);
    const o = JSON.parse(m[1]);
    for (const p of PERIODS) {
      if (!Array.isArray(o[p])) throw new Error(f + ' 缺周期 ' + p);
      periods[p] = periods[p].concat(o[p]);
    }
  }
  for (const p of PERIODS) periods[p].sort((a, b) => a[0] - b[0]);
  return { manifest, periods };
}

// ---------- main ----------
function main() {
  if (CHECK_ONLY) {
    const got = loadShardsFromDisk();
    if (!got) { console.error('[FAIL] 未找到 share/pepe/manifest.js —— 请先跑 node build_pepe_shards.cjs'); process.exit(1); }
    console.log('校验已产出 PEPE 分片：' + got.manifest.years.length + ' 片 / ' + got.manifest.src);
    checkPeriods(got.periods, true);
    checkCrossYear(got.periods, got.manifest.years);
    check('manifest.total 逐周期自洽', PERIODS.every(p => got.manifest.total[p] === got.periods[p].length));
    console.log(`\n校验结果: ${pass} PASS / ${fail} FAIL`);
    process.exit(fail ? 1 : 0);
  }
  console.log('=== PEPE 全量历史构建（OKX ' + INST + ' 永续，5m 基础，volCcy 口径）===');
  const k5 = fetchAll5m();
  console.log('开始校验 5 个周期…');
  const periods = derivePeriods(k5);
  checkPeriods(periods, true);
  const { years, counts, total } = splitYears(periods);
  checkCrossYear(periods, years);
  check('年份数 ≥ 3', years.length >= 3, years.join(','));
  if (fail) { console.error('\n校验未通过，不写盘。'); process.exit(1); }
  writeAll(periods, years, counts, total);
  console.log(`\n构建结果: ${pass} PASS / ${fail} FAIL`);
}

if (require.main === module) main();
module.exports = {
  INST, CT_VAL, LIST_TS, PERIODS, STEP, WIN, OUT_DIR,
  iso, utcYear, r6, resample, derivePeriods, checkPeriods, checkCrossYear, splitYears,
  writeAll, loadShardsFromDisk, fetchAll5m, parseRows, fetchJson
};
