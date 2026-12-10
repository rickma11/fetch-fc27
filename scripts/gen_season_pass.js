// FC27 赛季通行证（Season Pass）抓取 + 精简 → 上云 fc27/data/season_pass.json
//
// 数据源：fut.gg /zh-cn/season-pass/ 页面 SSR 内嵌 Next.js flight data 的 seasonPass 对象。
//   无公开 API；curl 直连会被 Cloudflare 拦（返回 "Just a moment..." 挑战页），
//   故复用与 scrape_sbc_evolutions.js 相同的 Playwright 真实浏览器过 CF 机制。
//   seasonPass 对象在 flight data 里以 `seasonPass:$R[16]={...}` 形式内嵌，
//   内部用 `$R[n]=` 引用赋值；因为 `!0/!1` 本身就是合法 JS（=true/false），
//   整段对象字面量可直接 new Function 求值展开（见 parseSeasonPass）。
//
// 产出（精简，只保留端上需要的字段）：
//   { ver, id, name, startTime, endTime, premiumCoins, premiumPoints,
//     levels: [{ level, xp, isPremium, awards:[{ id, type, name, nameZh, count, imageUrl,
//                itemEaId, packId, playerEaId, evoName, evoId, evoDetailId, coins, xpAward }] }],
//     nameZh, fetchedAt, source }
//   两轨各 30 级（共 60 entry），isPremium 区分；端上按 isPremium 分组渲染「全部/标准/高级」。
//   中文名 nameZh 直接取 fut.gg 中文页内嵌 labels（[英文,中文]），不依赖 Gitee 词典。
//   evoDetailId：EVO_UNLOCK 的 evoId 是进化 eaId，按 eaId 查线上 evolutions_fc27 得文档 _id，
//     端上跳详情走 ?id={_id}（云函数 doc(id).get()）；线上暂无的进化留空，端上降级提示。
//
// 用法：
//   node scripts/gen_season_pass.js --ver 27                 实时抓取 + 上云
//   node scripts/gen_season_pass.js --ver 27 --no-upload     实时抓取，仅本地产物不写云
//   node scripts/gen_season_pass.js --from-html <file> --no-upload   用本地 HTML 解析验证（测试用，不用于生产数据）
//   node scripts/gen_season_pass.js --from-html <file> --evo-map-file <json> --no-upload
//       测试模式下用本地 evoMap（{eaId:_id}）验证进化详情映射，仍不写云
//
// 约束（规则 142/143）：生产数据一律实时抓取；--from-html 仅供解析逻辑测试，产物带 source:'snapshot' 标记且不应上云。
// 上云：带超时重试（规则 116）+ 回读校验（规则 100），本机/ CI 均可用。

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dotenv = require('dotenv');
const { chromium } = require('playwright');
const { execFileSync } = require('child_process');
const cloudbase = require('@cloudbase/node-sdk');
const dl = require('./imgdl');

const ROOT = path.resolve(__dirname, '..');
const UA = process.env.CF_UA || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36';
const SEASON_URL = 'https://www.fut.gg/zh-cn/season-pass/';
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---- 参数 ----
function parseArgs(argv) {
  const o = { ver: Number(process.env.FC_VER || 27), noUpload: false, fromHtml: '', evoMapFile: '' };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--ver') o.ver = Number(argv[++i]) || 27;
    else if (a === '--no-upload') o.noUpload = true;
    else if (a === '--from-html') o.fromHtml = argv[++i];
    else if (a === '--evo-map-file') o.evoMapFile = argv[++i];
  }
  return o;
}
const ARGS = parseArgs(process.argv);
const OUT = path.join(ROOT, 'cloud-data', 'fc' + ARGS.ver, 'season_pass.json');
// 元文档集合：端上 utils/cloudJson#fetchObject 读 meta_fc{ver}/season_pass 拿 fileID + 印记
const META_COLLECTION = 'meta_fc' + ARGS.ver;

// 加载 .env.local（本机）；CI 用 process.env 注入的 secrets
function loadEnv() {
  const envPath = path.join(ROOT, '.env.local');
  if (fs.existsSync(envPath)) dotenv.config({ path: envPath, override: false });
}
loadEnv();

function initCloud() {
  const envId = process.env.TCB_ENV_ID;
  const sid = process.env.TCB_SECRET_ID;
  const skey = process.env.TCB_SECRET_KEY;
  if (!envId || !sid || !skey) throw new Error('缺 TCB_ENV_ID / TCB_SECRET_ID / TCB_SECRET_KEY');
  return cloudbase.init({ env: envId, secretId: sid, secretKey: skey, timeout: 180000 });
}

