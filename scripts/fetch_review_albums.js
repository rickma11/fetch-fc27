// fetch_review_albums.js —— 每日抓两个公众号合集首屏，按「新→旧、同名取最新」增量更新 Gitee 评测词典。
//
// 数据源（均按出现顺序＝新→旧）：
//   · album1 3721449259213029385（球员评测）→ Gitee miniapp-dictionaries.json#PLAYER_REVIEW（键＝数字 eaId）
//   · album2 4837538858516889606（进化推荐）→ Gitee miniapp-dictionaries.json#EVO_REVIEW（键＝进化 id / 英文名）
//
// 零 OCR 匹配链路（方案 A 第 1 步）：
//   标题中文名 → 云存储 player_zh_index（[中文全名, 别名|,分隔, 英文名]）
//              → 云库 players_fc27（commonName → eaId）唯一命中即写；多命中/未命中进候选清单。
//   进化中文名 → 云存储 dict_basic.evolutions.map（{英文:中文}）反查英文
//              → 云库 evolutions_fc27（name → id）唯一命中即写；重名/未命中进候选。
//   URL 统一 https 化完整 data-link（与 gen_dict_static.js#isMpWeixinUrl 同口径）。
//
// 写回策略（ponytail，最小完整）：
//   · 仅当 GITEE_TOKEN 存在且非 --dry 时写回 Gitee；写前把原文件备份到云存储 review_backup/。
//   · 只增/覆盖，绝不删旧键；写成功后可选 dispatch dict-static.yml 触发词典热更新（零发版）。
//   · PLAYER_REVIEW.shorten＝futbin id：只补空 shorten（按云库 eaId → futbin 搜索结果 players/p<eaId>.png 精确锚定），
//     已有 shorten 一律不查不覆盖；未唯一命中留空并记入 missing。
//   · 无论是否写回，均上传 review_candidates.json（含新增/覆盖明细与待确认候选）到云存储供验收。
//
// 用法：
//   node scripts/fetch_review_albums.js [--dry] [--no-write]
//   CI 注入：TCB_ENV_ID/TCB_SECRET_ID/TCB_SECRET_KEY（云库）、GITEE_TOKEN（可选）、GITHUB_TOKEN（可选）、SCT_SENDKEY（可选）
//   本机代理：FUTBIN_PROXY=http://127.0.0.1:7890（futbin 直连被拦时）；CI 不设则直连

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const cloudbase = require('@cloudbase/node-sdk');
const { resolve: resolveTcb } = require('./tcb_env');

const ROOT = path.resolve(__dirname, '..');
const VER = 27;
const DRY = process.argv.includes('--dry');
const NO_WRITE = process.argv.includes('--no-write');
const CDN_HOST = '636c-cloud1-d5gq6q3np8708aeef-1475854307.tcb.qcloud.la';
const CLOUD_DIR = 'fc' + VER + '/data/review_candidates/';
const BACKUP_DIR = 'fc' + VER + '/data/review_backup/';
const META_COLLECTION = 'meta_fc' + VER;
const META_DOC = 'review_candidates';
const GITEE_REPO = 'rickma11/OAO-evotrans';
const GITEE_FILE = 'miniapp-dictionaries.json';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

const ALBUMS = [
  { key: 'PLAYER_REVIEW', id: '3721449259213029385' },
  { key: 'EVO_REVIEW', id: '4837538858516889606' }
];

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

function initCloud() {
  const c = resolveTcb();
  if (c.missing.length) throw new Error(c.hint);
  return cloudbase.init({ env: c.ENV_ID, secretId: c.SECRET_ID, secretKey: c.SECRET_KEY, timeout: 180000 });
}

async function httpText(url, opts) {
  const r = await fetch(url, Object.assign({ headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(25000) }, opts || {}));
  if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + url.slice(0, 100));
  return r.text();
}

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

async function cdnJson(cloudPath) {
  let last;
  for (let i = 0; i < 3; i++) {
    try {
      const url = 'https://' + CDN_HOST + '/' + cloudPath + '?r=' + Date.now() + '-' + Math.floor(Math.random() * 1e6);
      return JSON.parse(await httpText(url));
    } catch (e) {
      last = e;
      if (i < 2) await sleep(600 * (i + 1));
    }
  }
  throw last;
}

