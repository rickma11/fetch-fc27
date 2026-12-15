// FC27 赛事倒计时（fut.gg live-events）→ 上云 fc27/data/live_events.json
//
// 数据源（两份，同源）：
//   https://www.fut.gg/api/fut/live-events/27/                 → data[]（32 条，34 字段，只有英文）
//   https://www.fut.gg/api/localization/27/labels/zh-cn/       → labels{}（约 6472 条中文标签）
//     中文名 = labels['liveEvent.' + eaId] = [英文, 中文]
//     页签名 = labels['liveEventTab.' + tabEaId] = [英文, 中文]
//     描述   = labels['liveEventDescription.' + eaId] = [英文, 中文]
//   直连可能被 Cloudflare 拦（403 Just a moment），失败走 Playwright 过 CF 后同源 fetch；
//   本机可用 FUTGG_PROXY=http://127.0.0.1:7890 让浏览器走代理。
//
// ⚠️ 数据源实测坑（2026-12-14）：
//   1) 有 6 条 endTime 含 48 日脏值（形如 YYYY-MM-48T06:30:00Z）⇒ Date.parse = NaN，必须过滤；
//   2) attemptRefreshTime 可能为 null（如 eaId=476 英超，结束在 2027-01-14）⇒ 保留 null，端上回落 endTime；
//   3) fut.gg 日切 = UTC 18:00（北京时间 02:00）：所有活动 startTime 都是 18:00Z、endTime 17:30Z。
//
// 产出只存展示字段，不传图片（详情页按用户定稿走纯色顶栏）：
//   云存储 fc{ver}/data/live_events/<hash12>.json + fc{ver}/data/live_events.json（固定路径镜像）
//   元文档 meta_fc{ver}/live_events（hash 幂等：内容未变跳过发布）
//   本地 cloud-data/fc{ver}/live_events.json
//
// 固定周程 7 条里只保留 4 条「游戏模式」（冠决赛开始+结束/Rivals/Squad Battles），
// 丢弃 Rush 刷新（重置）、本周最佳阵容（内容更新）、代币商店重置（重置）、新活动（内容更新）。
// 端上按 UTC 锚点循环展开，所以这里只下发规则、不下发实例。
//
// 用法：
//   node scripts/gen_live_events.js --ver 27                       实时抓取 + 上云
//   node scripts/gen_live_events.js --ver 27 --no-upload            实时抓取，仅本地产物
//   node scripts/gen_live_events.js --from-file <events.json> --labels-file <labels.json> --now <ISO> --no-upload
//       测试模式（source=snapshot）禁止上云。
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const UA = process.env.CF_UA || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36';
const META_NAME = 'live_events';
const PAGE_URL = 'https://www.fut.gg/zh-cn/live-events/';
const MIN_EVENTS = 2;   // 过滤后低于此值视为数据源失效
const MAX_EVENTS = 80;  // 高于此值视为接口改版
const MIN_LABELS = 1000;
const SLEEP = ms => new Promise(r => setTimeout(r, ms));

// 固定周程：只留 4 条「游戏模式」（用户 2026-12-15 补入「冠军决赛开始」）。
//   · 冠军决赛开始 = UTC 周五 19:00（北京周六 03:00），fut.gg 首页 This week 标 GAME MODE；
//   · 冠军决赛结束 = UTC 周二 08:00（北京周三 16:00）。两者是不同时刻，不能互相替代。
// utcDow 以 JS 为准（0=周日）。
const FIXED = [
  { key: 'champFinal', name: '冠军决赛结束', utcDow: 2, utcHour: 8, utcMinute: 0 },
  { key: 'champFinalStart', name: '冠军决赛开始', utcDow: 5, utcHour: 19, utcMinute: 0 },
  { key: 'rivalsReward', name: 'Rivals 奖励', utcDow: 4, utcHour: 8, utcMinute: 0 },
  { key: 'squadBattlesReward', name: 'Squad Battles 奖励', utcDow: 0, utcHour: 8, utcMinute: 0 }
];