// ---- 抓取：Playwright 过 CF 拿页面 HTML ----
async function fetchHtml() {
  const browser = await chromium.launch({
    headless: true,
    args: ['--disable-blink-features=AutomationControlled', '--no-sandbox', '--disable-dev-shm-usage']
  });
  try {
    const ctx = await browser.newContext({
      userAgent: UA, locale: 'zh-CN',
      viewport: { width: 1280, height: 900 }, timezoneId: 'Asia/Shanghai'
    });
    const page = await ctx.newPage();
    const GOTO_RETRIES = 3;
    let ok = false, lastErr, respStatus = 0;
    for (let a = 1; a <= GOTO_RETRIES + 1; a++) {
      try {
        const resp = await page.goto(SEASON_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
        respStatus = (resp && resp.status()) || 0;
        ok = true; break;
      } catch (e) { lastErr = e; if (a <= GOTO_RETRIES) await sleep(15000); }
    }
    if (!ok) throw new Error('page.goto 失败: ' + (lastErr && lastErr.message));
    console.log('[seasonpass] goto HTTP ' + respStatus);
    // 等 CF challenge 通过（标题从 "Just a moment..." 变成实际页面）
    for (let t = 0; t < 30; t++) {
      const title = await page.title();
      if (!/just a moment|attention required|checking|access denied|403/i.test(title)) break;
      await sleep(3000);
    }
    // 等 seasonPass 数据：双通道
    //   ① DOM 里的 TSR flight script（含 seasonPass:$R[n]=）—— 抓取时机早时有；
    //   ② 页面全局 self.$R —— TSR script 执行完会 currentScript.remove() 自删 DOM，
    //      但数据已 push 到全局 $R，故等太久后 DOM 没了仍能读全局。
    for (let t = 0; t < 30; t++) {
      const html = await page.content();
      if (html.indexOf('seasonPass:$R[') >= 0) return { mode: 'html', data: html };
      // 通道②：从 self.$R 递归找 seasonPass 对象（TSR script 执行后自删 DOM，但全局 $R 仍在）
      try {
        const spObj = await page.evaluate(() => {
          const R = (self && self.$R) || null;
          if (!R) return null;
          const seen = new Set();
          function find(o, depth) {
            if (!o || typeof o !== 'object' || depth > 8 || seen.has(o)) return null;
            seen.add(o);
            if (o.seasonPass && o.seasonPass.levels && o.seasonPass.startTime) return o.seasonPass;
            for (const k of Object.keys(o)) {
              const r = find(o[k], depth + 1);
              if (r) return r;
            }
            return null;
          }
          const sp = find(R, 0);
          return sp ? JSON.parse(JSON.stringify(sp)) : null;
        });
        if (spObj) {
          console.log('[seasonpass] 从 self.$R 全局读到 seasonPass（DOM script 已自删）');
          // 中文词典：优先从 DOM 文本块 "labels":{...} 解析（非 TSR script，不会被自删）；
          // 若 DOM 未带，再从全局 $R 递归找（labels 可能在另一个引用块里）
          const labelsHtml = await page.content();
          let labelsObj = {};
          try {
            labelsObj = await page.evaluate(() => {
              const R = (self && self.$R) || null;
              if (!R) return {};
              const seen = new Set();
              function find(o, depth) {
                if (!o || typeof o !== 'object' || depth > 8 || seen.has(o)) return null;
                seen.add(o);
                if (o['pack.1031'] && Array.isArray(o['pack.1031'])) return o;
                for (const k of Object.keys(o)) {
                  const r = find(o[k], depth + 1);
                  if (r) return r;
                }
                return null;
              }
              const lb = find(R, 0);
              return lb ? JSON.parse(JSON.stringify(lb)) : {};
            });
          } catch (e) {}
          return { mode: 'obj', data: spObj, labelsHtml: labelsHtml, labelsObj: labelsObj };
        }
      } catch (e) { /* evaluate 失败继续等 */ }
      await sleep(1000);
    }
    // 失败诊断：dump 页面特征，便于定位是 CF 拦 / 结构变更 / 加载慢
    const diagTitle = await page.title();
    const diagHtml = await page.content();
    let diagR = 'n/a';
    try { diagR = await page.evaluate(() => { const R = (self && self.$R) || null; return R ? Object.keys(R).slice(0, 20).join(',') : 'null'; }); } catch (e) {}
    console.error('[seasonpass] 诊断 title=' + JSON.stringify(diagTitle) +
      ' len=' + diagHtml.length +
      ' hasCF=' + /just a moment|attention required|cf-challenge|cloudflare/i.test(diagHtml) +
      ' hasSeasonPassWord=' + (diagHtml.indexOf('seasonPass') >= 0) +
      ' $R keys=' + diagR +
      ' head=' + JSON.stringify(diagHtml.slice(0, 500)));
    throw new Error('页面未找到 seasonPass 数据（HTTP ' + respStatus + '，可能被 CF 拦或结构变更）');
  } finally {
    await browser.close();
  }
}

// ---- 解析 flight data 的 seasonPass 对象 ----
function matchBracket(str, pos, open, close) {
  let d = 0, inStr = false, q = '';
  for (let k = pos; k < str.length; k++) {
    const c = str[k];
    if (inStr) { if (c === '\\') { k++; continue; } if (c === q) inStr = false; continue; }
    if (c === '"' || c === "'" || c === '`') { inStr = true; q = c; continue; }
    if (c === open) d++;
    else if (c === close) { d--; if (d === 0) return k; }
  }
  return -1;
}
function parseSeasonPass(html) {
  const m = html.match(/seasonPass:\$R\[(\d+)\]=\{/);
  if (!m) throw new Error('HTML 内未找到 seasonPass:$R[n]={');
  const st = m.index + 'seasonPass:'.length;
  const en = matchBracket(html, html.indexOf('{', st), '{', '}');
  if (en < 0) throw new Error('seasonPass 对象括号未闭合');
  const expr = html.slice(st, en + 1);
  return new Function('$R', 'return (' + expr + ')')([]);
}

// ---- 解析页面内嵌中文词典："labels":{ "pack.1031":["英文","中文"], ... } ----
function parseLabels(html) {
  const p = html.indexOf('"labels":{');
  if (p < 0) return {};
  const brace = html.indexOf('{', p + '"labels":'.length);
  const en = matchBracket(html, brace, '{', '}');
  if (en < 0) return {};
  try { return JSON.parse(html.slice(brace, en + 1)) || {}; }
  catch (e) { console.warn('[seasonpass] labels 解析失败，中文名回退英文:', e.message); return {}; }
}
// 按 label key 取中文（值为 [英文, 中文]）
function zhOf(labels, key) {
  const v = labels && labels[key];
  if (Array.isArray(v) && v[1]) return v[1];
  return null;
}

// ---- 线上进化库：eaId → 文档 _id 映射（EVO_UNLOCK 跳详情用）----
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
    console.warn('[seasonpass] 读进化库建映射失败，evoDetailId 留空:', e.message);
  }
  return map;
}

