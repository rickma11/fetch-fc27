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
    stores.push({
      tokenId: Number(tid) || tid,
      name: display,
      nameZh: tokenZh || null,
      title: tokenZh ? (tokenZh + '商店') : display,
      shortName: meta.shortName || '',
      shortNameZh: shortNameZh || null,
      slug: meta.slug || '',
      startTime: meta.startTime || '',
      endTime: meta.endTime || '',
      refreshPeriodDays: Number(meta.refreshPeriodDays) || 0,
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

function readJsonFile(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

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
  await publish(app2, out, ARGS.ver);
}

module.exports = {
  parseArgs: parseArgs,
  zhOf: zhOf,
  refKey: refKey,
  itemTypeOf: itemTypeOf,
  parsePlayerEaId: parsePlayerEaId,
  imagePathOf: imagePathOf,
  normalizeItem: normalizeItem,
  slim: slim,
  contentHash: contentHash
};

if (require.main === module) {
  main().catch(function (e) {
    console.error('[tokenstore] FATAL:', e.stack || e.message);
    process.exit(1);
  });
}