// 活动口径（用户 2026-12-14 定稿）：全端统一「活动」，不用「赛事」。
//   tab 固定 = 实时活动（不再用 fut.gg 的 liveEventTab 值）：
//     · eaId=476 官方 liveEventTab.21 与活动名同为「英超 Barclaysmen」⇒ 标签/名字必须分开；
//     · eaId=485 官方 liveEventTab.13 =「FC Pro」⇒ 该值改作 shortName（列表短名），标签仍为实时活动。
const TAB_LIVE = '实时活动';
const GENERIC_TAB = /^(live events|real-time events|实时赛事|实时活动)$/i;

// fut.gg 官方 labels 字典没有 tag 的中文条目，这里按页面展示口径手写映射；未命中保留英文。
const TAG_ZH = {
  '3 Rounds': '3 轮', '4 Rounds': '4 轮', '5 Rounds': '5 轮',
  '9 Half Length': '9 分钟半场', 'Half Length': '半场时长',
  'Precision Shooting': '精准射门', 'Solo': '单人', 'Online': '在线',
  'Classic Match': '经典比赛', 'Tournament': '锦标赛', 'Gauntlet': '闯关',
  'Competitive': '竞技', 'Seasonal': '赛季限定', 'Unranked': '非排位',
  'ELO': 'ELO 排名', 'Matchmaking': '匹配赛'
};
function tagZh(t) { return TAG_ZH[t] || String(t); }

function parseArgs(argv) {
  const o = { ver: Number(process.env.FC_VER || 27), noUpload: false, fromFile: '', labelsFile: '', now: '' };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--ver') o.ver = Number(argv[++i]) || 27;
    else if (a === '--no-upload') o.noUpload = true;
    else if (a === '--from-file') o.fromFile = argv[++i];
    else if (a === '--labels-file') o.labelsFile = argv[++i];
    else if (a === '--now') o.now = argv[++i];
  }
  return o;
}

function apiUrl(ver) {
  return 'https://www.fut.gg/api/fut/live-events/' + ver + '/';
}
function labelsUrl(ver) {
  return 'https://www.fut.gg/api/localization/' + ver + '/labels/zh-cn/';
}

// 直连试一次（CI 出口通常可通，本机 CF 拦则走浏览器）。
async function fetchDirect(url) {
  const r = await fetch(url, {
    headers: { 'User-Agent': UA, 'Referer': 'https://www.fut.gg/', 'Accept': 'application/json' },
    signal: AbortSignal.timeout(25000)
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
    if (proxy) opts.proxy = { server: proxy };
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
        console.log('[liveevents] goto HTTP ' + ((resp && resp.status()) || 0));
        for (let t = 0; t < 20; t++) {
          lastTitle = await page.title();
          if (!/just a moment|attention required|checking|access denied|403/i.test(lastTitle)) { opened = true; break; }
          await SLEEP(3000);
        }
        if (!opened) throw new Error('CF 未过: ' + lastTitle);
      } catch (e) {
        console.warn('[liveevents] 页面尝试 ' + a + ' 失败: ' + e.message);
        await SLEEP(10000);
      }
    }
    if (!opened) throw new Error('无法打开 live-events 页（title=' + lastTitle + '）');
    return await page.evaluate(async function (u) {
      const r = await fetch(u, { credentials: 'same-origin', headers: { 'Accept': 'application/json' } });
      if (!r.ok) throw new Error('API HTTP ' + r.status);
      return await r.json();
    }, url);
  } finally {
    if (browser) { try { await browser.close(); } catch (e) {} }
  }
}

async function fetchJson(url, proxy, tag) {
  try {
    const j = await fetchDirect(url);
    console.log('[liveevents] ' + tag + ' 直连取数成功');
    return j;
  } catch (e) {
    console.warn('[liveevents] ' + tag + ' 直连失败（' + e.message + '），改走 Playwright 过 CF');
    return fetchViaBrowser(url, proxy);
  }
}