// ---- 奖励图标上云（2026-12-08）------------------------------------------------
// 为什么必须上云：fut.gg 的图在 game-assets.fut.gg（外域未备案 + CF 挑战），
//   小程序 <image> 直连一律失败（黑块），项目早有此结论（见 eafc-miniapp/utils/sbcs.js 顶部）。
//   与球员卡同范式：CI 下载 → 上传云存储 → 端上 format.cloudFile 直拼 cloud:// fileID。
//
// 命名（确定性，端上无需查表）：
//   fc27/images/sp/<key>.webp
//     通用：pack / item / evo / sp / coin / playerpick  （由 upload_season_pass_icons.js 上传）
//     真图：sp_<sha1前12>.webp                          （由本函数按 URL 内容哈希命名）
// ⚠️ 换图必须换文件名（内容签名同 R29c 规则）：哈希入文件名 ⇒ 图变则名变 ⇒ 破微信 <image> 缓存。
const SP_ICON_PREFIX = 'fc27/images/sp/';
const SP_ICON_KEYS = ['pack', 'item', 'evo', 'sp', 'coin', 'playerpick'];
// 通用素材 → 云端路径（端上按 award.type 直接选，无需判断有没有真图）
const SP_GENERIC = {
  pack: SP_ICON_PREFIX + 'pack.webp',
  // ⚠️ 2026-12-08 用户要求：物品兜底卡背换成「UT 金卡」图（透明底 PNG 原样转 webp）。
  //    文件名用**内容哈希**（R29c 规则）：换图必须换文件名，否则端上/微信缓存最长 30 天才生效。
  item: SP_ICON_PREFIX + 'item_a0cebae96936.webp',
  evo: SP_ICON_PREFIX + 'evo.webp',
  sp: SP_ICON_PREFIX + 'sp.webp',
  // ⚠️ 2026-12-08：旧 coin.webp 只有 46×46（其它素材 250~470）⇒ 端上放大后模糊。
  //    换成 512×512 黑金 FUT 徽章（透明底 PNG 源，原样转 webp），文件名用**内容哈希**（R29c 规则）：
  //    换图必须换文件名，否则端上/微信缓存最长 30 天才生效。
  coin: SP_ICON_PREFIX + 'sp_a24c1d268c19.webp',
  playerpick: SP_ICON_PREFIX + 'playerpick.png'
};

function sha1(s) {
  const c = require('crypto');
  return c.createHash('sha1').update(s).digest('hex');
}
// fut.gg URL → 稳定 key（同一张图永远同一个 key ⇒ 幂等重跑不产生新文件）
function iconKeyOf(url) {
  return 'sp_' + sha1(String(url)).slice(0, 12);
}

// curl 下载（可带代理）：本机有代理走代理最稳；CI 无代理 ⇒ 直连（CI 环境可过 CF）
function curlDownload(url, file, proxy) {
  const args = ['-sL', '--max-time', '60', '-o', file];
  if (proxy) args.unshift('-x', proxy);
  args.push(url);
  execFileSync('curl', args, { stdio: ['ignore', 'ignore', 'pipe'], timeout: 90000 });
  if (!fs.existsSync(file) || !fs.statSync(file).size) throw new Error('curl 下载为空');
  const head = fs.readFileSync(file).slice(0, 400).toString('utf8').toLowerCase();
  if (head.indexOf('<html') >= 0 || head.indexOf('just a moment') >= 0) throw new Error('curl 拿到 CF 挑战页');
  return fs.statSync(file).size;
}

