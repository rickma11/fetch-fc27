// FC27 代币商城（Token Store）数据抓取 + 精简 → 上云 fc27/data/token_store.json
//
// 数据源（均与 season-pass 管线完全独立）：
//   ① 商品/代币元数据：fut.gg 前端实际使用的 CDN JSON（S3 直连可过，CI 无需代理）
//        https://s3.eu-west-2.amazonaws.com/game-assets.fut.gg/27/cdn-data/token-store.json
//        https://s3.eu-west-2.amazonaws.com/game-assets.fut.gg/27/cdn-data/event-tokens.json
//      失败回落 R2 manifest 版本化文件： https://r2.fut.gg/27/manifest.json
//   ② 中文：/api/localization/{ver}/labels/zh-cn/（732KB，CI 直连被 CF 拦）
//      用 Playwright 过 CF 后同源 fetch；失败只回落英文，不阻塞数据产出。
//
// 本地产物 cloud-data/fc{ver}/token_store_ui.json（⚠️ 避开 sync_token_store.js 的 token_store.json）；
// 云上产物 fc{ver}/data/token_store.json（与旧管线不冲突，旧管线只回写云库字段、不传云存储）。
// 产出保留四类：player / evo(pack→evolution) / pack / cosmetic(外观)；过期项丢弃。
//   已取消 placeholder 关键字过滤（fut.gg 把 `FC27 - Placeholder1` 当外观商品展示）。
// 图片零新增上传：球员卡复用 fc27/images/<playerEaId>_card.webp（CI 本就双传兜底名）；
//   进化/球员包复用通行证通用素材 fc27/images/sp/evo.webp / pack.webp；
//   外观统一用 fc27/images/ts/cosmetic.webp（唯一新增图，见 scripts/upload_token_store_icons.js）。
//
// 用法：
//   node scripts/gen_token_store.js --ver 27                 实时抓取 + 上云
//   node scripts/gen_token_store.js --ver 27 --no-upload     实时抓取，仅本地产物不写云
//   node scripts/gen_token_store.js --from-file <token-store.json> --event-file <event-tokens.json>
//        --labels-file <labels.json> [--evo-map-file <map.json>] [--now <ISO>] --no-upload
//       测试模式（source=snapshot）禁止上云。
//
// 上云同 season-pass：内容 hash 未变则幂等跳过；hash 命名新文件 + 固定路径镜像 + meta 印记。
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const UA = process.env.CF_UA || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36';
const TOKEN_PAGE = 'https://www.fut.gg/zh-cn/token-store/';
const META_NAME = 'token_store';
const SLEEP = ms => new Promise(r => setTimeout(r, ms));

// EA FC 全站统一的「每周重置」时刻：每周四 07:00 UTC（= 北京时间周四 15:00）。
// 依据：fut.gg 三个代币商店的「每周重置倒计时」永远是同一个值（2026-12-12 19:59 实测三家均
//   「4 天 19 小时」⇒ 反推重置点恰为 2026-12-17T07:00:00Z，当天是周四）。
// 若 EA 调整时刻，只改这里重跑数据层即可，端上无需发版（端上只按 refreshPeriodDays 递推）。
const WEEKLY_RESET = { utcDay: 4, utcHour: 7 };

// 最近一次「已发生」的每周重置时刻（毫秒时间戳）。now 早于本周锚点时回退 7 天。
function resetAnchorOf(nowMs) {
  const t = typeof nowMs === 'number' ? nowMs : Date.now();
  const d = new Date(t);
  const back = (d.getUTCDay() - WEEKLY_RESET.utcDay + 7) % 7;
  let c = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), WEEKLY_RESET.utcHour, 0, 0) - back * 86400000;
  if (c > t) c -= 7 * 86400000;
  return c;
}

function parseArgs(argv) {
  const o = {
    ver: Number(process.env.FC_VER || 27),
    noUpload: false,
    fromFile: '',
    eventFile: '',
    labelsFile: '',
    evoMapFile: '',
    now: ''
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--ver') o.ver = Number(argv[++i]) || 27;
    else if (a === '--no-upload') o.noUpload = true;
    else if (a === '--from-file') o.fromFile = argv[++i];
    else if (a === '--event-file') o.eventFile = argv[++i];
    else if (a === '--labels-file') o.labelsFile = argv[++i];
    else if (a === '--evo-map-file') o.evoMapFile = argv[++i];
    else if (a === '--now') o.now = argv[++i];
  }
  return o;
}

