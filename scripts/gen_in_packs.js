// FC27 卡池球员（fut.gg "in packs" / pool_id=110）→ 上云 fc27/data/in_packs.json
//
// 数据源：fut.gg 前端 in-packs 页实际使用的分页搜索接口（从页面 chunk
//   assets.fut.gg/ts/assets/in-packs-BIaAjQlo.js 反推）：
//     https://www.fut.gg/api/fut/players/v2/27/?pool_id=110
//   注意 pool_id 必须是**标量**：pool_id[]=110 / in_packs=1 / inPacks=1 均无效，
//   会退回被截断的 10000 条全量列表（total=10000）⇒ 本脚本有上限守卫。
//   本机直连被 Cloudflare 拦（403 Just a moment），CI 同样 ⇒ 用 Playwright 过 CF 后同源 fetch；
//   本机可在 FUTGG_PROXY=http://127.0.0.1:7890 下让浏览器走代理。
//
// 产出只存 ID + 展示用的少量字段，不传图片：端上按 eaId 复用 players_fc27 的卡面/中文名。
//   云存储 fc{ver}/data/in_packs.json（固定路径镜像）+ fc{ver}/data/in_packs/<hash12>.json
//   元文档 meta_fc{ver}/in_packs（hash 幂等：内容未变跳过发布）
//   本地 cloud-data/fc{ver}/in_packs.json
//
// 用法：
//   node scripts/gen_in_packs.js --ver 27                        实时抓取 + 上云
//   node scripts/gen_in_packs.js --ver 27 --no-upload             实时抓取，仅本地产物
//   node scripts/gen_in_packs.js --from-file <api.json> --now <ISO> --no-upload
//       测试模式（source=snapshot）禁止上云。
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const UA = process.env.CF_UA || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36';
const TCB_ENV_ID = process.env.TCB_ENV_ID || '';
const META_NAME = 'in_packs';
const PAGE_URL = 'https://www.fut.gg/zh-cn/players/in-packs/';
const POOL_ID = 110;
const MIN_COUNT = 10;   // 低于此值视为数据源结构/参数失效
const MAX_COUNT = 500;  // 高于此值视为 pool_id 过滤失效（全量列表 total=10000）
const SLEEP = ms => new Promise(r => setTimeout(r, ms));

function parseArgs(argv) {
  const o = { ver: Number(process.env.FC_VER || 27), noUpload: false, fromFile: '', now: '' };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--ver') o.ver = Number(argv[++i]) || 27;
    else if (a === '--no-upload') o.noUpload = true;
    else if (a === '--from-file') o.fromFile = argv[++i];
    else if (a === '--now') o.now = argv[++i];
  }
  return o;
}

function apiUrl(ver) {
  return 'https://www.fut.gg/api/fut/players/v2/' + ver + '/?pool_id=' + POOL_ID;
}

// 直连试一次（CI 大概率 403，失败后由浏览器兜底）。
async function fetchDirect(url) {
  const r = await fetch(url, {
    headers: { 'User-Agent': UA, 'Referer': 'https://www.fut.gg/', 'Accept': 'application/json' },
    signal: AbortSignal.timeout(20000)
  });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const txt = await r.text();
  if (/^\s*</.test(txt)) throw new Error('返回 HTML（CF 拦截）');
  return JSON.parse(txt);
}