// 下载 + 上云单个真图，返回云端相对路径
// browserCtxGetter: 惰性提供浏览器上下文（curl 通道成功时根本不需要开浏览器）
async function uploadOneIcon(app, url, tmpDir, browserCtxGetter, proxy) {
  const key = iconKeyOf(url);
  const cloudPath = SP_ICON_PREFIX + key + '.webp';
  const file = path.join(tmpDir, key + '.webp');
  let buf = null, lastErr = null;
  // 通道 0：curl（带代理时最稳）
  if (proxy) {
    try { curlDownload(url, file, proxy); buf = fs.readFileSync(file); } catch (e) { lastErr = e; }
  }
  // 通道 A/B/C：浏览器（CI 路径；本机无代理时也走这条）
  if (!buf) {
    const browserCtx = await browserCtxGetter();
    const { ctx, page, sink } = browserCtx;
    for (const [name, fn] of [['A', () => dl.methodA(ctx, url, file, UA)], ['B', () => dl.methodB(page, url, file)], ['C', () => sink.fetch(url, file, 60000)]]) {
      try { await fn(); buf = fs.readFileSync(file); break; }
      catch (e) { lastErr = e; console.warn('    图标通道 ' + name + ' 失败: ' + e.message); }
    }
  }
  if (!buf || !buf.length) throw new Error('下载失败 ' + url + ': ' + (lastErr && lastErr.message));
  await uploadWithRetry(app, cloudPath, buf);
  return cloudPath;
}

// ---- 赛季短名覆盖表（2026-12-08）--------------------------------------------
// ⚠️ **只针对已知赛季 ID 逐条登记**，不做「联赛名 → 简称」的通用正则：
//    以后新赛季的命名格式未知（可能换联赛、可能换后缀），通用规则会猜错。
//    查不到覆盖 ⇒ 不写 nameShort ⇒ 端上回落 nameZh（完整名），行为安全。
const SEASON_NAME_SHORT = {
  '41': '第3赛季：英超 Barclaysmen'
};

// ---- 道具类型尾词 → 中文（fut.gg 页面口径）--------------------------------
// fut.gg 中文页显示「Morten Gamst Pedersen 巨型海报」，而 labels 里只有
//   itemBase.10100357 = ["Morten Gamst Pedersen","Morten Gamst Pedersen"]（**没有类型后缀**），
//   类型中文是页面按道具类型拼上去的，labels 查不到 ⇒ 这里按英文尾词自行映射。
// ⚠️ 只在 nameZh **仍是英文**（未翻译）时才补后缀；已译成中文的原样保留。
const ITEM_TYPE_ZH = {
  'TIFO': '巨型海报',
  'XL TIFO': '超大巨型海报',
  'STADIUM THEME': '球场主题',
  'CELEBRATION': '庆祝动作',
  'KIT': '球衣',
  'CREST': '队徽',
  'BADGE': '徽章'
};
// 道具名尾词（英文）→ 类型 key
const ITEM_TYPE_TAIL = [
  { tail: 'XL Tifo', key: 'XL TIFO' },
  { tail: 'Tifo', key: 'TIFO' },
  { tail: 'Stadium Theme', key: 'STADIUM THEME' },
  { tail: 'Stadium', key: 'STADIUM THEME' },
  { tail: 'Celebration', key: 'CELEBRATION' },
  { tail: 'Kit', key: 'KIT' },
  { tail: 'Crest', key: 'CREST' },
  { tail: 'Badge', key: 'BADGE' }
];
// 判断是否含中文（含即视为已翻译）
function hasCJK(s) { return /[\u4e00-\u9fa5]/.test(String(s || '')); }

// 道具中文全名：英文名 + 类型中文后缀（已译的保持原样）
function itemNameFull(name, nameZh) {
  var zh = nameZh || '';
  if (!zh || hasCJK(zh)) return zh || name || '';
  var base = zh;
  for (var i = 0; i < ITEM_TYPE_TAIL.length; i++) {
    var t = ITEM_TYPE_TAIL[i];
    if (base && base.slice(-t.tail.length).toLowerCase() === t.tail.toLowerCase()) {
      base = base.slice(0, base.length - t.tail.length).trim();
      break;
    }
  }
  // 英文名尾词判定类型（nameZh 可能已剥掉类型词）
  var typeKey = null;
  var en = String(name || '');
  for (var j = 0; j < ITEM_TYPE_TAIL.length; j++) {
    var t2 = ITEM_TYPE_TAIL[j];
    if (en.slice(-t2.tail.length).toLowerCase() === t2.tail.toLowerCase()) { typeKey = t2.key; break; }
  }
  var suffix = typeKey ? ITEM_TYPE_ZH[typeKey] : null;
  return suffix ? (base + ' ' + suffix) : base;
}

