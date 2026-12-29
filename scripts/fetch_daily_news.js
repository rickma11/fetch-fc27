// fetch_daily_news.js —— 每日 4 次抓公众号「每日资讯」合集首屏，发布静态 JSON 供小程序热更新。
//
// 数据源：album_id=3754894729016803333（按出现顺序＝新→旧），标题统一去掉「【FC27】」前缀。
// 落盘：云存储 fc27/data/daily_news/daily_news.<ts>.json + meta_fc27/daily_news 元文档（fileID/ts）。
//       端上 utils/cloudJson#fetchMetaDoc('daily_news') 直读，零云函数、不发版；抓取失败不覆盖旧快照。
//
// 用法：node scripts/fetch_daily_news.js [--dry]
// CI 注入：TCB_ENV_ID/TCB_SECRET_ID/TCB_SECRET_KEY、SCT_SENDKEY（可选）
// 本机代理：NEWS_PROXY=http://127.0.0.1:7890（CI 不设走直连）

'use strict';

const crypto = require('crypto');
const { execFile } = require('child_process');
const cloudbase = require('@cloudbase/node-sdk');
const { resolve: resolveTcb } = require('./tcb_env');

const VER = 27;
const DRY = process.argv.includes('--dry');
const ALBUM_ID = '3754894729016803333';
const CLOUD_DIR = 'fc' + VER + '/data/daily_news/';
const META_COLLECTION = 'meta_fc' + VER;
const META_DOC = 'daily_news';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const PROXY = process.env.NEWS_PROXY || process.env.FUTBIN_PROXY || '';

function nowIso() { return new Date().toISOString(); }
function decodeEnt(s) {
  return String(s || '').replace(/&amp;/g, '&').replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}
function mpUrl(u) {
  const s = decodeEnt(u).trim();
  if (!/^https?:\/\/mp\.weixin\.qq\.com\/s([/?#]|$)/i.test(s)) return '';
  return s.replace(/^http:\/\//i, 'https://');
}
function hash8(buf) { return crypto.createHash('md5').update(buf).digest('hex').slice(0, 8); }

function curlText(url) {
  return new Promise(function (resolve, reject) {
    const args = ['-sL', '--compressed', '--max-time', '25', '-A', UA];
    if (PROXY) args.push('-x', PROXY);
    args.push(url);
    execFile('curl', args, { maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' },
      function (err, stdout) { err ? reject(err) : resolve(stdout); });
  });
}

function initCloud() {
  const c = resolveTcb();
  if (c.missing.length) throw new Error(c.hint);
  return cloudbase.init({ env: c.ENV_ID, secretId: c.SECRET_ID, secretKey: c.SECRET_KEY, timeout: 60000 });
}

function bjTime(sec) {
  const d = new Date((Number(sec) || 0) * 1000 + 8 * 3600 * 1000);
  const p = function (n) { return n < 10 ? '0' + n : '' + n; };
  return {
    day: d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()),
    time: p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) + ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes())
  };
}

function parseAlbum(html) {
  const blocks = html.split(/<li[^>]*class="album__list-item/).slice(1);
  const seen = new Set();
  const out = [];
  blocks.forEach(function (b) {
    const url = mpUrl((/data-link="([^"]+)"/.exec(b) || [])[1]);
    const rawTitle = decodeEnt((/data-title="([^"]+)"/.exec(b) || [])[1]);
    const ct = (/class="[^"]*js_article_create_time[^"]*"[^>]*>\s*(\d+)\s*</.exec(b) ||
                /create_time="([^"]+)"/.exec(b) || [])[1] || '';
    if (!url || !rawTitle || seen.has(url)) return;
    seen.add(url);
    const bt = bjTime(ct);
    out.push({
      title: rawTitle.replace(/^【FC27】\s*/, ''),
      url: url,
      day: bt.day,
      time: bt.time,
      ts: Number(ct) || 0
    });
  });
  return out.slice(0, 30);
}

async function notify(title, desp) {
  const key = process.env.SCT_SENDKEY;
  if (!key) return;
  try {
    await fetch('https://sctapi.ftqq.com/' + key + '.send', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ title: title, desp: desp }).toString(),
      signal: AbortSignal.timeout(10000)
    });
  } catch (e) { console.warn('[notify] 推送失败: ' + e.message); }
}

async function main() {
  const started = Date.now();
  const url = 'https://mp.weixin.qq.com/mp/appmsgalbum?__biz=MzA5MzE2NzgyMQ==&action=getalbum&album_id=' + ALBUM_ID;
  const html = await curlText(url);
  const list = parseAlbum(html);
  if (!list.length) throw new Error('资讯合集未解析到文章（页面结构变化或风控）');
  console.log('[资讯] 解析 ' + list.length + ' 篇；最新: ' + list[0].title.slice(0, 60));
  if (DRY) { console.log(JSON.stringify(list.slice(0, 3), null, 2)); return; }

  const app = initCloud();
  const ts = Date.now();
  const body = { generatedAt: nowIso(), count: list.length, list: list };
  const buf = Buffer.from(JSON.stringify(body, null, 1), 'utf8');
  const hash = hash8(buf);
  const cloudPath = CLOUD_DIR + 'daily_news.' + ts + '.json';
  const up = await app.uploadFile({ cloudPath: cloudPath, fileContent: buf });
  if (!up || !up.fileID) throw new Error('uploadFile 未拿到 fileID');
  await app.database().collection(META_COLLECTION).doc(META_DOC).set({
    fetchedAt: nowIso(), updatedAt: nowIso(), ts: ts,
    fileID: up.fileID, hash: hash, bytes: buf.length, count: list.length
  });
  console.log('[云存储] 已发布 ' + list.length + ' 条 → ' + up.fileID + ' (hash ' + hash + ')');
  await notify('每日资讯抓取 ' + nowIso().slice(0, 16), '共 ' + list.length + ' 条；最新：' + list[0].title.slice(0, 60));
  console.log('[完成] 耗时 ' + ((Date.now() - started) / 1000).toFixed(1) + 's');
}

main().catch(function (e) { console.error('[FATAL]', e); process.exit(1); });
