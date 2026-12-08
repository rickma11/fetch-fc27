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
const dotenv = require('dotenv');
const { chromium } = require('playwright');
const cloudbase = require('@cloudbase/node-sdk');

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

// ---- 精简：原始 award → 端上字段 ----
// 中文名口径（fut.gg 中文页内嵌 labels）：
//   ITEM      → itemBase.{item.eaId}，商品名后缀「巨型海报/球场主题」等页面上由 nameZh + 类型拼，端上按 evoName/type 处理
//   PACK      → pack.{pack.eaId}（如 pack.1031 → 2 名 84+ 黄金球员组合包）
//   PLAYER    → playerBase.{playerItem.eaId}，取不到则留空（球员名端上有中文真源兜底）
//   EVO       → evolution.{evoId}（如 evolution.2922 → 重量级终结者 [SP 7]）
//   COINS/XP  → 数值型，nameZh 用「金币/赛季积分」固定中文
function slimAward(a, labels, evoMap) {
  const o = {
    id: a.id, type: a.type, name: a.name || '', count: a.count || 1,
    imageUrl: a.imageUrl || null, nameZh: null
  };
  const nd = a.nameData && a.nameData.params;
  switch (a.type) {
    case 'ITEM': {
      const eid = (a.item && a.item.eaId) || null;
      o.itemEaId = eid;
      // 球员挑选包用 item.{eaId}（如 84+ 黄金球员挑选（5 选 2）），Tifo/装饰品用 itemBase.{eaId}
      o.nameZh = zhOf(labels, 'item.' + eid) || zhOf(labels, 'itemBase.' + eid);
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
      break;
    case 'XP':
      o.xpAward = a.xp || (nd && nd.amount) || null;
      o.nameZh = (o.xpAward != null ? o.xpAward.toLocaleString('en-US') + ' 赛季积分' : null);
      break;
  }
  return o;
}
function slim(sp, ver, source, labels, evoMap) {
  const levels = (sp.levels || []).map(l => ({
    level: l.level, xp: l.xp, isPremium: l.isPremium === true || l.isPremium === 1,
    awards: (l.awards || []).map(a => slimAward(a, labels, evoMap))
  }));
  return {
    ver, id: sp.id, name: sp.name || '',
    nameZh: zhOf(labels, 'objectiveCampaign.' + sp.id),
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
  if (!ARGS.noUpload && source !== 'snapshot') {
    evoMap = await loadEvoMap(initCloud(), ARGS.ver);
    console.log('[seasonpass] 进化 eaId→_id 映射:', Object.keys(evoMap).length, '条');
  } else if (ARGS.evoMapFile && fs.existsSync(ARGS.evoMapFile)) {
    evoMap = JSON.parse(fs.readFileSync(ARGS.evoMapFile, 'utf8'));
    console.log('[seasonpass] 从文件载入进化映射:', Object.keys(evoMap).length, '条');
  }

  const out = slim(sp, ARGS.ver, source, labels, evoMap);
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

  const app = initCloud();
  const cloudPath = 'fc' + ARGS.ver + '/data/season_pass.json';
  const buf = Buffer.from(JSON.stringify(out), 'utf8');
  const up = await uploadWithRetry(app, cloudPath, buf);
  console.log('[seasonpass] 已上云:', cloudPath);
  try {
    const rb = JSON.parse(up.rbBuf.toString('utf8'));
    if (rb.id !== out.id || rb.levels.length !== out.levels.length) throw new Error('回读内容不符');
    console.log('[seasonpass] ✅ 回读校验通过：id=' + rb.id + ' levels=' + rb.levels.length);
  } catch (e) { console.error('[seasonpass] ❌ 回读校验失败:', e.message); process.exit(7); }
})().catch(e => { console.error('[seasonpass] FATAL:', e.stack || e.message); process.exit(1); });