// ---- 精简：原始 award → 端上字段 ----
// 中文名口径（fut.gg 中文页内嵌 labels）：
//   ITEM      → itemBase.{item.eaId}，商品名后缀「巨型海报/球场主题」等页面上由 nameZh + 类型拼，端上按 evoName/type 处理
//   PACK      → pack.{pack.eaId}（如 pack.1031 → 2 名 84+ 黄金球员组合包）
//   PLAYER    → playerBase.{playerItem.eaId}，取不到则留空（球员名端上有中文真源兜底）
//   EVO       → evolution.{evoId}（如 evolution.2922 → 重量级终结者 [SP 7]）
//   COINS/XP  → 数值型，nameZh 用「金币/赛季积分」固定中文
function slimAward(a, labels, evoMap, iconMap) {
  const o = {
    id: a.id, type: a.type, name: a.name || '', count: a.count || 1,
    imageUrl: a.imageUrl || null, nameZh: null,
    // 🔴 选择组（2026-12-08 用户需求「多选一」）：
    //   fut.gg 原始 award 字段 choiceGroup —— **同 id 的多个 award 互斥，玩家只能选 1 个**；
    //   null = 全部领取（显示几条就到手几条）。
    //   三重证据：① isDefaultOption=true 的 19 条全部落在组内、每组恰好 1 个默认项（零例外互锁）；
    //            ② 结构自洽（跨等级组 0 / 跨轨道组 0 / 组内 count 恒为 1 / 每级要么全 null 要么全同组）；
    //            ③ 与 chaseyoursport + Yahoo Tech 两站清单逐条比对 60/60 吻合。
    //   ⚠️ isDefaultOption（组内默认项）按用户要求**不展示**，故不透传。
    choiceGroup: (a.choiceGroup == null ? null : String(a.choiceGroup))
  };
  // 🔴 图标（2026-12-08）：
  //   icon   = 真图已上云时的云存储相对路径（fc27/images/sp/sp_<hash>.webp），无真图则 null
  //   generic= 通用素材 key（pack/item/evo/sp/coin/playerpick），端上按此选兜底图
  // 端上 awardIcon()：icon 优先（真图），否则 generic；两者皆空才留空。
  o.icon = (a.imageUrl && iconMap && iconMap[a.imageUrl]) || null;
  o.generic = null;
  const nd = a.nameData && a.nameData.params;
  switch (a.type) {
    case 'ITEM': {
      const eid = (a.item && a.item.eaId) || null;
      o.itemEaId = eid;
      // 球员挑选包用 item.{eaId}（如 84+ 黄金球员挑选（5 选 2）），Tifo/装饰品用 itemBase.{eaId}
      o.nameZh = zhOf(labels, 'item.' + eid) || zhOf(labels, 'itemBase.' + eid);
      // 🔴 nameFull：补类型中文后缀（fut.gg 口径「XXX 巨型海报」）；nameZh 保持原样不破坏既有口径
      o.nameFull = itemNameFull(a.name, o.nameZh);
      break;
    }
    case 'PACK': {
      o.packId = (nd && nd.pack && nd.pack.id) || a.packEaId || null;
      o.nameZh = zhOf(labels, 'pack.' + a.packEaId);
      break;
    }
    case 'PLAYER_ITEM': {
      o.playerEaId = (a.playerItem && a.playerItem.eaId) || null;
      // 球员奖励名按用户口径保留英文（o.name），不做中文映射
      break;
    }
    case 'EVO_UNLOCK': {
      o.evoName = a.name || '';
      o.evoId = (nd && nd.eaId) || null;
      o.nameZh = zhOf(labels, 'evolution.' + o.evoId);
      // eaId → 线上文档 _id；查不到留空，端上降级「暂无进化详情」
      o.evoDetailId = (o.evoId != null && evoMap[String(o.evoId)]) || null;
      break;
    }
    case 'COINS':
      o.coins = a.coins || (nd && nd.amount) || null;
      o.nameZh = (o.coins != null ? o.coins.toLocaleString('en-US') + ' 金币' : null);
      o.generic = 'coin';
      break;
    case 'XP':
      o.xpAward = a.xp || (nd && nd.amount) || null;
      o.nameZh = (o.xpAward != null ? o.xpAward.toLocaleString('en-US') + ' 赛季积分' : null);
      o.generic = 'sp';
      break;
  }
  // 类型级通用素材兜底（真图优先；端上 awardIcon 按 icon → generic 顺序取）
  if (!o.generic) {
    if (o.type === 'PACK') o.generic = 'pack';
    else if (o.type === 'EVO_UNLOCK') o.generic = 'evo';
    else if (o.type === 'PLAYER_ITEM') o.generic = 'playerpick';
    else if (o.type === 'ITEM') o.generic = 'item';
  }
  return o;
}
function slim(sp, ver, source, labels, evoMap, iconMap) {
  const levels = (sp.levels || []).map(l => ({
    level: l.level, xp: l.xp, isPremium: l.isPremium === true || l.isPremium === 1,
    awards: (l.awards || []).map(a => slimAward(a, labels, evoMap, iconMap))
  }));
  return {
    ver, id: sp.id, name: sp.name || '',
    nameZh: zhOf(labels, 'objectiveCampaign.' + sp.id),
    // 短名覆盖（按赛季 ID 逐条登记，查不到就不写 ⇒ 端上回落 nameZh）
    nameShort: SEASON_NAME_SHORT[String(sp.id)] || null,
    startTime: sp.startTime || null, endTime: sp.endTime || null,
    premiumCoins: sp.premiumCoins || null, premiumPoints: sp.premiumPoints || null,
    levels,
    fetchedAt: new Date().toISOString(), source
  };
}

