// publish_static_index.js —— 公共静态索引（PC/Web 端数据主链 · 方案 B，2026-12-25）
//
// 背景：小程序端读「元文档」走云数据库：wx.cloud.database().collection('meta_fc27').doc(name).get()
//       → 拿 fileID → wx.cloud.downloadFile 直读 hash 命名静态 JSON（fc27/data/<name>/<name>.<hash8>.json）。
//       PC 端没有登录态（云开发 Web 匿名登录未开启），但**云存储 HTTPS 直连可用** —— 缺的只是
//       「meta 元文档怎么读」。本脚本把 meta_fc{ver} 集合的全部元文档**原样镜像**成一份
//       固定名公共 JSON，PC 读它即等价于读 meta 元文档集合：
//
//         云存储：fc{ver}/data/static_index.json（固定名，每次覆盖）
//         结构：  { schema, ver, generatedAt, ts, count, docs: { <_id>: <元文档原样> } }
//
//       为什么只写「一个索引文件」：
//         · 数据本体仍是 hash 命名（内容变=换名，天然绕开 CDN 缓存）；索引里只放 hash 文件的 fileID。
//         · 固定名覆盖会被 CDN 按路径缓存（实测 tcb.qcloud.la 有 X-Cache-Lookup: Cache Refresh Hit），
//           故 PC 端读本索引**必须带 ?t=<毫秒>（Cache Miss → 回源拿最新）**，见 eafc-PC/src/core/meta-index.js。
//         · 不改任何既有发布脚本 / 不动权限 / 不动云函数 / 不新增数据副本（roster 直接复用 meta 里的
//           分片 fileIDs，PC 解 zip 即可，不再另导 16MB 全量明文）。
//
// 触发：.github/workflows/public-index.yml（workflow_run 在相关发布 workflow 成功后自动串联 + 手动 dispatch）
// 用法：node scripts/publish_static_index.js [ver] [--no-upload]
//   退出码：0 成功；6 核心元文档缺失；7 核心文件读不到（索引会指向 404）；其它=异常
'use strict';

const fs = require('fs');
const path = require('path');
const cloudbase = require('@cloudbase/node-sdk');
const { cn } = require('./cn_time');

const ROOT = path.resolve(__dirname, '..');
const VER = Number(process.argv.slice(2).filter(function (a) { return /^\d+$/.test(a); })[0] || process.env.FC_VER || 27);
const NO_UPLOAD = process.argv.indexOf('--no-upload') >= 0;
const META_COLLECTION = 'meta_fc' + VER;
const CLOUD_PATH = 'fc' + VER + '/data/static_index.json';
const INDEX_SCHEMA = 1;

// PC 端首屏/核心页面必须依赖的元文档：缺任一个 → 索引不完整，宁可失败（保留上一版有效索引）
const CORE_DOCS = ['roster', 'get_sbcs', 'get_evolutions', 'objectives', 'detail_static', 'dict_basic',
  'feed_meta', 'card_pool', 'facets', 'player_zh_index'];

// ── 云初始化（与 gen_static_lists.js 同口径：env 优先，其次 .env.local）──
function loadEnv() {
  const f = path.join(ROOT, '.env.local');
  const out = {};
  if (fs.existsSync(f)) {
    fs.readFileSync(f, 'utf8').split(/\r?\n/).forEach(function (ln) {
      const m = /^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)$/.exec(ln);
      if (m) out[m[1]] = m[2].trim();
    });
  }
  return out;
}
function initCloud() {
  const env = loadEnv();
  const envId = process.env.TCB_ENV_ID || env.TCB_ENV_ID;
  const sid = process.env.TCB_SECRET_ID || env.TCB_SECRET_ID;
  const skey = process.env.TCB_SECRET_KEY || env.TCB_SECRET_KEY;
  if (!envId || !sid || !skey) throw new Error('缺 TCB_ENV_ID / TCB_SECRET_ID / TCB_SECRET_KEY');
  return cloudbase.init({ env: envId, secretId: sid, secretKey: skey, timeout: 120000 });
}

function shortFid(fid) { return fid ? String(fid).slice(0, 56) + (fid.length > 56 ? '…' : '') : ''; }

// cloud://env.bucket/path → https://bucket.tcb.qcloud.la/path（与 eafc-PC/src/core/format-bridge.js 同规则）
function toHttps(fileID) {
  if (typeof fileID !== 'string' || fileID.indexOf('cloud://') !== 0) return fileID;
  const rest = fileID.slice(8);
  const dot = rest.indexOf('.');
  if (dot < 0) return fileID;
  const after = rest.slice(dot + 1);
  const slash = after.indexOf('/');
  if (slash < 0) return fileID;
  return 'https://' + after.slice(0, slash) + '.tcb.qcloud.la/' + after.slice(slash + 1);
}