async function fetchViaBrowser(url, proxy) {
  let browser;
  try {
    const { chromium } = require('playwright');
    const launchArgs = ['--disable-blink-features=AutomationControlled', '--no-sandbox', '--disable-dev-shm-usage'];
    const opts = { headless: true, args: launchArgs };
    if (proxy) opts.proxy = { server: proxy }; // 本机 FUTGG_PROXY=http://127.0.0.1:7890
    try {
      browser = await chromium.launch(Object.assign({ channel: 'msedge' }, opts));
    } catch (e) {
      browser = await chromium.launch(opts);
    }
    const ctx = await browser.newContext({
      userAgent: UA, locale: 'zh-CN',
      viewport: { width: 1280, height: 900 }, timezoneId: 'Asia/Shanghai'
    });
    const page = await ctx.newPage();
    let opened = false, lastTitle = '';
    for (let a = 1; a <= 3 && !opened; a++) {
      try {
        const resp = await page.goto(PAGE_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
        console.log('[inpacks] goto HTTP ' + ((resp && resp.status()) || 0));
        for (let t = 0; t < 20; t++) {
          lastTitle = await page.title();
          if (!/just a moment|attention required|checking|access denied|403/i.test(lastTitle)) { opened = true; break; }
          await SLEEP(3000);
        }
        if (!opened) throw new Error('CF 未过: ' + lastTitle);
      } catch (e) {
        console.warn('[inpacks] 页面尝试 ' + a + ' 失败: ' + e.message);
        await SLEEP(10000);
      }
    }
    if (!opened) throw new Error('无法打开 in-packs 页（title=' + lastTitle + '）');
    return await page.evaluate(async function (u) {
      const r = await fetch(u, { credentials: 'same-origin', headers: { 'Accept': 'application/json' } });
      if (!r.ok) throw new Error('API HTTP ' + r.status);
      return await r.json();
    }, url);
  } finally {
    if (browser) { try { await browser.close(); } catch (e) {} }
  }
}

async function fetchLive(ver, proxy) {
  const url = apiUrl(ver);
  try {
    const j = await fetchDirect(url);
    console.log('[inpacks] 直连取数成功');
    return j;
  } catch (e) {
    console.warn('[inpacks] 直连失败（' + e.message + '），改走 Playwright 过 CF');
    return fetchViaBrowser(url, proxy);
  }
}

// 条数守卫：防止 pool_id 改号/接口改版后把端上卡池清空（下限）或灌进全量名单（上限）。
function guardCount(n) {
  if (!Number.isFinite(n)) throw new Error('total 不是数字');
  if (n < MIN_COUNT) throw new Error('卡池人数 ' + n + ' < ' + MIN_COUNT + '，疑似数据源失效，拒绝发布');
  if (n > MAX_COUNT) throw new Error('卡池人数 ' + n + ' > ' + MAX_COUNT + '，疑似 pool_id 过滤失效，拒绝发布');
}

function normalizePlayers(raw, ver, nowMs, source) {
  const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.data) ? raw.data : null);
  if (!list) throw new Error('API 响应缺 data 数组');
  guardCount(typeof raw === 'object' && raw && !Array.isArray(raw) && Number.isFinite(raw.total) ? raw.total : list.length);
  const seen = new Set();
  const players = [];
  for (const p of list) {
    const eaId = Number(p && p.eaId);
    if (!Number.isFinite(eaId) || eaId <= 0 || seen.has(eaId)) continue;
    seen.add(eaId);
    players.push({
      eaId: eaId,
      commonName: String((p && (p.commonName || p.cardName)) || ''),
      overall: Number((p && p.overall) || 0) || 0,
      rarityName: String((p && p.rarityName) || ''),
      position: String((p && p.position) || ''),
      price: Number((p && p.currentDbPrice) || 0) || 0
    });
  }
  players.sort(function (a, b) { return b.overall - a.overall || a.eaId - b.eaId; });
  guardCount(players.length);
  return {
    ver: ver,
    poolId: POOL_ID,
    source: source || 'fut.gg-live',
    fetchedAt: new Date(nowMs || Date.now()).toISOString(),
    count: players.length,
    eaIds: players.map(function (p) { return p.eaId; }),
    players: players
  };
}

// 与代币商城同口径：忽略时间戳与取数来源，只按名单内容算 hash ⇒ 幂等。
function contentHash(obj) {
  const stable = { ver: obj && obj.ver, poolId: obj && obj.poolId, eaIds: obj && obj.eaIds, players: obj && obj.players };
  return crypto.createHash('md5').update(JSON.stringify(stable)).digest('hex');
}

function initCloud() {
  const envId = process.env.TCB_ENV_ID || TCB_ENV_ID;
  const sid = process.env.TCB_SECRET_ID;
  const skey = process.env.TCB_SECRET_KEY;
  if (!envId || !sid || !skey) throw new Error('缺 TCB_ENV_ID / TCB_SECRET_ID / TCB_SECRET_KEY');
  const cloudbase = require('@cloudbase/node-sdk');
  return cloudbase.init({ env: envId, secretId: sid, secretKey: skey, timeout: 180000 });
}

async function readMetaDoc(app, ver) {
  try {
    const r = await app.database().collection('meta_fc' + ver).where({ _id: META_NAME }).limit(1).get();
    return (r && r.data && r.data[0]) || null;
  } catch (e) { return null; }
}