// ---- 上云（超时重试 + 回读校验）----
async function uploadWithRetry(app, cloudPath, buf) {
  const ATTEMPTS = 3, RACE_MS = 200000;
  let lastErr;
  for (let i = 0; i < ATTEMPTS; i++) {
    let raceTimer = null;
    try {
      const up = await Promise.race([
        app.uploadFile({ cloudPath, fileContent: buf }),
        new Promise((_, rej) => { raceTimer = setTimeout(() => rej(new Error('uploadFile 超时 ' + RACE_MS + 'ms')), RACE_MS); })
      ]);
      const fileID = (up && up.fileID) || '';
      if (!fileID) throw new Error('上传未拿到 fileID');
      const rb = await app.downloadFile({ fileID });
      if (!rb || !rb.fileContent || !rb.fileContent.length) throw new Error('回读空');
      return { fileID, rbBuf: rb.fileContent };
    } catch (e) {
      lastErr = e;
      console.error('  ⚠️ 上传/回读尝试 ' + (i + 1) + '/' + ATTEMPTS + ' 失败: ' + e.message);
    } finally { if (raceTimer) clearTimeout(raceTimer); }
  }
  throw lastErr || new Error('uploadWithRetry 全部失败');
}

// ── meta 印记（2026-12-10 新增）──────────────────────────────────────────
//   端上 utils/seasonPass.js 走 cloudJson.fetchObject('season_pass', {fresh:true})：
//   每次只读这份小元文档拿「印记」（ts + hash），印记变了才下载 JSON。
//   ⇒ 内容没变就零下载；新赛季数据一发布，打开 app 即最新。

// 内容指纹（稳定投影）：**剔除 fetchedAt**（运行时间戳）
//   ⚠️ 否则每次跑 hash 都变 ⇒ 幂等跳过失效 ⇒ 白发布一次 + 端上白下 53KB。
//      剔除后：内容真变了 ⇒ hash 变 ⇒ 发布并换文件名（哈希命名，规则 99）；
//              内容没变 ⇒ hash 不变 ⇒ 直接跳过（云端文件保持原样，端上零下载）。
function contentHash(obj) {
  const stable = {};
  Object.keys(obj || {}).forEach(function (k) {
    if (k === 'fetchedAt') return;
    stable[k] = obj[k];
  });
  return crypto.createHash('md5').update(JSON.stringify(stable)).digest('hex');
}

// 读旧元文档（判断内容变没变）
// ⚠️ 硬规则 29：node-sdk 的 doc().get() 返回 data 可能是数组 [{...}]，不解包会恒 undefined
async function readMetaDoc(app, name) {
  try {
    const r = await app.database().collection(META_COLLECTION).doc(name).get();
    const raw = (r && r.data) || null;
    const d = Array.isArray(raw) ? (raw[0] || null) : raw;
    return d || null;
  } catch (e) { return null; }
}

// 写元文档：端上拿 fileID + 印记（ts / hash）
// ⚠️ 规则 61/164：只写纯字段，**绝不带 _id**（带 _id 会写失败或写不中）
async function writeMetaDoc(app, name, fields) {
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  await app.database().collection(META_COLLECTION).doc(name).set({
    fileID: fields.fileID,
    hash: fields.hash,
    ts: now,
    count: fields.count,
    fetchedAt: fields.fetchedAt || '',
    updatedAt: nowIso
  });
}

// 收集所有奖励的真图 URL（去重）；排除占位图（ut-placeholder = 空白占位，不如用通用图）
function collectIconUrls(sp) {
  const set = new Set();
  (sp.levels || []).forEach(l => (l.awards || []).forEach(a => {
    const u = a && a.imageUrl;
    if (!u || typeof u !== 'string') return;
    if (/ut-placeholder|placeholder/i.test(u)) return;   // 空白占位图：走通用素材更好看
    set.add(u);
  }));
  return Array.from(set);
}