// 严格日期校验（双保险）：真实脏数据来自 API 运行时 JSON，Date.parse('...-48...')
// 返回 NaN；个别引擎会溢出成合法时间戳，所以再对最终 ISO 查一次该月天数。
function validTime(v) {
  if (!v || typeof v !== 'string') return '';
  const t = Date.parse(v);
  if (!Number.isFinite(t)) return '';
  const iso = new Date(t).toISOString();
  const y = +iso.slice(0, 4), mo = +iso.slice(5, 7), da = +iso.slice(8, 10);
  const dim = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  if (mo < 1 || mo > 12 || da < 1 || da > dim) return '';
  return iso;
}

function zhFrom(pair, fallback) {
  if (Array.isArray(pair)) {
    const zh = String(pair[1] || '').trim();
    if (zh) return zh;
    const en = String(pair[0] || '').trim();
    if (en) return en;
  }
  return fallback || '';
}

// 详情页枚举的中文化（labels 字典没有这几个 key，与 fut.gg 页面展示口径一致）。
const MODE_ZH = { ONLINE: '在线', OFFLINE: '离线', COMBINED: '组合' };
const GROUP_ZH = { SOLO_ONLY: '单人', SOLO: '单人', ONLINE: '在线' };
function gameLengthZh(n) {
  const v = Number(n);
  return Number.isFinite(v) && v > 0 ? (v + ' 分钟') : '';
}

function guardCount(n, lo, hi, tag) {
  if (!Number.isFinite(n)) throw new Error(tag + ' 不是数字');
  if (n < lo) throw new Error(tag + ' ' + n + ' < ' + lo + '，疑似数据源失效，拒绝发布');
  if (n > hi) throw new Error(tag + ' ' + n + ' > ' + hi + '，疑似接口改版，拒绝发布');
}

// 把接口原始 data[] + labels{} 规整为端上可直接消费的精简结构。
function normalizeEvents(raw, labels, ver, nowMs, source) {
  const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.data) ? raw.data : null);
  if (!list) throw new Error('API 响应缺 data 数组');
  guardCount(list.length, 5, 120, '接口条数');
  const L = (labels && labels.labels) || {};
  guardCount(Object.keys(L).length, MIN_LABELS, 50000, 'labels 条数');

  const now = Number(nowMs) || Date.now();
  const seen = new Set();
  const dropped = { badDate: 0, expired: 0, dup: 0 };
  const events = [];

  for (const e of list) {
    const eaId = Number(e && e.eaId);
    if (!Number.isFinite(eaId) || eaId <= 0 || seen.has(eaId)) { dropped.dup++; continue; }

    const startTime = validTime(e.startTime);
    const endTime = validTime(e.endTime);
    if (!startTime || !endTime) { dropped.badDate++; continue; }   // 2026-10-22 这类脏日期
    if (Date.parse(endTime) <= now) { dropped.expired++; continue; } // 已全部结束

    seen.add(eaId);
    const nameEn = String(e.name || '');
    const nameZh = zhFrom(L['liveEvent.' + eaId], nameEn);
    const tabEaId = Number(e.tabEaId) || 0;
    const tabRaw = zhFrom(L['liveEventTab.' + tabEaId], String(e.tabName || ''));
    // 短名规则：页签名是「FC Pro」这类专属名（非通用「实时赛事」且≠活动名）时用页签名，
    // 否则用活动名。这样列表显示「FC Pro 开始」，详情页仍是完整名「FC Pro Open Cup 2」。
    const shortName = (tabRaw && !GENERIC_TAB.test(tabRaw) && tabRaw !== nameZh) ? tabRaw : nameZh;
    const rawTags = Array.isArray(e.tags) ? e.tags.map(function (t) { return String(t); }) : [];
    events.push({
      eaId: eaId,
      slug: String(e.slug || ''),
      name: nameZh,
      shortName: shortName,
      nameEn: nameEn,
      desc: zhFrom(L['liveEventDescription.' + eaId], String(e.description || '')),
      tab: TAB_LIVE,                      // 标签恒为「实时活动」，与活动名分离（476 修复）
      kind: 'live',
      startTime: startTime,
      endTime: endTime,
      // null 必须原样保留：端上不能把 null 误判成「已刷新」。
      refreshTime: validTime(e.attemptRefreshTime) || null,
      preVisibilityTime: validTime(e.preVisibilityTime) || '',
      postVisibilityTime: validTime(e.postVisibilityTime) || '',
      rounds: Number(e.rounds) || 0,
      attempts: Number(e.attempts) || 0,
      gameLength: Number(e.gameLength) || 0,
      gameLengthText: gameLengthZh(e.gameLength),
      matchMode: String(e.matchMode || ''),
      matchModeText: MODE_ZH[e.matchMode] || String(e.matchMode || ''),
      playerGroup: String(e.playerGroup || ''),
      playerGroupText: GROUP_ZH[e.playerGroup] || String(e.playerGroup || ''),
      competitionType: String(e.competitionType || ''),
      tags: rawTags,
      tagsZh: rawTags.map(tagZh),
      tagText: rawTags.map(tagZh).join('、')
    });
  }

  events.sort(function (a, b) { return a.startTime.localeCompare(b.startTime) || a.eaId - b.eaId; });
  guardCount(events.length, MIN_EVENTS, MAX_EVENTS, '有效赛事条数');
  console.log('[liveevents] 有效赛事 ' + events.length + ' 条（脏日期 ' + dropped.badDate + ' / 已结束 ' + dropped.expired + ' / 重复 ' + dropped.dup + '）');

  return {
    ver: ver,
    source: source || 'fut.gg-live',
    fetchedAt: new Date(now).toISOString(),
    dayResetUtc: '18:00',      // 北京 02:00；端上展示「重置时间」锚点用
    count: events.length,
    events: events,
    fixed: FIXED.map(function (f) { return Object.assign({}, f); })
  };
}