function s3Url(ver, name) {
  return 'https://s3.eu-west-2.amazonaws.com/game-assets.fut.gg/' + ver + '/cdn-data/' + name + '.json';
}
function r2ManifestUrl(ver) {
  return 'https://r2.fut.gg/' + ver + '/manifest.json';
}

async function fetchJson(urls) {
  let last;
  for (const u of urls) {
    try {
      const res = await fetch(u, {
        headers: { 'User-Agent': UA },
        signal: AbortSignal.timeout(30000)
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return await res.json();
    } catch (e) {
      last = e;
      console.warn('[tokenstore] 取数失败 ' + u + ' → ' + e.message);
    }
  }
  throw last || new Error('全部数据源失败');
}

async function fetchWithFallback(ver, name) {
  // S3 是主源且 CI 直连可过；只有 S3 失败才查 R2 manifest，避免每次白跑两次 403。
  try {
    return await fetchJson([s3Url(ver, name)]);
  } catch (s3err) {
    console.warn('[tokenstore] S3 失败，改走 R2 版本化镜像: ' + s3err.message);
  }
  const manifest = await fetchJson([r2ManifestUrl(ver)]);
  const v = manifest && manifest[name];
  if (!v) throw new Error('R2 manifest 缺 ' + name + ' 版本');
  return fetchJson(['https://r2.fut.gg/' + ver + '/' + name + '.' + v + '.json']);
}

// 中文标签：Playwright 过 CF 后同源 fetch（直连会被 Cloudflare 403）。
// 失败返回 {} ⇒ 全部回落英文，不阻塞数据产出。
async function fetchLabels(ver) {
  let browser;
  try {
    const { chromium } = require('playwright');
    const launchArgs = ['--disable-blink-features=AutomationControlled', '--no-sandbox', '--disable-dev-shm-usage'];
    // 本机 msedge 更容易过 CF；CI 没有 msedge ⇒ 回落 Playwright Chromium（与 season-pass 同口径）
    try {
      browser = await chromium.launch({ channel: 'msedge', headless: true, args: launchArgs });
    } catch (e) {
      browser = await chromium.launch({ headless: true, args: launchArgs });
    }
    const ctx = await browser.newContext({
      userAgent: UA, locale: 'zh-CN',
      viewport: { width: 1280, height: 900 }, timezoneId: 'Asia/Shanghai'
    });
    const page = await ctx.newPage();
    let opened = false, lastTitle = '';
    for (let a = 1; a <= 3 && !opened; a++) {
      try {
        const resp = await page.goto(TOKEN_PAGE, { waitUntil: 'domcontentloaded', timeout: 60000 });
        console.log('[tokenstore] goto HTTP ' + ((resp && resp.status()) || 0));
        for (let t = 0; t < 20; t++) {
          lastTitle = await page.title();
          if (!/just a moment|attention required|checking|access denied|403/i.test(lastTitle)) { opened = true; break; }
          await SLEEP(3000);
        }
        if (!opened) throw new Error('CF 未过: ' + lastTitle);
      } catch (e) {
        console.warn('[tokenstore] 页面尝试 ' + a + ' 失败: ' + e.message);
        await SLEEP(10000);
      }
    }
    if (!opened) throw new Error('无法打开中文页（title=' + lastTitle + '）');
    const labels = await page.evaluate(async function (v) {
      const r = await fetch('/api/localization/' + v + '/labels/zh-cn/', { credentials: 'same-origin' });
      if (!r.ok) throw new Error('labels HTTP ' + r.status);
      const j = await r.json();
      return (j && j.labels) || j || {};
    }, ver);
    return labels && typeof labels === 'object' ? labels : {};
  } catch (e) {
    console.warn('[tokenstore] 中文标签获取失败，回落英文: ' + e.message);
    return {};
  } finally {
    if (browser) { try { await browser.close(); } catch (e) {} }
  }
}

function zhOf(labels, key) {
  if (!key) return null;
  const v = labels && labels[key];
  if (Array.isArray(v) && v[1]) return v[1];
  return null;
}

function refKey(ref) {
  if (!ref || ref.kind == null || ref.id == null) return '';
  return String(ref.kind) + '.' + String(ref.id);
}

function itemTypeOf(raw) {
  const t = String(raw || '').toLowerCase();
  if (t === 'player') return 'player';
  if (t === 'pack') return 'pack';
  if (t === 'evolution') return 'evo';
  if (t === 'cosmetic') return 'cosmetic';
  return null;
}

function parsePlayerEaId(item) {
  if (!item) return 0;
  const direct = Number(item.playerItemEaId) || 0;
  if (direct) return direct;
  const embedded = item.player && Number(item.player.eaId);
  if (embedded) return embedded;
  const m = String(item.playerUrl || '').match(/\/players\/(\d+)-/);
  return m ? Number(m[1]) : 0;
}

function imagePathOf(item, type) {
  if (type === 'player') {
    const ea = parsePlayerEaId(item);
    // 固定兜底名：pipeline 会双传 {eaId}_card.webp；cardSig 版本名留给后续精细化。
    return ea ? 'fc27/images/' + ea + '_card.webp' : '';
  }
  if (type === 'evo') return 'fc27/images/sp/evo.webp';
  if (type === 'pack') return 'fc27/images/sp/pack.webp';
  // 外观道具（皮肤/庆祝动作等）无独立卡面，统一用一张透明底外观图标
  if (type === 'cosmetic') return 'fc27/images/ts/cosmetic.webp';
  return '';
}

// ── 商店图标（2026-12-12）────────────────────────────────────────────────
// 来源：event-tokens.json 的 largeIconUrl（288×288 透明底），fut.gg 页签用的就是它。
//   形如 https://game-assets.fut.gg/2027/event-token-large/5.<hash>.png
// 🔴 取图必须换 S3 域：game-assets.fut.gg 被 CF Managed Challenge 保护（Node / 本机一律 403），
//    而**同一个桶**的 s3.eu-west-2.amazonaws.com 前缀可直连（实测 5 个 id × 大小图 = 10/10 全 200）。
//    这条通道和抓 cdn-data JSON 完全一致 ⇒ CI 里零浏览器、零代理。
// 🔴 路径带内容 hash：项目铁律「换图必须换文件名」，否则端上 imgCache 最长 30 天不换图。
const ICON_S3_PREFIX = 'https://s3.eu-west-2.amazonaws.com/game-assets.fut.gg/';
const ICON_WIDTH = 96;                   // 页签显示 30rpx(≈15px)，96 宽已覆盖 3x 屏

function iconHashOf(meta) {
  const u = String((meta && meta.largeIconUrl) || '');
  const m = u.match(/event-token-large\/\d+\.([0-9a-f]{8,})/i);
  return m ? m[1].slice(0, 8).toLowerCase() : '';
}

// 云端相对路径；无图标 URL ⇒ ''（端上 wx:if 自动隐藏，页签退回纯文字）
function iconPathOf(meta, tokenId) {
  const h = iconHashOf(meta);
  return h ? ('fc27/images/ts/tok_' + tokenId + '_' + h + '.webp') : '';
}

// 单条商品归一；返回 { item } 或 { reason }（测试可直接断言过滤原因）。
function normalizeItem(raw, ctx) {
  ctx = ctx || {};
  const type = itemTypeOf(raw && raw.itemType);
  if (!type) return { reason: 'type:' + String((raw && raw.itemType) || '') };
  const name = String((raw && raw.name) || '');
  // 不再按 placeholder 关键字丢商品：fut.gg 自己把 `FC27 - Placeholder1`（外观）当商品展示，
  // 端上原样显示，与官网口径一致。

  const now = ctx.now;
  const end = Date.parse((raw && raw.endTime) || '');
  if (typeof now === 'number' && !isNaN(end) && end < now) return { reason: 'expired' };

  const playerEaId = type === 'player' ? parsePlayerEaId(raw) : 0;
  if (type === 'player' && !playerEaId) return { reason: 'no-player-eaid' };

  const nameRef = raw.nameRef || null;
  const descRef = raw.descriptionRef || null;
  const nameZh = zhOf(ctx.labels, refKey(nameRef));
  const descriptionZh = zhOf(ctx.labels, refKey(descRef));

  // 进化详情直达：云库 evolutions_fc{ver} 的 _id 就是 evolutionId（upload_db.js 写死），
  // 不再跨 ID 体系查表（旧写法拿 evolutionId 去查 eaId 表 ⇒ 假命中别的进化）。
  // 时序加固：ctx.evoIds = 云库已入库 _id 集合；新进化 CDN 已上线但云库未入库时留空，避免跳详情 404。
  // （ctx.evoIds 未传时直达给值，供纯函数单测；实时/快照模式一律由 slim 传入。）
  const evoId = Number(raw.evolutionId) || 0;
  const evoDetailId = (evoId && (!ctx.evoIds || ctx.evoIds.has(String(evoId)))) ? String(evoId) : '';

  const item = {
    id: Number(raw.id) || 0,
    eaId: Number(raw.eaId) || 0,
    type: type,
    name: name,
    nameZh: nameZh || null,
    description: String(raw.description || ''),
    descriptionZh: descriptionZh || null,
    tokenCost: Number(raw.tokenCost) || 0,
    quantity: Number(raw.quantity) || 1,
    purchaseLimit: Number(raw.purchaseLimit) || 0,
    startTime: raw.startTime || '',
    endTime: raw.endTime || '',
    isUntradeable: !!raw.isUntradeable,
    playerEaId: playerEaId,
    evoId: evoId,
    evoDetailId: evoDetailId,
    packId: Number(raw.packId) || 0,
    packEaId: Number(raw.packEaId) || 0,
    imagePath: imagePathOf(raw, type),
    generic: type === 'evo' ? 'evo' : (type === 'pack' ? 'pack' : null)
  };
  return { item: item };
}

// 按 eventTokenId 分组，只保留有商品的商店；顺序沿用 event-tokens.json。
function slim(storeData, tokenData, labels, evoMap, ver, nowMs, source) {
  const now = typeof nowMs === 'number' ? nowMs : Date.now();
  // 云库已入库进化 _id 集合（evoMap 的 value），供 normalizeItem 做时序加固校验。
  const evoIds = new Set(Object.keys(evoMap || {}).map(k => String(evoMap[k])));
  const byToken = new Map();
  const skipped = {};
  const items = (storeData && storeData.items) || [];
  for (const raw of items) {
    const r = normalizeItem(raw, { labels: labels, evoMap: evoMap, evoIds: evoIds, now: now });
    if (r.reason) {
      const key = r.reason.split(':')[0];
      skipped[key] = (skipped[key] || 0) + 1;
      continue;
    }
    const tid = String(raw.eventTokenId);
    if (!byToken.has(tid)) byToken.set(tid, []);
    byToken.get(tid).push(r.item);
  }

  const tokenList = (tokenData && Array.isArray(tokenData)) ? tokenData : ((tokenData && tokenData.tokens) || []);
  const order = [];
  tokenList.forEach(function (t) {
    const id = String(t && t.eventTokenId);
    if (id && id !== 'undefined' && order.indexOf(id) < 0) order.push(id);
  });
  byToken.forEach(function (_, id) { if (order.indexOf(id) < 0) order.push(id); });

  const metaById = {};
  tokenList.forEach(function (t) { if (t && t.eventTokenId != null) metaById[String(t.eventTokenId)] = t; });

  const stores = [];
  for (const tid of order) {
    const list = byToken.get(tid);
    if (!list || !list.length) continue;
    list.sort(function (a, b) { return (a.id || 0) - (b.id || 0); });
    const meta = metaById[tid] || {};
    const display = String(meta.displayName || meta.shortName || ('' + tid));
    const tokenZh = zhOf(labels, 'eventToken.' + tid);
    // 页签用短名：中文优先（「收藏馆代币」→「收藏馆」），否则回落 CDN 英文 shortName
    const shortNameZh = tokenZh ? (tokenZh.replace(/\s*代币\s*$/, '').trim() || null) : null;
    // 商店有效期 = 该店商品区间（fut.gg「商店过期倒计时」口径：取商品最晚 endTime，
    //   不是代币生命周期 —— 代币跨整个赛季，商店只挂一两个月，两者差别很大）。
    let storeStart = '';
    let storeEnd = '';
    list.forEach(function (it) {
      const st = Date.parse(it.startTime || '');
      const en = Date.parse(it.endTime || '');
      if (!isNaN(st) && (!storeStart || st < Date.parse(storeStart))) storeStart = it.startTime;
      if (!isNaN(en) && (!storeEnd || en > Date.parse(storeEnd))) storeEnd = it.endTime;
    });
    stores.push({
      tokenId: Number(tid) || tid,
      name: display,
      nameZh: tokenZh || null,
      title: tokenZh ? (tokenZh + '商店') : display,
      shortName: meta.shortName || '',
      shortNameZh: shortNameZh || null,
      slug: meta.slug || '',
      startTime: storeStart || meta.startTime || '',
      endTime: storeEnd || meta.endTime || '',
      // 代币本身的生命周期（跨赛季）仅留档，不参与展示
      tokenStartTime: meta.startTime || '',
      tokenEndTime: meta.endTime || '',
      refreshPeriodDays: Number(meta.refreshPeriodDays) || 0,
      // 每周重置的锚点（最近一次周四 07:00 UTC），端上按 refreshPeriodDays 递推出下次重置
      resetAnchor: new Date(resetAnchorOf(now)).toISOString(),
      // 每周可获取的代币上限（0 = 无上限，fut.gg 显示「无每周上限」）
      weeklyLimit: Number(meta.weeklyLimit) || 0,
      // 商店图标：iconSrc 是 CDN 原始地址（内部字段，供同步图标用）；iconPath 是云端相对路径
      iconSrc: String(meta.largeIconUrl || ''),
      iconPath: iconPathOf(meta, tid),
      itemCount: list.length,
      items: list
    });
  }

  return {
    ver: Number(ver) || 27,
    fetchedAt: new Date(now).toISOString(),
    source: source || 'fut.gg-live',
    storeExpiresAt: (storeData && storeData.storeExpiresAt) || '',
    stores: stores,
    skipped: skipped
  };
}

function contentHash(obj) {
  const stable = {};
  Object.keys(obj || {}).forEach(function (k) {
    if (k === 'fetchedAt') return;
    stable[k] = obj[k];
  });
  return crypto.createHash('md5').update(JSON.stringify(stable)).digest('hex');
}

function initCloud() {
  const envId = process.env.TCB_ENV_ID;
  const sid = process.env.TCB_SECRET_ID;
  const skey = process.env.TCB_SECRET_KEY;
  if (!envId || !sid || !skey) throw new Error('缺 TCB_ENV_ID / TCB_SECRET_ID / TCB_SECRET_KEY');
  const cloudbase = require('@cloudbase/node-sdk');
  return cloudbase.init({ env: envId, secretId: sid, secretKey: skey, timeout: 180000 });
}

async function loadEvoMap(app, ver) {
  const map = {};
  try {
    const col = app.database().collection('evolutions_fc' + ver);
    for (let skip = 0; ; skip += 1000) {
      const r = await col.skip(skip).limit(1000).get();
      if (!r || !r.data || !r.data.length) break;
      for (const e of r.data) {
        if (e && e.eaId != null && e._id != null) map[String(e.eaId)] = String(e._id);
      }
      if (r.data.length < 1000) break;
    }
  } catch (e) {
    console.warn('[tokenstore] 读进化库映射失败，evoDetailId 留空: ' + e.message);
  }
  return map;
}

async function uploadWithRetry(app, cloudPath, buf) {
  const ATTEMPTS = 3, RACE_MS = 200000;
  let lastErr;
  for (let i = 0; i < ATTEMPTS; i++) {
    let timer = null;
    try {
      const up = await Promise.race([
        app.uploadFile({ cloudPath, fileContent: buf }),
        new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('uploadFile 超时 ' + RACE_MS + 'ms')), RACE_MS); })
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

async function readMetaDoc(app, ver) {
  try {
    const r = await app.database().collection('meta_fc' + ver).doc(META_NAME).get();
    const raw = (r && r.data) || null;
    return (Array.isArray(raw) ? raw[0] : raw) || null;
  } catch (e) { return null; }
}

async function writeMetaDoc(app, fields) {
  const now = Date.now();
  await app.database().collection('meta_fc' + fields.ver).doc(META_NAME).set({
    fileID: fields.fileID,
    hash: fields.hash,
    ts: now,
    count: fields.count,
    fetchedAt: fields.fetchedAt || '',
    updatedAt: new Date(now).toISOString()
  });
}

async function publish(app, out, ver) {
  const cloudPath = 'fc' + ver + '/data/token_store.json';
  const hash = contentHash(out);
  const prev = await readMetaDoc(app, ver);
  if (prev && prev.hash === hash) {
    console.log('[tokenstore] 内容未变化（hash=' + hash.slice(0, 8) + '）⇒ 跳过发布（幂等）');
    return;
  }
  const hashPath = 'fc' + ver + '/data/token_store/' + hash.slice(0, 12) + '.json';
  const buf = Buffer.from(JSON.stringify(out), 'utf8');
  const up = await uploadWithRetry(app, hashPath, buf);
  console.log('[tokenstore] 已上云:', hashPath);
  const rb = JSON.parse(up.rbBuf.toString('utf8'));
  if (rb.ver !== out.ver || rb.stores.length !== out.stores.length) throw new Error('回读内容不符');

  try {
    await uploadWithRetry(app, cloudPath, buf);
    console.log('[tokenstore] 已镜像到兼容路径:', cloudPath);
  } catch (e) {
    console.warn('[tokenstore] ⚠️ 兼容路径镜像失败（不影响印记主通道）: ' + e.message);
  }

  await writeMetaDoc(app, {
    ver: ver,
    fileID: up.fileID,
    hash: hash,
    count: out.stores.reduce((n, s) => n + s.items.length, 0),
    fetchedAt: out.fetchedAt
  });
  console.log('[tokenstore] 已写元文档 meta_fc' + ver + '/' + META_NAME + ' hash=' + hash.slice(0, 8));

  if (prev && prev.fileID && prev.fileID !== up.fileID) {
    try {
      await app.deleteFile({ fileList: [prev.fileID] });
      console.log('[tokenstore] 已清理旧哈希文件');
    } catch (e) { console.warn('[tokenstore] ⚠️ 清理旧文件失败（不影响本次）: ' + e.message); }
  }
}

// ── 商店图标上云（2026-12-12）──────────────────────────────────────────────
// 每张图：S3 直连下载 → sharp 转 webp(宽 96, 保留 alpha) → 上传固定 hash 名 → HTTPS 直链回读校验。
// 🔴 失败只清空该店 iconPath，**绝不阻塞主流程**（页签退化成纯文字，不影响商品数据）。
// 🔴 回读必须走 HTTPS 直链 + ?_rcb=：downloadFile 会命中 node-sdk/边缘缓存（D#259 踩过）。
async function fetchBuf(url) {
  const r = await fetch(url, { headers: { 'User-Agent': UA } });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return Buffer.from(await r.arrayBuffer());
}

function publicBaseOf(fileID) {
  const m = String(fileID || '').match(/^cloud:\/\/[^.]+\.([^/]+)\//);
  return m ? ('https://' + m[1] + '.tcb.qcloud.la/') : '';
}

async function syncTokenIcons(app, out) {
  const list = out.stores.filter(function (s) { return s.iconSrc && s.iconPath; });
  if (!list.length) { console.log('[tokenstore] 商店图标：无需同步'); return; }
  const sharp = require('sharp');
  let ok = 0;
  for (const s of list) {
    try {
      const url = s.iconSrc.replace(/^https:\/\/game-assets\.fut\.gg\//, ICON_S3_PREFIX);
      const src = await fetchBuf(url);
      const m0 = await sharp(src).metadata();
      const buf = await sharp(src)
        .resize({ width: ICON_WIDTH, withoutEnlargement: true })
        .webp({ quality: 90, alphaQuality: 100 })
        .toBuffer();
      const up = await uploadWithRetry(app, s.iconPath, buf);
      const base = publicBaseOf(up.fileID);
      if (!base) throw new Error('fileID 无法推导公开域名: ' + up.fileID);
      const back = await fetchBuf(base + s.iconPath + '?_rcb=' + Date.now());
      const mb = await sharp(back).metadata();
      if (mb.format !== 'webp') throw new Error('回读不是 webp: ' + mb.format);
      ok++;
      console.log('[tokenstore] 图标 #' + s.tokenId + ' ' + m0.width + 'x' + m0.height +
        ' → ' + mb.width + 'x' + mb.height + ' webp ' + buf.length + 'B ⇒ ' + s.iconPath);
    } catch (e) {
      s.iconPath = '';
      console.warn('[tokenstore] ⚠️ 图标 #' + s.tokenId + ' 同步失败（页签将无图标）: ' + e.message);
    }
  }
  console.log('[tokenstore] 商店图标 ' + ok + '/' + list.length + ' 已上云');
}

function readJsonFile(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));}

async function main() {
  const ARGS = parseArgs(process.argv);
  // ⚠️ 不能叫 token_store.json：那是 sync_token_store.js（回写 tokenStoreCost）的既有产物。
  const OUT = path.join(ROOT, 'cloud-data', 'fc' + ARGS.ver, 'token_store_ui.json');
  let storeData, tokenData, labels = {}, source;

  if (ARGS.fromFile) {
    source = 'snapshot';
    storeData = readJsonFile(ARGS.fromFile);
    tokenData = ARGS.eventFile ? readJsonFile(ARGS.eventFile) : [];
    labels = ARGS.labelsFile ? readJsonFile(ARGS.labelsFile) : {};
    // 兼容两种格式：API 原始响应 {labels:{...}} 与已拆好的纯 map
    labels = (labels && labels.labels && typeof labels.labels === 'object') ? labels.labels : labels;
    console.log('[tokenstore] 测试模式（snapshot）: ' + ARGS.fromFile);
  } else {
    source = 'fut.gg-live';
    console.log('[tokenstore] 实时抓取 CDN JSON ...');
    const got = await Promise.all([
      fetchWithFallback(ARGS.ver, 'token-store'),
      fetchWithFallback(ARGS.ver, 'event-tokens')
    ]);
    storeData = got[0];
    tokenData = got[1];
    labels = await fetchLabels(ARGS.ver);
  }

  let evoMap = {};
  if (ARGS.evoMapFile && fs.existsSync(ARGS.evoMapFile)) {
    evoMap = readJsonFile(ARGS.evoMapFile);
  } else if (!ARGS.noUpload && source !== 'snapshot') {
    const app = initCloud();
    evoMap = await loadEvoMap(app, ARGS.ver);
  }

  const nowMs = ARGS.now ? (Date.parse(ARGS.now) || Date.now()) : Date.now();
  const out = slim(storeData, tokenData, labels, evoMap, ARGS.ver, nowMs, source);
  const total = out.stores.reduce((n, s) => n + s.items.length, 0);
  const zh = out.stores.reduce((n, s) => n + s.items.filter(i => i.nameZh).length, 0);
  console.log('[tokenstore] 商店 ' + out.stores.length + ' / 商品 ' + total +
    ' / 中文名 ' + zh + ' / 过滤 ' + JSON.stringify(out.skipped));
  if (!out.stores.length) throw new Error('无有效商店数据（数据源结构可能已变）');

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log('[tokenstore] 本地产物:', OUT, '(' + fs.statSync(OUT).size + ' bytes)');

  if (ARGS.noUpload || source === 'snapshot') {
    console.log('[tokenstore] 跳过上云');
    return;
  }
  const app2 = initCloud();
  // 先把图标搬上云（store.iconPath 已在 slim 里写好），再发布 JSON ⇒ 端上拿到 iconPath 时图一定在。
  // 失败会逐条降级为空，不会抛。
  await syncTokenIcons(app2, out);
  await publish(app2, out, ARGS.ver);
}

module.exports = {
  parseArgs: parseArgs,
  zhOf: zhOf,
  refKey: refKey,
  itemTypeOf: itemTypeOf,
  parsePlayerEaId: parsePlayerEaId,
  imagePathOf: imagePathOf,
  iconHashOf: iconHashOf,
  iconPathOf: iconPathOf,
  normalizeItem: normalizeItem,
  slim: slim,
  resetAnchorOf: resetAnchorOf,
  syncTokenIcons: syncTokenIcons,
  publish: publish,
  contentHash: contentHash
};

if (require.main === module) {
  main().then(function () {
    // 发布完成后显式退出：@cloudbase/node-sdk 的连接池/定时器不随工作结束释放，
    // node 会空转数分钟才自己退出（12-12 CI 实测空转 12m13s，总时长 17m53s 逼近
    // 20min job 上限，数据再多一点就整单失败）。先空写一次 stdout/stderr 让管道
    // flush，避免 process.exit 截断末尾日志。
    // ⚠️ 只放在「直接运行」分支里：本文件同时被一次性发布脚本 require，publish 内部
    //    绝不能 exit，否则会把调用方一起掐死。
    Promise.all([
      new Promise(function (r) { process.stdout.write('', r); }),
      new Promise(function (r) { process.stderr.write('', r); })
    ]).then(function () { process.exit(0); });
  }).catch(function (e) {
    console.error('[tokenstore] FATAL:', e.stack || e.message);
    process.exit(1);
  });
}