async function fetchAllDocs(app) {
  const db = app.database();
  const out = [];
  for (;;) {
    const r = await db.collection(META_COLLECTION).skip(out.length).limit(100).get();
    const d = (r && r.data) || [];
    if (!d.length) break;
    for (let i = 0; i < d.length; i++) out.push(d[i]);
    if (d.length < 100) break;
  }
  return out;
}

function buildIndex(ver, docs) {
  const map = {};
  docs.slice().sort(function (a, b) { return String(a._id) < String(b._id) ? -1 : 1; }).forEach(function (d) {
    map[String(d._id)] = d;
  });
  const ts = Date.now();
  return { schema: INDEX_SCHEMA, ver: String(ver), generatedAt: new Date(ts).toISOString(), ts: ts, tsCn: cn(ts), count: docs.length, docs: map };
}

// 核心元文档自检：存在 + 有 fileID/fileIDs；再 HEAD 一下对应 https（fileID 已被清理时会 404 → 索引会指向死链）
// 与网络抖动区分：4xx 立即判真缺失，fetch failed / 超时 / 连接重置退避重试；并发 4 + 8s 超时避免单次挂满 4 分钟。
async function headWithRetry(u) {
  const BACKOFF = [0, 500, 1500, 3000];
  let lastStatus = '';
  for (let tryN = 0; tryN < BACKOFF.length; tryN++) {
    if (BACKOFF[tryN]) await new Promise(function (r) { setTimeout(r, BACKOFF[tryN]); });
    try {
      const r = await fetch(u, { method: 'HEAD', signal: AbortSignal.timeout(8000) });
      if (r.ok) return { ok: true, status: String(r.status) };
      lastStatus = 'HTTP ' + r.status;
      if (r.status >= 400 && r.status < 500) return { ok: false, status: lastStatus };
    } catch (e) { lastStatus = String((e && e.message) || e); }
  }
  return { ok: false, status: lastStatus };
}

async function verifyCore(index, skipHttp) {
  const errs = [];
  const tasks = [];
  for (const name of CORE_DOCS) {
    const d = index.docs[name];
    if (!d) { errs.push('缺核心元文档 ' + name); continue; }
    if (name === 'facets') continue;   // facets 是数据本体（无 fileID）
    const ids = Array.isArray(d.fileIDs) && d.fileIDs.length ? d.fileIDs : (d.fileID ? [d.fileID] : []);
    if (!ids.length) { errs.push(name + ' 无 fileID/fileIDs'); continue; }
    if (skipHttp) continue;
    for (let i = 0; i < ids.length; i++) {
      tasks.push({ label: name + (ids.length > 1 ? ('[' + i + ']') : ''), url: toHttps(ids[i]) });
    }
  }
  const CONC = 4;
  for (let i = 0; i < tasks.length; i += CONC) {
    const batch = tasks.slice(i, i + CONC);
    const results = await Promise.all(batch.map(function (t) { return headWithRetry(t.url); }));
    results.forEach(function (res, j) {
      if (!res.ok) errs.push(batch[j].label + ' 文件不可达 ' + res.status + ' ' + shortFid(batch[j].url));
    });
  }
  return errs;
}

// 与 gen_static_lists#uploadWithRetry 同口径：3 次重试 + race 200s（须 > SDK timeout 180s）+ 回读
async function uploadWithRetry(app, cloudPath, buf) {
  const ATTEMPTS = 3;
  const RACE_MS = 200000;
  let lastErr;
  for (let i = 0; i < ATTEMPTS; i++) {
    let raceTimer = null;
    try {
      const up = await Promise.race([
        app.uploadFile({ cloudPath: cloudPath, fileContent: buf }),
        new Promise(function (_, rej) {
          raceTimer = setTimeout(function () { rej(new Error('uploadFile 超时 ' + RACE_MS + 'ms（已 abort）')); }, RACE_MS);
        })
      ]);
      const fileID = (up && up.fileID) || '';
      if (!fileID) throw new Error('上传未拿到 fileID');
      const rb = await app.downloadFile({ fileID: fileID });
      const rbBuf = rb && rb.fileContent;
      if (!rbBuf || !rbBuf.length) throw new Error('回读空');
      return { fileID: fileID, rbBuf: rbBuf };
    } catch (e) {
      lastErr = e;
      console.error('  ⚠️ 上传/回读尝试 ' + (i + 1) + '/' + ATTEMPTS + ' 失败: ' + e.message);
    } finally {
      if (raceTimer) clearTimeout(raceTimer);
    }
  }
  throw lastErr || new Error('uploadWithRetry 全部 ' + ATTEMPTS + ' 次失败');
}