// 内容 hash：忽略 fetchedAt/source（抓取时间不该触发发布）。
function contentHash(obj) {
  const stable = { ver: obj && obj.ver, events: obj && obj.events, fixed: obj && obj.fixed };
  return crypto.createHash('md5').update(JSON.stringify(stable)).digest('hex');
}

// 首页两卡取值规则（端上同款，导出供测试锁定口径）：
//   即将上线 = 未来事件里 startTime 最小的 1 个；即将结束 = 进行中事件里 endTime 最小的 1 个。
// 端上按本地 now 每分钟重算，归零后自然滚动到下一个，不需重新请求。
function pickHomeCards(events, nowMs) {
  const now = Number(nowMs) || Date.now();
  const list = Array.isArray(events) ? events : [];
  let start = null, end = null;
  for (const e of list) {
    const s = Date.parse(e.startTime), t = Date.parse(e.endTime);
    if (!Number.isFinite(s) || !Number.isFinite(t)) continue;
    if (s > now && (!start || s < Date.parse(start.startTime))) start = e;
    if (s <= now && t > now && (!end || t < Date.parse(end.endTime))) end = e;
  }
  return { nextStart: start, nextEnd: end };
}

// 固定周程按 UTC 锚点展开到 [now, now + hours]（端上同款，7×24h 滚动窗口）。
function expandFixed(fixed, nowMs, hours) {
  const now = Number(nowMs) || Date.now();
  const until = now + (Number(hours) || 168) * 3600000;
  const out = [];
  for (const f of (Array.isArray(fixed) ? fixed : [])) {
    const day = Number(f.utcDow), hh = Number(f.utcHour), mm = Number(f.utcMinute) || 0;
    if (!Number.isInteger(day) || day < 0 || day > 6 || !Number.isFinite(hh)) continue;
    const anchor = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate(), hh, mm, 0);
    for (let d = -1; d <= 8; d++) {
      const t = anchor + d * 86400000;
      if (new Date(t).getUTCDay() !== day) continue;
      if (t >= now && t <= until) {
        out.push({ key: f.key, name: f.name, kind: 'fixed', time: new Date(t).toISOString() });
      }
    }
  }
  out.sort(function (a, b) { return a.time.localeCompare(b.time); });
  return out;
}

