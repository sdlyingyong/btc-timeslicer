#!/usr/bin/env node
// §64 PEPE 分片尾部增量：把 share/pepe/ 的 5m 末端补到「现在」（OKX PEPE-USDT-SWAP）
//
// 与 update_eth_data.cjs 同构，硬边界：
//   · 只追加 ts > 分片末根的 5m 柱子，历史段一根不改
//   · 只收已收盘（confirm==='1'）的柱子
//   · 第一页空返回 / 取数失败 → 显式 exit 1，绝不静默当成「没有新数据」
//   · 追加后由 5m 重新派生 15m/1h/4h/1d（1d 由 4h 按 UTC 00:00 聚合）
//   · 量能取第 7 列 volCcy（币本位），ctVal=10,000,000，禁止用 vol（张）
//
// 用法：
//   HTTPS_PROXY=http://127.0.0.1:10809 node update_pepe_data.cjs
//   node update_pepe_data.cjs --check      # 只报告会新增多少，不写盘
'use strict';
const fs = require('fs');
const path = require('path');
const B = require('./build_pepe_shards.cjs');

const REPO = __dirname;
const LIMIT = 300;
const MAX_PAGES = 200;              // 200 × 300 × 5m ≈ 42 天，覆盖正常断更
const SLEEP_MS = 250;
const CHECK_ONLY = process.argv.includes('--check');
const PROXY = process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '';
const sleep = ms => execSync(`sleep ${(ms / 1000).toFixed(3)}`);
const { execSync } = require('child_process');

function fetchJson(url, attempt = 0) {
  const MAX = 5;
  try {
    const px = PROXY ? `-x "${PROXY}" ` : '';
    const out = execSync(`curl -s -m 40 -A "Mozilla/5.0" ${px}"${url}"`,
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
    if (out.slice(0, 1) !== '{' && out.slice(0, 1) !== '[') {
      throw new Error('非 JSON 响应（' + out.slice(0, 80).replace(/\s+/g, ' ') + '）');
    }
    const j = JSON.parse(out);
    if (!j || j.code !== '0') throw new Error('OKX code=' + (j && j.code) + ' msg=' + (j && j.msg));
    return Array.isArray(j.data) ? j.data : [];
  } catch (e) {
    if (attempt < MAX - 1) {
      const wait = 1500 * (attempt + 1);
      console.warn(`fetch 失败（${e.message || e}），${wait}ms 后重试 ${attempt + 1}/${MAX - 1}`);
      sleep(wait);
      return fetchJson(url, attempt + 1);
    }
    throw e;
  }
}

// 抓 5m 尾部：从最新往回翻到「分片末根」，两个端点自动切换
function fetchTail(lastTs) {
  const cols = [];
  let after = null, pages = 0, ep = 'market/candles', prevOldest = Infinity;
  while (pages < MAX_PAGES) {
    let url = `https://www.okx.com/api/v5/${ep}?instId=${B.INST}&bar=5m&limit=${LIMIT}`;
    if (after) url += `&after=${after}`;
    let rows;
    try { rows = fetchJson(url); }
    catch (e) { console.error('[FAIL] OKX 取数失败，拒绝静默通过: ' + e.message); process.exit(1); }

    if (!rows.length) {
      if (ep === 'market/candles') { ep = 'market/history-candles'; continue; }
      if (pages === 0) {
        console.error('[FAIL] OKX 两个端点都没取到 PEPE 数据 —— 取数失败，拒绝静默通过');
        process.exit(1);
      }
      break;
    }
    for (const c of rows) cols.push(c);
    const oldest = Number(rows[rows.length - 1][0]);
    pages++;
    if (Math.floor(oldest / 60000) <= lastTs) break;
    if (oldest >= prevOldest) { console.warn(`端点 ${ep} 未推进，停止翻页`); break; }
    prevOldest = oldest;
    if (rows.length < LIMIT && ep === 'market/candles') ep = 'market/history-candles';
    after = oldest;
    sleep(SLEEP_MS);
  }
  console.log(`翻页 ${pages} 页，共取回 ${cols.length} 根原始 5m 蜡烛`);
  return B.parseRows(cols);
}

function main() {
  const got = B.loadShardsFromDisk();
  if (!got) { console.error('[FAIL] 未找到 share/pepe/manifest.js —— 请先跑 node build_pepe_shards.cjs'); process.exit(1); }
  const k5 = got.periods['5m'];
  const lastTs = k5[k5.length - 1][0];
  console.log(`当前分片：${got.manifest.years.length} 片 / ${k5.length} 根 5m / 末根 ${B.iso(lastTs)} / ctVal=${B.CT_VAL}`);

  const tail = fetchTail(lastTs);
  if (!tail.length) { console.error('[FAIL] OKX 返回 0 根可用 5m 蜡烛 —— 取数失败，拒绝静默通过'); process.exit(1); }

  const fresh = tail.filter(b => b[0] > lastTs);
  console.log(`OKX 可用 ${tail.length} 根，其中晚于分片末端 ${fresh.length} 根` +
    (fresh.length ? `（${B.iso(fresh[0][0])} → ${B.iso(fresh[fresh.length - 1][0])}）` : ''));
  if (!fresh.length) { console.log('无新数据，share/pepe/ 未改动'); process.exit(0); }

  const merged = k5.concat(fresh).sort((a, b) => a[0] - b[0]);
  let inc = true;
  for (let i = 1; i < merged.length; i++) if (merged[i][0] <= merged[i - 1][0]) { inc = false; break; }
  if (!inc) { console.error('[FAIL] 合并后 5m 时间戳非严格递增，拒绝写入'); process.exit(1); }

  const periods = B.derivePeriods(merged);
  B.checkPeriods(periods, true);
  const { years, counts, total } = B.splitYears(periods);
  B.checkCrossYear(periods, years);
  if (CHECK_ONLY) {
    console.log(`(--check 未写盘) 将新增 ${fresh.length} 根 5m，末端推进到 ${B.iso(merged[merged.length - 1][0])}`);
    process.exit(0);
  }
  B.writeAll(periods, years, counts, total);
  console.log(`\nshare/pepe/ 已更新：5m ${k5.length} → ${merged.length}（+${fresh.length}），末端 ${B.iso(merged[merged.length - 1][0])}`);
}

main();