// 元文档 fileID 是最新发布的真源；static_index CDN 有缓存滞后（可能指向已被清理的旧 hash）
function cloudPathOf(fileID) { return String(fileID || '').replace(/^cloud:\/\/[^/]+\//, ''); }
async function readMetaFile(app, docId) {
  const r = await app.database().collection(META_COLLECTION).where({ _id: docId }).limit(1).get();
  const meta = (r && r.data && r.data[0]) || null;
  return meta && meta.fileID ? cdnJson(cloudPathOf(meta.fileID)) : null;
}

// 按页面出现顺序（新→旧）解析首屏文章卡片
async function fetchAlbum(id) {
  const url = 'https://mp.weixin.qq.com/mp/appmsgalbum?__biz=MzA5MzE2NzgyMQ==&action=getalbum&album_id=' + id + '#wechat_redirect';
  const html = await httpText(url);
  const blocks = html.split(/<li[^>]*class="album__list-item/).slice(1);
  const out = [];
  blocks.forEach(function (b) {
    const link = mpUrl((/data-link="([^"]+)"/.exec(b) || [])[1]);
    const title = decodeEnt((/data-title="([^"]+)"/.exec(b) || [])[1]);
    const msgid = (/data-msgid="([^"]+)"/.exec(b) || [])[1] || '';
    if (link && title) out.push({ msgid: msgid, title: title, url: link });
  });
  if (!out.length) throw new Error('合集 ' + id + ' 未解析到文章（页面结构变化或风控）');
  console.log('[album ' + id + '] 首屏 ' + out.length + ' 篇；最新: ' + out[0].title.slice(0, 40));
  return out;
}

// 云存储 static_index 取最新哈希文件路径
async function loadStaticDocs() {
  const idx = await cdnJson('fc' + VER + '/data/static_index.json');
  return idx.docs || {};
}

async function loadZhIndex(app, docs) {
  const j = await readMetaFile(app, 'player_zh_index') ||
    (docs.player_zh_index && docs.player_zh_index.hash
      ? await cdnJson('fc' + VER + '/data/player_zh_index/player_zh_index.' + docs.player_zh_index.hash + '.json')
      : null);
  if (!j || !Array.isArray(j.n)) throw new Error('player_zh_index 读取失败');
  const map = new Map();
  const rows = [];
  function add(alias, en) {
    const k = String(alias || '').trim();
    if (!k || !en) return;
    if (!map.has(k)) map.set(k, new Set());
    map.get(k).add(String(en).trim());
  }
  (j.n || []).forEach(function (row) {
    const zh = row[0], en = row[2];
    rows.push({ zh: zh, aliases: String(row[1] || '').split('|'), en: String(en || '').trim() });
    add(zh, en);
    String(row[1] || '').split('|').forEach(function (a) { add(a, en); });
  });
  console.log('[zh_index] ' + rows.length + ' 条球员，别名索引 ' + map.size + ' 项');
  return { map: map, rows: rows };
}

function stripRoman(s) { return String(s || '').replace(/\s+[IVX]+$/i, '').trim(); }

async function loadEvoZhMap(app, docs) {
  const j = await readMetaFile(app, 'dict_basic') ||
    (docs.dict_basic && docs.dict_basic.hash
      ? await cdnJson('fc' + VER + '/data/dict_basic/dict_basic.' + docs.dict_basic.hash + '.json')
      : null);
  if (!j || !(j.evolutions && j.evolutions.map)) throw new Error('dict_basic 读取失败');
  const map = new Map();
  Object.entries((j.evolutions && j.evolutions.map) || {}).forEach(function (e) {
    const zh = String(e[1] || '').trim(), en = String(e[0] || '').trim();
    if (!zh || !en) return;
    if (!map.has(zh)) map.set(zh, new Set());
    map.get(zh).add(en);
  });
  console.log('[evo_zh] ' + map.size + ' 条中文进化名');
  return map;
}

async function loadGiteeDict() {
  const token = process.env.GITEE_TOKEN || '';
  const base = 'https://gitee.com/api/v5/repos/' + GITEE_REPO + '/contents/' + GITEE_FILE;
  if (token) {
    const j = JSON.parse(await httpText(base + '?ref=master&access_token=' + encodeURIComponent(token)));
    return { data: JSON.parse(Buffer.from(j.content, 'base64').toString('utf8')), sha: j.sha };
  }
  const raw = await httpText('https://gitee.com/' + GITEE_REPO + '/raw/master/' + GITEE_FILE + '?t=' + Date.now());
  return { data: JSON.parse(raw), sha: '' };
}

const ACT_PREFIX = /^(冬野|冬季|冬日|冬夜|通行证|璀璨明星|荣耀|年度蓝|欧洲杯|美洲杯)/;
function playerNameSegments(title) {
  const m = /^【FC27】(.+?)评测/.exec(title);
  if (!m) return [];
  return m[1].split(/[&、/＋+]/).map(function (s) { return s.trim(); }).filter(Boolean);
}
function zhToEnCandidates(zh, zhData) {
  const strip = zh.replace(ACT_PREFIX, '');
  let hits = zhData.map.get(zh) || zhData.map.get(strip);
  if (hits) return Array.from(hits);
  // 精确未命中时再走子串（仅唯一球员采纳，避免「昆达」这类多候选乱猜）
  const sub = [];
  zhData.rows.forEach(function (r) {
    if (r.zh === strip || r.aliases.indexOf(strip) >= 0) return;
    if (r.aliases.some(function (a) { return a && a.indexOf(strip) >= 0; })) sub.push(r.en);
  });
  const uniq = Array.from(new Set(sub));
  return uniq.length === 1 ? uniq : [];
}

async function resolveEaIds(enNames, app) {
  const uniq = Array.from(new Set(enNames));
  if (!uniq.length) return new Map();
  const _ = app.database().command;
  const r = await app.database().collection('players_fc' + VER)
    .where({ commonName: _.in(uniq) })
    .field({ commonName: true, eaId: true, overall: true, rarity: true })
    .limit(Math.min(200, uniq.length * 10))
    .get();
  const byName = new Map();
  ((r && r.data) || []).forEach(function (p) {
    const k = String(p.commonName || '').trim();
    if (!k || !p.eaId) return;
    if (!byName.has(k)) byName.set(k, []);
    byName.get(k).push({ eaId: String(p.eaId), overall: p.overall, rarity: (p.rarity && p.rarity.name) || '' });
  });
  return byName;
}

// 冬野 = Winter Wildcards 活动；从同 commonName 的多张卡中选唯一活动卡，避免错配基础卡/Hero 卡
function filterByCampaign(entries, title) {
  if (!/冬野/.test(title) || entries.length < 2) return entries;
  const win = entries.filter(function (e) { return /Winter Wildcards/i.test(e.rarity); });
  return win.length ? win : entries;
}

async function resolveEvoIds(enNames, app) {
  const uniq = Array.from(new Set(enNames));
  if (!uniq.length) return new Map();
  const _ = app.database().command;
  const r = await app.database().collection('evolutions_fc' + VER)
    .where({ name: _.in(uniq) })
    .field({ _id: true, id: true, name: true })
    .limit(Math.min(100, uniq.length * 5))
    .get();
  const byName = new Map();
  ((r && r.data) || []).forEach(function (p) {
    const k = String(p.name || '').trim();
    const id = String(p._id || p.id || '');
    if (!k || !id) return;
    if (!byName.has(k)) byName.set(k, []);
    if (!byName.get(k).includes(id)) byName.get(k).push(id);
  });
  return byName;
}

// futbin 通用搜索（curl 子进程走可选代理；node fetch 不读代理环境变量）
function proxyArgs() {
  const p = process.env.FUTBIN_PROXY || process.env.FUTGG_PROXY || process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '';
  return p ? ['-x', p] : [];
}
function curlText(url) {
  return new Promise(function (resolve, reject) {
    execFile('curl', ['-sL', '--compressed', '--max-time', '20', '-A', UA].concat(proxyArgs(), [url]),
      { maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' },
      function (err, stdout) { err ? reject(err) : resolve(stdout); });
  });
}

const FUTBIN_ITEM_RE = /<li class="universal-search-result"[^>]*data-universal-search-result-id="(\d+)"[^>]*data-universal-search-result-type="PLAYER"[^>]*>\s*<a href="([^"]+)">([\s\S]*?)<\/a>/g;
function parseFutbin(html) {
  const out = [];
  let m;
  while ((m = FUTBIN_ITEM_RE.exec(html))) {
    out.push({
      id: m[1],
      href: m[2],
      eaId: (/players\/p(\d+)\.png/.exec(m[3]) || [])[1] || '',
      ovr: (/rating-square[^>]*>\s*(\d+)\s*</.exec(m[3]) || [])[1] || '',
      sub: decodeEnt((/universal-search-result-subtitle[^>]*>([\s\S]*?)<span class="universal-search-result-position"/.exec(m[3]) || [])[1] || '')
        .replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
    });
  }
  return out;
}

// 只补空 shorten：按 eaId 精确锚定（futbin 同一球员只有一个详情页 id，比名字/稀有度更可靠）
async function fillEmptyShorten(app, pr, apply) {
  const empty = Object.keys(pr).filter(function (k) {
    const v = pr[k];
    return /^\d+$/.test(k) && !(v && typeof v === 'object' && String(v.shorten || '').trim());
  });
  if (!empty.length) return { filled: [], missing: [] };
  const _ = app.database().command;
  const r = await app.database().collection('players_fc' + VER)
    .where({ eaId: _.in(empty.map(Number).filter(function (n) { return !isNaN(n); })) })
    .field({ eaId: true, commonName: true })
    .limit(Math.min(200, empty.length * 5))
    .get();
  const enByEa = new Map();
  ((r && r.data) || []).forEach(function (p) {
    if (p.commonName && p.eaId) enByEa.set(String(p.eaId), String(p.commonName).trim());
  });
  const filled = [], missing = [];
  for (const eaId of empty) {
    const en = enByEa.get(eaId);
    if (!en) { missing.push({ eaId: eaId, reason: '云库 players_fc27 无 commonName' }); continue; }
    try {
      const html = await curlText('https://www.futbin.com/search/universal?query=' + encodeURIComponent(en) + '&year=' + VER);
      const hits = parseFutbin(html).filter(function (x) { return x.eaId === eaId; });
      if (hits.length !== 1) {
        missing.push({ eaId: eaId, en: en, reason: 'futbin 未按 eaId 唯一命中', got: hits.length });
        continue;
      }
      if (apply) pr[eaId].shorten = hits[0].id;
      filled.push({ eaId: eaId, en: en, shorten: hits[0].id, ovr: hits[0].ovr, sub: hits[0].sub });
    } catch (e) {
      missing.push({ eaId: eaId, en: en, reason: 'futbin 请求失败: ' + e.message });
    }
    await sleep(300);
  }
  return { filled: filled, missing: missing };
}

async function uploadJson(app, cloudPath, obj) {
  const buf = Buffer.from(JSON.stringify(obj, null, 1), 'utf8');
  const up = await app.uploadFile({ cloudPath: cloudPath, fileContent: buf });
  if (!up || !up.fileID) throw new Error('uploadFile 未拿到 fileID: ' + cloudPath);
  return { fileID: up.fileID, hash: hash8(buf), bytes: buf.length };
}

async function notify(title, desp) {
  const key = process.env.SCT_SENDKEY;
  if (!key) return;
  try {
    const body = new URLSearchParams({ title: title, desp: desp });
    await fetch('https://sctapi.ftqq.com/' + key + '.send', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(), signal: AbortSignal.timeout(10000)
    });
  } catch (e) { console.warn('[notify] 推送失败: ' + e.message); }
}