// 下载 + 上云全部真图，返回 { url: 云端相对路径 }
async function uploadAwardIcons(app, sp, tmpDir) {
  const urls = collectIconUrls(sp);
  console.log('[seasonpass] 真图去重 ' + urls.length + ' 张，开始下载上云 ...');
  const PROXY = process.env.SP_ICON_PROXY || '';
  const map = {};
  let browser = null, browserCtx = null;
  const ICON_PROXY = process.env.SP_ICON_PROXY || '';

  async function ensureBrowserCtx() {
    if (browserCtx) return browserCtx;
    // 本机优先 msedge（headless Chromium 过不了 CF）；CI 只有 Playwright Chromium（CI 可过 CF）
    try {
      browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--disable-blink-features=AutomationControlled', '--no-sandbox', '--disable-dev-shm-usage'] });
    } catch (e) {
      browser = await chromium.launch({ headless: true, args: ['--disable-blink-features=AutomationControlled', '--no-sandbox', '--disable-dev-shm-usage'] });
    }
    const ctx = await browser.newContext({ userAgent: UA, locale: 'zh-CN', viewport: { width: 1280, height: 900 }, timezoneId: 'Asia/Shanghai' });
    const page = await ctx.newPage();
    let opened = false, lastTitle = '';
    for (let a = 1; a <= 4 && !opened; a++) {
      try {
        const resp = await page.goto('https://www.fut.gg/', { waitUntil: 'domcontentloaded', timeout: 60000 });
        console.log('[seasonpass] 图标通道 goto fut.gg HTTP ' + ((resp && resp.status()) || 0));
        for (let t = 0; t < 30; t++) {
          lastTitle = await page.title();
          if (!/just a moment|attention required|checking|access denied|403/i.test(lastTitle)) { opened = true; break; }
          await new Promise(r => setTimeout(r, 3000));
        }
        if (!opened) throw new Error('CF 未过：title=' + lastTitle);
      } catch (e) {
        console.warn('[seasonpass] 图标通道 goto 失败(' + a + '): ' + e.message);
        await new Promise(r => setTimeout(r, 10000));
      }
    }
    if (!opened) throw new Error('图标通道：无法打开 fut.gg（CF 未通过，title=' + lastTitle + '）');
    browserCtx = { ctx, page, sink: new dl.ImgSink(page) };
    await dl.disableCache(ctx, page);
    return browserCtx;
  }

  let ok = 0, fail = 0;
  for (const url of urls) {
    try {
      const cloudPath = await uploadOneIcon(app, url, tmpDir, ensureBrowserCtx, ICON_PROXY);
      map[url] = cloudPath;
      ok++;
      if (ok % 10 === 0) console.log('  已上传 ' + ok + '/' + urls.length);
    } catch (e) {
      fail++;
      console.warn('  ⚠️ 图标失败（该奖励将回落通用素材）: ' + url.slice(-50) + ' → ' + e.message);
    }
  }
  if (browser) { try { await browser.close(); } catch (e) {} }
  console.log('[seasonpass] 真图上云：成功 ' + ok + ' / 失败 ' + fail + '（失败项回落通用素材）');
  return map;
}