async function uploadWithRetry(app, cloudPath, buf) {
  const ATTEMPTS = 3, RACE_MS = 200000;
  let lastErr;
  for (let i = 0; i < ATTEMPTS; i++) {
    let timer = null;
    try {
      const up = await Promise.race([
        app.uploadFile({ cloudPath, fileContent: buf }),
        new Promise(function (_, rej) { timer = setTimeout(function () { rej(new Error('uploadFile 超时 ' + RACE_MS + 'ms')); }, RACE_MS); })
      ]);
      const fileID = (up && up.fileID) || '';
      if (!fileID) throw new Error('上传未拿到 fileID');
      const rb = await app.downloadFile({ fileID });
      if (!rb || !rb.fileContent || !rb.fileContent.length) throw new Error('回读空');
      return { fileID: fileID, rbBuf: rb.fileContent };
    } catch (e) {
      lastErr = e;
      console.error('  ⚠️ 上传/回读尝试 ' + (i + 1) + '/' + ATTEMPTS + ' 失败: ' + e.message);
    } finally { if (timer) clearTimeout(timer); }
  }
  throw lastErr || new Error('uploadWithRetry 全部失败');
}

async function publish(app, out, ver) {
  const hash = contentHash(out);
  const prev = await readMetaDoc(app, ver);
  if (prev && prev.hash === hash) {
    console.log('[inpacks] 内容未变化（hash=' + hash.slice(0, 8) + '）⇒ 跳过发布（幂等）');
    return;
  }
  const hashPath = 'fc' + ver + '/data/in_packs/' + hash.slice(0, 12) + '.json';
  const cloudPath = 'fc' + ver + '/data/in_packs.json';
  const buf = Buffer.from(JSON.stringify(out), 'utf8');
  const up = await uploadWithRetry(app, hashPath, buf);
  const rb = JSON.parse(up.rbBuf.toString('utf8'));
  if (rb.ver !== out.ver || rb.count !== out.count || rb.eaIds.length !== out.eaIds.length) throw new Error('回读内容不符');
  console.log('[inpacks] 已上云:', hashPath, '(' + buf.length + 'B)');

  try {
    await uploadWithRetry(app, cloudPath, buf);
    console.log('[inpacks] 已镜像到固定路径:', cloudPath);
  } catch (e) {
    console.warn('[inpacks] ⚠️ 固定路径镜像失败: ' + e.message);
  }

  const now = Date.now();
  await app.database().collection('meta_fc' + ver).doc(META_NAME).set({
    fileID: up.fileID,
    hash: hash,
    ts: now,
    count: out.count,
    fetchedAt: out.fetchedAt,
    updatedAt: new Date(now).toISOString()
  });
  console.log('[inpacks] 已写元文档 meta_fc' + ver + '/' + META_NAME + ' hash=' + hash.slice(0, 8));
}

async function main() {
  const ARGS = parseArgs(process.argv);
  const OUT = path.join(ROOT, 'cloud-data', 'fc' + ARGS.ver, 'in_packs.json');
  let raw, source;
  if (ARGS.fromFile) {
    source = 'snapshot';
    raw = JSON.parse(fs.readFileSync(ARGS.fromFile, 'utf8'));
    console.log('[inpacks] 测试模式（snapshot）: ' + ARGS.fromFile);
  } else {
    source = 'fut.gg-live';
    raw = await fetchLive(ARGS.ver, process.env.FUTGG_PROXY || '');
  }
  const out = normalizePlayers(raw, ARGS.ver, ARGS.now ? (Date.parse(ARGS.now) || Date.now()) : Date.now(), source);
  console.log('[inpacks] 卡池 ' + out.count + ' 人 / top=' + out.players.slice(0, 3).map(function (p) { return p.commonName + ' ' + p.overall; }).join(', '));
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log('[inpacks] 本地产物:', OUT, '(' + fs.statSync(OUT).size + ' bytes)');
  if (ARGS.noUpload || source === 'snapshot') { console.log('[inpacks] 跳过上云'); return; }
  await publish(initCloud(), out, ARGS.ver);
}

module.exports = {
  parseArgs: parseArgs,
  apiUrl: apiUrl,
  guardCount: guardCount,
  normalizePlayers: normalizePlayers,
  contentHash: contentHash,
  publish: publish
};

if (require.main === module) {
  main().then(function () {
    // @cloudbase/node-sdk 连接池不释放 ⇒ 先 flush 再显式退出（代币商城同款，CI 空转 12 分钟的修法）。
    Promise.all([
      new Promise(function (r) { process.stdout.write('', r); }),
      new Promise(function (r) { process.stderr.write('', r); })
    ]).then(function () { process.exit(0); });
  }).catch(function (e) {
    console.error('[inpacks] FATAL:', e.stack || e.message);
    process.exit(1);
  });
}