async function writeGitee(data, sha, additions, backupFileID) {
  const token = process.env.GITEE_TOKEN;
  if (!token) { console.log('[Gitee] 未配置 GITEE_TOKEN → 跳过写回，仅产出候选清单'); return false; }
  if (NO_WRITE || DRY) { console.log('[Gitee] --dry/--no-write → 跳过写回'); return false; }
  const body = {
    access_token: token,
    branch: 'master',
    sha: sha,
    content: Buffer.from(JSON.stringify(data, null, 2), 'utf8').toString('base64'),
    message: 'chore(review): auto-sync PLAYER_REVIEW/EVO_REVIEW from WeChat albums (' + nowIso().slice(0, 10) + ')'
  };
  const r = await fetch('https://gitee.com/api/v5/repos/' + GITEE_REPO + '/contents/' + GITEE_FILE, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(30000)
  });
  const j = await r.json().catch(function () { return {}; });
  if (!r.ok) throw new Error('Gitee PUT 失败 HTTP ' + r.status + ' ' + JSON.stringify(j).slice(0, 300));
  console.log('[Gitee] ✅ 写回成功（备份 ' + backupFileID + '），新增/覆盖 ' + additions + ' 条，commit sha=' + (j.commit && j.commit.sha));
  return true;
}

async function triggerDictStatic() {
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (!token) { console.log('[dispatch] 缺 GITHUB_TOKEN，跳过 dict-static 触发'); return; }
  const r = await fetch('https://api.github.com/repos/rickma11/fetch-fc27/actions/workflows/dict-static.yml/dispatches', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ ref: 'main', inputs: { fc_ver: '27' } }),
    signal: AbortSignal.timeout(20000)
  });
  console.log('[dispatch] dict-static.yml → HTTP ' + r.status + (r.ok ? ' ✅' : ' ❌ ' + (await r.text()).slice(0, 200)));
}