(async () => {
  let sp, labels, source;
  if (ARGS.fromHtml) {
    const html = fs.readFileSync(ARGS.fromHtml, 'utf8');
    source = 'snapshot';
    console.log('[seasonpass] 用本地 HTML 解析（测试模式）:', ARGS.fromHtml);
    sp = parseSeasonPass(html);
    labels = parseLabels(html);
  } else {
    console.log('[seasonpass] Playwright 实时抓取 fut.gg season-pass ...');
    const got = await fetchHtml();
    source = 'fut.gg-live';
    if (got.mode === 'obj') {
      sp = got.data;
      // labels 双路：DOM 文本块优先，全局 $R 兜底
      labels = parseLabels(got.labelsHtml || '');
      if (Object.keys(labels).length === 0 && got.labelsObj && Object.keys(got.labelsObj).length) {
        labels = got.labelsObj;
        console.log('[seasonpass] labels 从全局 $R 兜底取得');
      }
      console.log('[seasonpass] 抓取成功（全局 $R 对象），labels ' + Object.keys(labels).length + ' 条');
    } else {
      console.log('[seasonpass] 抓取成功（SSR HTML），字节:', got.data.length);
      sp = parseSeasonPass(got.data);
      labels = parseLabels(got.data);
    }
  }
  console.log('[seasonpass] 中文词典条目:', Object.keys(labels).length);

  // evoDetailId 映射需读线上进化库：实时模式才连云；测试模式（snapshot）用空映射，不碰线上
  let evoMap = {};
  let iconMap = {};
  let app = null;
  if (!ARGS.noUpload && source !== 'snapshot') {
    app = initCloud();
    evoMap = await loadEvoMap(app, ARGS.ver);
    console.log('[seasonpass] 进化 eaId→_id 映射:', Object.keys(evoMap).length, '条');
    // 真图上云：必须在 slim 之前拿到 iconMap（award.icon 字段依赖它）
    const tmpDir = path.join(ROOT, '.sp_icons_tmp');
    fs.mkdirSync(tmpDir, { recursive: true });
    iconMap = await uploadAwardIcons(app, sp, tmpDir);
  } else if (ARGS.evoMapFile && fs.existsSync(ARGS.evoMapFile)) {
    evoMap = JSON.parse(fs.readFileSync(ARGS.evoMapFile, 'utf8'));
    console.log('[seasonpass] 从文件载入进化映射:', Object.keys(evoMap).length, '条');
  }

  const out = slim(sp, ARGS.ver, source, labels, evoMap, iconMap);
  const freeN = out.levels.filter(l => !l.isPremium).length;
  const premN = out.levels.filter(l => l.isPremium).length;
  const awards = out.levels.flatMap(l => l.awards);
  const awardN = awards.length;
  const zhN = awards.filter(a => a.nameZh).length;
  const evoAwards = awards.filter(a => a.type === 'EVO_UNLOCK');
  console.log('[seasonpass] 解析: id=' + out.id + ' name=' + out.name + ' nameZh=' + (out.nameZh || '(无)'));
  console.log('[seasonpass] 等级: 免费' + freeN + ' / 高级' + premN + '，奖励条目 ' + awardN + '，来源 ' + source);
  console.log('[seasonpass] 中文命中: ' + zhN + '/' + awardN + '，进化奖励 ' + evoAwards.length +
    ' 条（有详情映射 ' + evoAwards.filter(a => a.evoDetailId).length + ' 条）');

  // 完整性断言
  if (!out.id || !out.startTime || !out.endTime) throw new Error('赛季元信息缺失');
  if (freeN < 1 || premN < 1) throw new Error('等级数据异常 free=' + freeN + ' prem=' + premN);

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log('[seasonpass] 本地产物:', OUT, '(' + fs.statSync(OUT).size + ' bytes)');

  if (ARGS.noUpload) { console.log('[seasonpass] --no-upload，跳过上云'); return; }
  if (source === 'snapshot') { console.log('[seasonpass] 测试模式（snapshot）禁止上云，退出'); return; }

  const app2 = app || initCloud();
  const cloudPath = 'fc' + ARGS.ver + '/data/season_pass.json';
  const buf = Buffer.from(JSON.stringify(out), 'utf8');
  const hash = contentHash(out);

  // ── meta 印记发布（2026-12-10 新增）────────────────────────────────────
  //   端上 utils/seasonPass.js 走 cloudJson.fetchObject('season_pass', {fresh:true})：
  //   每次只读这份小元文档拿「印记」，印记变了才下载 JSON ⇒ 新赛季数据一发布，
  //   用户下次打开 app 即最新（不再依赖当天缓存 / CDN 200 / _rcb 三个老坑）。
  // ⚠️ 内容 hash 未变 ⇒ 直接跳过（幂等）：换季窗口重复跑不会脏写，端上也不会白下 53KB。
  const prevMeta = await readMetaDoc(app2, 'season_pass');
  if (prevMeta && prevMeta.hash === hash) {
    console.log('[seasonpass] 内容未变化（hash=' + hash.slice(0, 8) + '）⇒ 跳过发布（幂等）');
    return;
  }

  // ⚠️ 哈希命名（规则 99）：内容变 = 换文件名 = 绕开「同路径覆写读回旧内容」缓存坑。
  //   本项目在本赛季身上已经踩过一次：固定路径覆盖后 downloadFile 拿到旧数据。
  const hashPath = 'fc' + ARGS.ver + '/data/season_pass/' + hash.slice(0, 12) + '.json';
  const up = await uploadWithRetry(app2, hashPath, buf);
  console.log('[seasonpass] 已上云:', hashPath);
  try {
    const rb = JSON.parse(up.rbBuf.toString('utf8'));
    if (rb.id !== out.id || rb.levels.length !== out.levels.length) throw new Error('回读内容不符');
    console.log('[seasonpass] ✅ 回读校验通过：id=' + rb.id + ' levels=' + rb.levels.length);
  } catch (e) { console.error('[seasonpass] ❌ 回读校验失败:', e.message); process.exit(7); }

  // 兼容镜像：老的固定路径（HTTPS 兜底通道读它，端上带 _rcb 破 CDN 缓存）
  try {
    await uploadWithRetry(app2, cloudPath, buf);
    console.log('[seasonpass] 已镜像到兼容路径:', cloudPath);
  } catch (e) {
    console.warn('[seasonpass] ⚠️ 兼容路径镜像失败（不影响印记主通道）:', e.message);
  }

  // 写元文档：端上拿 fileID + 印记（ts / hash）
  await writeMetaDoc(app2, 'season_pass', {
    fileID: up.fileID, hash: hash, count: out.levels.length, fetchedAt: out.fetchedAt || ''
  });
  console.log('[seasonpass] 已写元文档', META_COLLECTION + '/season_pass', 'hash=' + hash.slice(0, 8));

  // 清理上一版哈希文件（防孤儿；失败不影响本次）
  if (prevMeta && prevMeta.fileID && prevMeta.fileID !== up.fileID) {
    try {
      await app2.deleteFile({ fileList: [prevMeta.fileID] });
      console.log('[seasonpass] 已清理旧哈希文件');
    } catch (e) { console.log('[seasonpass] ⚠️ 清理旧文件失败（不影响本次）:', e.message); }
  }
})().catch(e => { console.error('[seasonpass] FATAL:', e.stack || e.message); process.exit(1); });