async function run() {
  const app = initCloud();
  const skipHttp = process.argv.indexOf('--skip-http') >= 0;
  let docs = await fetchAllDocs(app);
  console.log('[static_index] 读 ' + META_COLLECTION + ' = ' + docs.length + ' 个元文档');
  if (!docs.length) { console.error('meta 集合为空，拒绝生成'); process.exit(6); }

  let index = buildIndex(VER, docs);
  // 核心自检（--no-upload 时仍检查（网络可通用），可用 --skip-http 跳过）
  let errs = await verifyCore(index, skipHttp);
  if (errs.length) {
    // 上游发布窗口期 meta 与文件可能短暂错位（如 dict_basic 换 hash 并删旧文件），
    // 或腾讯云 CDN 有分钟级抖动 → 重读 meta 最多再复检 2 轮（等待 10s / 20s）
    for (let round = 1; errs.length && round <= 2; round++) {
      console.warn('[static_index] 核心自检未通过，等待 ' + (10 * round) + 's 后重读 meta 复检（第 ' + round + '/2 轮）：\n  - ' + errs.join('\n  - '));
      await new Promise(function (r) { setTimeout(r, 10000 * round); });
      docs = await fetchAllDocs(app);
      index = buildIndex(VER, docs);
      errs = await verifyCore(index, skipHttp);
    }
  }
  if (errs.length) {
    console.error('[static_index] ❌ 核心自检失败（不发布，保留上一版索引）：\n  - ' + errs.join('\n  - '));
    process.exit(7);
  }
  console.log('[static_index] 核心元文档自检通过（' + CORE_DOCS.length + ' 项）');

  const jsonStr = JSON.stringify(index);
  const buf = Buffer.from(jsonStr, 'utf8');
  console.log('[static_index] index 大小 ' + (buf.length / 1024).toFixed(1) + 'KB · docs=' + index.count);

  if (NO_UPLOAD) {
    console.log('[static_index] --no-upload：跳过上传。docs 示例：' +
      Object.keys(index.docs).slice(0, 8).join(', ') + ' …');
    process.exit(0);
  }

  const up = await uploadWithRetry(app, CLOUD_PATH, buf);
  console.log('[static_index] 已上传 ' + CLOUD_PATH + ' → ' + shortFid(up.fileID));

  // 回读断言（规则 100）：uploadFile 会假成功 → 必须读回解析比对 schema/count/ts
  // 固定名覆盖后 downloadFile 可能命中上一次旧版本 → 改用 PC 端读法（?t= 绕 CDN 缓存）重试
  function rbOk(j) {
    return !!(j && j.schema === INDEX_SCHEMA && j.docs && Object.keys(j.docs).length === index.count && j.ts === index.ts);
  }
  let rb = null;
  try { rb = JSON.parse(up.rbBuf.toString('utf8')); } catch (e) { rb = null; }
  let verified = rbOk(rb);
  if (verified) {
    console.log('[static_index] downloadFile 回读断言 OK · count=' + rb.count + ' ts=' + rb.ts);
  } else {
    console.warn('[static_index] downloadFile 回读与本次不一致（ts=' + (rb && rb.ts) + '），改用 ?t= 公网回读重试');
  }
  let lastErr = '';
  for (let i = 0; !verified && i < 3; i++) {
    if (i > 0) await new Promise(function (r) { setTimeout(r, 1000); });
    const pubUrl = toHttps(up.fileID) + '?t=' + Date.now();
    try {
      const r = await fetch(pubUrl);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      if (!rbOk(j)) throw new Error('ts=' + (j && j.ts) + ' count=' + (j && j.docs ? Object.keys(j.docs).length : '?') + '（期望 ts=' + index.ts + ' count=' + index.count + '）');
      verified = true;
      console.log('[static_index] 公网回读断言 OK（?t= 绕缓存，第 ' + (i + 1) + ' 次）· count=' + j.count + ' ts=' + j.ts);
    } catch (e) {
      lastErr = String((e && e.message) || e);
      console.warn('  ⚠️ 公网回读 ' + (i + 1) + '/3 未通过: ' + lastErr);
    }
  }
  if (!verified) {
    console.error('[static_index] ❌ 回读断言失败：schema/count/ts 与上传不一致；公网最后一次: ' + lastErr);
    process.exit(8);
  }
  console.log('PUBLIC_INDEX_OK docs=' + index.count + ' bytes=' + buf.length + ' ts=' + index.ts);
}

if (require.main === module) {
  run().catch(function (e) { console.error('失败:', e); process.exit(1); });
}

module.exports = { buildIndex: buildIndex, verifyCore: verifyCore, toHttps: toHttps, CORE_DOCS: CORE_DOCS, CLOUD_PATH: CLOUD_PATH, INDEX_SCHEMA: INDEX_SCHEMA };