async function main() {
  const started = Date.now();
  const app = initCloud();
  const docs = await loadStaticDocs();
  const [zhData, evoZhMap, gitee, albumPlayer, albumEvo] = await Promise.all([
    loadZhIndex(app, docs), loadEvoZhMap(app, docs), loadGiteeDict(), fetchAlbum(ALBUMS[0].id), fetchAlbum(ALBUMS[1].id)
  ]);
  const data = gitee.data;
  const pr = data.PLAYER_REVIEW || (data.PLAYER_REVIEW = {});
  const er = data.EVO_REVIEW || (data.EVO_REVIEW = {});

  // 现有 EVO_REVIEW 英文名键 → 数字 id，便于沿用已有键名避免重复
  const erIdToKey = {};
  Object.keys(er).forEach(function (k) { if (/^\d+$/.test(k)) erIdToKey[k] = k; });
  const evoNameMap = await resolveEvoIds(Object.keys(er).filter(function (k) { return !/^\d+$/.test(k); }), app);
  evoNameMap.forEach(function (ids, en) {
    ids.forEach(function (id) { if (!erIdToKey[id]) erIdToKey[id] = en; });
  });

  // 按新→旧顺序，取每个 key 首次出现（＝最新）；同名覆盖旧链接
  const seenPr = new Set(), seenEr = new Set();
  const updates = [], candidates = [];

  for (const art of albumPlayer) {
    const segs = playerNameSegments(art.title);
    if (!segs.length) continue;
    const enBySeg = segs.map(function (s) { return { seg: s, ens: zhToEnCandidates(s, zhData) }; });
    const allEn = enBySeg.reduce(function (a, x) { return a.concat(x.ens); }, []);
    const byName = await resolveEaIds(allEn, app);
    for (const item of enBySeg) {
      if (!item.ens.length) {
        candidates.push({ type: 'PLAYER_REVIEW', zh: item.seg, reason: '中文名未命中 player_zh_index', title: art.title, url: art.url });
        continue;
      }
      const eids = [];
      item.ens.forEach(function (en) {
        (byName.get(en) || []).forEach(function (p) { eids.push({ en: en, eaId: p.eaId, rarity: p.rarity, overall: p.overall }); });
      });
      if (!eids.length) {
        candidates.push({ type: 'PLAYER_REVIEW', zh: item.seg, en: item.ens, reason: '云库 players_fc27 未找到 eaId', title: art.title, url: art.url });
        continue;
      }
      const picked = filterByCampaign(eids, art.title);
      // 同英文名多 eaId 或中文名多译名 ⇒ 不猜，进候选
      if (picked.length > 1) {
        candidates.push({ type: 'PLAYER_REVIEW', zh: item.seg, matches: picked, reason: '多候选需消歧', title: art.title, url: art.url });
        continue;
      }
      const eaId = picked[0].eaId;
      if (seenPr.has(eaId)) continue;
      seenPr.add(eaId);
      const old = pr[eaId] && (typeof pr[eaId] === 'string' ? pr[eaId] : pr[eaId].webpagedata);
      if (old === art.url) continue;
      const val = { webpagedata: art.url, shorten: '', timestamp: Date.now() };
      if (!DRY && !NO_WRITE) pr[eaId] = val;
      updates.push({ type: 'PLAYER_REVIEW', key: eaId, en: picked[0].en, rarity: picked[0].rarity, overall: picked[0].overall, zh: item.seg, old: old || '', url: art.url });
    }
  }

  for (const art of albumEvo) {
    const m = /^【FC27】(.+?)进化推荐/.exec(art.title);
    if (!m) continue;
    const zh = m[1].trim();
    let ens = evoZhMap.get(zh) || evoZhMap.get(stripRoman(zh));
    if (!ens) {
      const bare = stripRoman(zh.replace(ACT_PREFIX, ''));
      ens = evoZhMap.get(bare);
    }
    const enList = ens ? Array.from(ens) : [];
    if (!enList.length) {
      candidates.push({ type: 'EVO_REVIEW', zh: zh, reason: '中文进化名未命中 dict_basic.evolutions.map', title: art.title, url: art.url });
      continue;
    }
    const byName = await resolveEvoIds(enList, app);
    const ids = [];
    enList.forEach(function (en) { (byName.get(en) || []).forEach(function (id) { ids.push({ en: en, id: id }); }); });
    if (ids.length !== 1) {
      candidates.push({ type: 'EVO_REVIEW', zh: zh, matches: ids, reason: ids.length ? '多候选需消歧' : '云库 evolutions_fc27 未找到 id', title: art.title, url: art.url });
      continue;
    }
    const id = ids[0].id;
    if (seenEr.has(id)) continue;
    seenEr.add(id);
    const key = erIdToKey[id] || ids[0].en;
    const old = er[key] && (typeof er[key] === 'string' ? er[key] : er[key].webpagedata);
    if (old === art.url) continue;
    if (!DRY && !NO_WRITE) er[key] = art.url;
    updates.push({ type: 'EVO_REVIEW', key: key, id: id, en: ids[0].en, zh: zh, old: old || '', url: art.url });
  }

  const short = await fillEmptyShorten(app, pr, !DRY && !NO_WRITE);
  const ts = Date.now();
  const payload = {
    generatedAt: nowIso(), dry: DRY, wroteGitee: false,
    summary: { playerUpdates: updates.filter(function (u) { return u.type === 'PLAYER_REVIEW'; }).length,
      evoUpdates: updates.filter(function (u) { return u.type === 'EVO_REVIEW'; }).length,
      shortenFilled: short.filled.length, shortenMissing: short.missing.length,
      candidates: candidates.length, playerCount: Object.keys(pr).length, evoCount: Object.keys(er).length },
    updates: updates, candidates: candidates, shorten: short
  };
  console.log('[汇总] ' + JSON.stringify(payload.summary));
  updates.forEach(function (u) { console.log('  + ' + u.type + ' ' + u.key + ' (' + (u.zh || u.en) + ') ' + (u.old ? '覆盖旧链接' : '新增')); });
  short.filled.forEach(function (s) { console.log('  # shorten ' + s.eaId + ' → ' + s.shorten + ' (' + s.en + ', OVR ' + s.ovr + ', ' + s.sub + ')'); });
  short.missing.forEach(function (s) { console.log('  ! shorten 未补 ' + s.eaId + ' (' + (s.en || '') + ') → ' + s.reason); });
  candidates.forEach(function (c) { console.log('  ? ' + c.type + ' ' + (c.zh || '') + ' → ' + c.reason + ' | ' + c.title.slice(0, 40)); });

  let backupFileID = '';
  if (!DRY && !NO_WRITE && process.env.GITEE_TOKEN) {
    // 写前备份 Gitee 原文件到云存储（可一键还原）
    const bk = await uploadJson(app, BACKUP_DIR + 'miniapp-dictionaries.' + ts + '.json', gitee.data);
    backupFileID = bk.fileID;
    payload.backupFileID = backupFileID;
    await writeGitee(data, gitee.sha, updates.length, backupFileID);
    payload.wroteGitee = true;
    await triggerDictStatic();
  }

  if (!DRY) {
    const cloudPath = CLOUD_DIR + 'review_candidates.' + ts + '.json';
    const up = await uploadJson(app, cloudPath, payload);
    await app.database().collection(META_COLLECTION).doc(META_DOC).set({
      fetchedAt: nowIso(), updatedAt: nowIso(), ts: ts,
      fileID: up.fileID, hash: up.hash, bytes: up.bytes,
      summary: payload.summary, backupFileID: backupFileID, wroteGitee: payload.wroteGitee,
      publicUrl: 'https://' + CDN_HOST + '/' + cloudPath
    });
    console.log('[云存储] 候选清单已发布: ' + (payload.summary.playerUpdates + payload.summary.evoUpdates) + ' 更新 / ' + candidates.length + ' 待确认 → ' + up.fileID);
  }
  await notify('评测词典抓取 ' + nowIso().slice(0, 16),
    '新增/覆盖 PLAYER ' + payload.summary.playerUpdates + ' / EVO ' + payload.summary.evoUpdates +
    '；shorten补齐 ' + payload.summary.shortenFilled + '/' + (payload.summary.shortenFilled + payload.summary.shortenMissing) +
    '；待确认 ' + candidates.length + '；写回Gitee=' + payload.wroteGitee + '；耗时 ' + ((Date.now() - started) / 1000).toFixed(1) + 's');
  console.log('[完成] 耗时 ' + ((Date.now() - started) / 1000).toFixed(1) + 's');
}

main().catch(function (e) { console.error('[FATAL]', e); process.exit(1); });