function initCloud() {
  const envId = process.env.TCB_ENV_ID || '';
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
    console.log('[liveevents] 内容未变化（hash=' + hash.slice(0, 8) + '）⇒ 跳过发布（幂等）');
    return;
  }
  const hashPath = 'fc' + ver + '/data/live_events/' + hash.slice(0, 12) + '.json';
  const cloudPath = 'fc' + ver + '/data/live_events.json';
  const buf = Buffer.from(JSON.stringify(out), 'utf8');
  const up = await uploadWithRetry(app, hashPath, buf);
  const rb = JSON.parse(up.rbBuf.toString('utf8'));
  if (rb.ver !== out.ver || rb.count !== out.count || !Array.isArray(rb.events)) throw new Error('回读内容不符');
  console.log('[liveevents] 已上云:', hashPath, '(' + buf.length + 'B)');

  try {
    await uploadWithRetry(app, cloudPath, buf);
    console.log('[liveevents] 已镜像到固定路径:', cloudPath);
  } catch (e) {
    console.warn('[liveevents] ⚠️ 固定路径镜像失败: ' + e.message);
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
  console.log('[liveevents] 已写元文档 meta_fc' + ver + '/' + META_NAME + ' hash=' + hash.slice(0, 8));
}

async function main() {
  const ARGS = parseArgs(process.argv);
  const OUT = path.join(ROOT, 'cloud-data', 'fc' + ARGS.ver, 'live_events.json');
  const proxy = process.env.FUTGG_PROXY || '';
  let raw, labels, source;
  if (ARGS.fromFile) {
    source = 'snapshot';
    raw = JSON.parse(fs.readFileSync(ARGS.fromFile, 'utf8'));
    if (!ARGS.labelsFile) throw new Error('snapshot 模式必须同时给 --labels-file');
    labels = JSON.parse(fs.readFileSync(ARGS.labelsFile, 'utf8'));
    console.log('[liveevents] 测试模式（snapshot）: ' + ARGS.fromFile + ' + ' + ARGS.labelsFile);
  } else {
    source = 'fut.gg-live';
    raw = await fetchJson(apiUrl(ARGS.ver), proxy, 'events');
    labels = await fetchJson(labelsUrl(ARGS.ver), proxy, 'labels');
  }
  const out = normalizeEvents(raw, labels, ARGS.ver, ARGS.now ? (Date.parse(ARGS.now) || Date.now()) : Date.now(), source);
  const cards = pickHomeCards(out.events, Date.parse(out.fetchedAt));
  console.log('[liveevents] 即将上线=' + (cards.nextStart ? cards.nextStart.name + ' ' + cards.nextStart.startTime : '无')
    + ' | 即将结束=' + (cards.nextEnd ? cards.nextEnd.name + ' ' + cards.nextEnd.endTime : '无'));
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log('[liveevents] 本地产物:', OUT, '(' + fs.statSync(OUT).size + ' bytes)');
  if (ARGS.noUpload || source === 'snapshot') { console.log('[liveevents] 跳过上云'); return; }
  await publish(initCloud(), out, ARGS.ver);
}

module.exports = {
  FIXED: FIXED,
  parseArgs: parseArgs,
  apiUrl: apiUrl,
  labelsUrl: labelsUrl,
  validTime: validTime,
  normalizeEvents: normalizeEvents,
  contentHash: contentHash,
  pickHomeCards: pickHomeCards,
  expandFixed: expandFixed,
  publish: publish
};

if (require.main === module) {
  main().then(function () {
    // @cloudbase/node-sdk 连接池不释放 ⇒ 先 flush 再显式退出（卡池/代币商城同款）。
    Promise.all([
      new Promise(function (r) { process.stdout.write('', r); }),
      new Promise(function (r) { process.stderr.write('', r); })
    ]).then(function () { process.exit(0); });
  }).catch(function (e) {
    console.error('[liveevents] FATAL:', e.stack || e.message);
    process.exit(1);
  });
}
