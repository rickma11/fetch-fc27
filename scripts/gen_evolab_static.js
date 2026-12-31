// gen_evolab_static.js — Evo Lab（进化模拟）静态数据发布（2026-12-22 P0 / 2026-12-23 全量分层）
//
// 目的：把「进化定义 + 可模拟球员」打成静态 JSON 传云存储，端上
//   utils/cloudJson#fetchObject('evolab') 按日缓存直读 —— 零云函数调用。
//
// 数据源（真源＝云库，规则 142）：
//   · evolutions_fc{ver}  全量 → 过滤过期/无候选/装饰（只留 Excellence）+ 裁剪 requirements
//   · players_fc{ver}     **全量**（不限 OVR），一次快照切 hi / lo 两档，共享同一 stamp
//   · details_fc{ver}     34 个 attribute* 子属性 + face 六维（无属性的球员无法模拟，剔除）
//
// 输出（publishObject）：
//   fc{ver}/data/evolab/evolab.<hash8>.json + meta_fc{ver}/evolab 元文档（根）
//   · hi 档（OVR >= MIN_OVR）：evolab_p0..p3（固定 4 片，保留 stamp，旧版小程序兼容）
//   · lo 档（OVR < MIN_OVR）：evolab_l0..lN（按 ≤0.9MB 动态切，不带 stamp，按内容 hash 增量跳过）
//   · 根增加 tiers / loShards / loBounds / shardHashes / hiCount / loCount / totalPlayerCount；
//     保留 minOvr / playerCount(=hi 人数) / stamp / shards(=hi 4 片) 旧口径。
//   增量：shouldPublish 读 meta_fc{ver}/<name>.hash 与本次 md5 前 8 位比对，相同则整片跳过。
//
// 用法：node scripts/gen_evolab_static.js [ver] [--no-upload] [--force]
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { resolve } = require('./tcb_env');
const cloudbase = require('@cloudbase/node-sdk');
const { publishObject } = require('./gen_static_lists.js');
const pf = require('./positionsFutgg.js');
const evoCatalog = require('./evo_rarity_catalog.js');

const ROOT = path.resolve(__dirname, '..');
const VER = Number((process.argv[2] && /^\d+$/.test(process.argv[2])) ? process.argv[2] : (process.env.FC_VER || 27));
const NO_UPLOAD = process.argv.indexOf('--no-upload') >= 0;

// 🔴 阈值单常量：hi 档下限；lo 档 = 全部低于此值的球员（端上从静态 JSON 的 minOvr 读）
const MIN_OVR = 75;
// 27 列行序（与端上 pkg-evolab/utils/engine.js 一致）
const P_EA = 0, P_OVR = 3;
// 增长守卫（单片逼近 wx.storage 单 key 1MB / 云存储 2M 上传红线前告警）
const SIZE_WARN_BYTES = 1.8 * 1024 * 1024;
const COUNT_WARN = 6500;
// 独立 workflow 守卫（2026-12-22）：workflow_run 在主线 success 后触发，但主线 images-only /
// 空跑也 success 却不落库 → 用 get_evolutions.fetchedAt 判断是否本轮真落库（≤6h 才发布）。
const FRESHNESS_HOURS = 6;
const FORCE = process.argv.indexOf('--force') >= 0;
// 看门狗：单次 publishObject 卡死时快速失败（2026-12-22 曾卡 62min），不拖垮整条流水线。
const PUBLISH_TIMEOUT_MS = 120000;
// 🔴 载荷分片（2026-12-22 P1 / 2026-12-23 分层）：
//   hi 固定 4 片（evolab_p0..p3，保留 stamp，兼容旧版小程序，落端上日缓存）
//   lo 按 ≤0.9MB 动态切（evolab_l0..lN，不带 stamp，端上仅内存、不写 storage）
const SHARD_COUNT = 4;
const SHARD_WARN_BYTES = 0.9 * 1024 * 1024;
const LO_SHARD_BYTES = 0.9 * 1024 * 1024;

// 需要下发的 requirements 键（matcher 真正消费的）；其余展示型键丢弃
const KEEP_REQ = new Set([
  'positions', 'excludedPositions', 'positionsSearchMode', 'onlySearchMainPosition',
  'minNumberOfPositions', 'maxNumberOfPositions', 'totalNumberOfPositions',
  'minOverall', 'maxOverall',
  'rarities', 'excludedRarities',
  'nations', 'excludedNations', 'leagues', 'excludedLeagues',
  'leagueNationForcedIds', 'leagueNationSearchMode',
  'clubs', 'excludedClubs',
  'skillMoves', 'excludedSkillMoves', 'minSkillMoves', 'maxSkillMoves',
  'weakFoot', 'excludedWeakFoot', 'minWeakFoot', 'maxWeakFoot',
  'genders', 'isRealFace',
  'playstyles', 'excludedPlaystyles', 'playstylesPlus', 'excludedPlaystylesPlus',
  'playstylesSearchMode', 'onlySearchPlaystylesPlus',
  'minPlaystyles', 'maxPlaystyles', 'minPlaystylesPlus', 'maxPlaystylesPlus',
  'rolesPlus', 'rolesPlusPlus', 'excludedRolesPlus', 'excludedRolesPlusPlus',
  'minRolesPlus', 'maxRolesPlus', 'minRolesPlusPlus', 'maxRolesPlusPlus',
  'minGradingScore', 'maxGradingScore',
  'basePlayerEaIds', 'excludedBasePlayerEaIds', 'eaIds', 'excludedEaIds', 'forcedEaIds',
  'isSbc', 'isObjective', 'isSeasonPass',
  'minHeight', 'maxHeight', 'minWeight', 'maxWeight', 'showHolographics',
  'minAge', 'maxAge', 'minBirthDate', 'maxBirthDate',
  'minFacePace', 'maxFacePace',
  'accelerateTypes', 'excludedAccelerateTypes', 'strongFoot',
  'onlyHolographics', 'holographicTypes'
]);
const RE_ATTR = /^((min|max)?Attribute[A-Z][a-z]+)$/;
const BOOL_KEYS = /^(onlySearchMainPosition|onlySearchPlaystylesPlus|onlyHolographics)$/;
const UNKNOWN_REQ = {};   // 未知 requirement 键 → 次数（CI 日志告警用）

function trimReq(req) {
  const out = {};
  Object.keys(req || {}).forEach(k => {
    const v = req[k];
    if (v == null) return;
    if (v === false && !BOOL_KEYS.test(k)) return;
    if (v === true && !BOOL_KEYS.test(k)) return;
    if (Array.isArray(v) && !v.length) return;
    if (!KEEP_REQ.has(k) && !RE_ATTR.test(k)) { UNKNOWN_REQ[k] = (UNKNOWN_REQ[k] || 0) + 1; return; }
    out[k] = v;
  });
  // 搜索模式/开关只有非默认值才下发
  if (out.positionsSearchMode === 'OR') delete out.positionsSearchMode;
  if (out.playstylesSearchMode === 'OR') delete out.playstylesSearchMode;
  if (out.leagueNationSearchMode === 'AND') delete out.leagueNationSearchMode;
  if (out.onlySearchMainPosition === false) delete out.onlySearchMainPosition;
  if (out.onlySearchPlaystylesPlus === false) delete out.onlySearchPlaystylesPlus;
  if (out.onlyHolographics === false) delete out.onlyHolographics;
  return out;
}

// 进化分类（对齐 fut.gg：进化 / 训练营 / 奖励 / 角色 / 外观）
// 2026-12-26：移除「名称/描述含 pathway」与「hasUpgradeChoices」→ reward 两条规则
//   （冰封后防线 I/II 等路线/多分支进化被误归「奖励」；主站 gen_daily_content.js 与端上
//    evolutionText.js#SOURCE_LABEL 均把这类归「路线进化」⇒ 归「进化」页签）。
//   这两类不再被 intercept，落到底部默认 'evo'；仍保留 objectiveGroupName / isRewardEvolution /
//   [SP n] 名称 / tokenCost / eventTokenId 等真正的奖励判定。
function catOf(e) {
  if (e.isCosmeticEvolution === true || e.doesNotUpgradePlayer === true) return 'cosmetic';
  if (Number(e.totalTrainingTime || 0) > 0) return 'camp';
  if (e.roleOnly === true) return 'role';
  const n = String(e.name || '');
  if (e.categorySlug === 'playstyle-lab') return 'evo';
  if (/\[SP\+?\s*\d*\]/i.test(n)) return 'reward';
  if (e.objectiveGroupName || e.isRewardEvolution === true) return 'reward';
  if ((e.levels || []).length && e.levels.every(L => (L.upgrades || []).length && L.upgrades.every(u => String(u.upgrade).startsWith('role_plus')))) return 'role';
  if (Number(e.tokenCost || 0) > 0 || e.eventTokenId != null) return 'reward';
  return 'evo';
}

function upgArr(ups) {
  return (ups || []).map(u => [String(u.upgrade), (u.value == null ? null : u.value), (u.maxValue == null ? null : u.maxValue)]);
}
function intOr(v, d) { const n = Number(v); return (isFinite(n) && n > 0) ? n : d; }

async function fetchEvolutions(db) {
  const out = [];
  for (let skip = 0; skip < 600; skip += 100) {
    const r = await db.collection('evolutions_fc' + VER).orderBy('id', 'asc').skip(skip).limit(100).get();
    if (!r.data.length) break;
    out.push.apply(out, r.data);
  }
  return out;
}

async function fetchPlayers(db) {
  const out = [];
  for (let skip = 0; skip < 25000; skip += 500) {
    const r = await db.collection('players_fc' + VER)
      .field({
        eaId: true, commonName: true, overall: true, position: true, alternativePositionIds: true,
        rarity: true, playstyles: true, playstylesPlus: true, rolesPlus: true, rolesPlusPlus: true,
        skillMoves: true, weakFoot: true, gender: true, isRealFace: true, sbcPoints: true,
        cardSource: true, isSbc: true, isObjective: true, isSeasonPass: true,
        'nation.id': true, 'league.id': true, 'club.id': true,
        accelerateType: true, height: true, dateOfBirth: true, foot: true
      })
      .skip(skip).limit(500).get();
    if (!r.data.length) break;
    out.push.apply(out, r.data);
  }
  return out;
}

async function fetchDetails(db, eaIds) {
  const map = {};
  for (let i = 0; i < eaIds.length; i += 300) {
    const batch = eaIds.slice(i, i + 300);
    const r = await db.collection('details_fc' + VER).where({ eaId: db.command.in(batch) })
      .field({ eaId: true, attributes: true, facePace: true, faceShooting: true, facePassing: true, faceDribbling: true, faceDefending: true, facePhysicality: true })
      .limit(1000).get();
    r.data.forEach(d => { map[d.eaId] = d; });
  }
  return map;
}

// 中文名（仓库内真源；缺失时退回英文名，不阻断）
function loadZhNames() {
  const out = {};
  try {
    const j = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/player_names_zh.json'), 'utf8'));
    Object.keys(j).forEach(k => { if (k !== '_meta' && j[k] && j[k].zh) out[k] = j[k].zh; });
  } catch (e) { console.log('玩家中文名读取失败（不影响导出）:', e.message); }
  return out;
}

// 纯换卡面的 cosmetic 进化（升级项含 rarity_id）放行进模拟，让「位置卓越」等可换卡面；
// 纯装饰（Golden Stars / Pink Fire 等 cosmetic 不含 rarity_id）仍隐藏。
function hasRarityUpgrade(e) {
  const ups = (list) => (list || []).some(u => u && u.upgrade === 'rarity_id');
  return (e.levels || []).some(L =>
    ups(L.upgrades) || ups(L.totalUpgrades) ||
    (L.upgradeOptions || []).some(o => ups(o.upgrades)));
}

// 进化数据：evolutions_fc{ver} → 端上可消费的投影（字段与 docs/43 §3 一致）
function buildEvos(evoRaw) {
  const valid = evoRaw.filter(e => e.isStale !== true && e.isExpired !== true
    && !(typeof e.numberOfPlayers === 'number' && e.numberOfPlayers === 0))
    .filter(e => catOf(e) !== 'cosmetic' || /excellence/i.test(String(e.name || '')) || hasRarityUpgrade(e));
  // P-1：fut.gg requirements.rarities 的 id 就是球员表 rarity.eaId；
  // 但 66(Future Stars Academy) / 137(Winter Wildcards Evolution) 是「进化稀有度」标签，球员表无对应字段 ⇒ 放行该约束
  const UNMAPPABLE_RARITY = new Set([66, 137]);
  return valid.map(e => {
    const levels = (e.levels || []).map(L => [
      upgArr(L.upgrades),
      (L.upgradeOptions || []).map(o => upgArr(o.upgrades))
    ]);
    const req = trimReq(e.requirements);
    const rarities = Array.isArray(req.rarities) ? req.rarities : [];
    const rTxt = (e.requirementsText || []).find(t => t && t.label === 'Rarity');
    const tAt = e.createdAt ? Date.parse(e.createdAt) : 0;
    return {
      id: e.id, n: e.name || '', c: catOf(e),
      t: Number.isFinite(tAt) ? tAt : 0,
      lv: levels,
      req: req,
      fut: (typeof e.numberOfPlayers === 'number') ? e.numberOfPlayers : null,
      rep: intOr(e.repeatabilityCount, 1),
      rn: (rTxt && rTxt.value) || '',
      sr: rarities.some(id => UNMAPPABLE_RARITY.has(Number(id))) ? 1 : 0,
      // 花费三项（任一 > 0 即付费；端上文案同 utils/evolutions.js#costOf）
      cost: [Number(e.coinsCost) || 0, Number(e.pointsCost) || 0, Number(e.tokenCost) || 0]
    };
  });
}

// 可模拟球员行（列序固定，与端上引擎常量一一对应；改列序必须同步改端上）
function buildPlayers(players, detMap, nameZh) {
  const POS_NAMES = Object.keys(pf.POS_UNIQUE_TO_NAME).map(k => pf.POS_UNIQUE_TO_NAME[k]);
  const posIdx = {};
  POS_NAMES.forEach((n, i) => { posIdx[n] = i; });
  const CARD_SRC = { SBC: 1, OBJECTIVE: 2, SEASON_PASS: 3 };

  let ATTR_KEYS = null;
  for (const p of players) {
    const d = detMap[p.eaId];
    if (d && d.attributes) { ATTR_KEYS = Object.keys(d.attributes).filter(k => /^attribute[A-Z]/.test(k)).sort(); break; }
  }
  if (!ATTR_KEYS) throw new Error('未从 details 推导出属性键');

  const rows = [];
  players.forEach(p => {
    const d = detMap[p.eaId];
    if (!d || !d.attributes) return;   // 无子属性无法模拟
    const attrs = ATTR_KEYS.map(k => (typeof d.attributes[k] === 'number') ? d.attributes[k] : 0);
    const face = [d.facePace, d.faceShooting, d.facePassing, d.faceDribbling, d.faceDefending, d.facePhysicality]
      .map(v => (typeof v === 'number') ? v : -1);
    const rar = p.rarity || {};
    rows.push([
      p.eaId,
      p.commonName || '',
      nameZh[p.commonName || ''] || '',
      p.overall,
      posIdx[String(p.position || '').toUpperCase()] != null ? posIdx[String(p.position || '').toUpperCase()] : -1,
      (p.alternativePositionIds || []),
      rar.name || '',
      p.playstyles || [],
      p.playstylesPlus || [],
      p.rolesPlus || [],
      p.rolesPlusPlus || [],
      (typeof p.skillMoves === 'number') ? p.skillMoves : 0,
      (typeof p.weakFoot === 'number') ? p.weakFoot : 0,
      (p.gender == null ? 0 : p.gender),
      p.isRealFace ? 1 : 0,
      (typeof p.sbcPoints === 'number') ? p.sbcPoints : 0,
      CARD_SRC[p.cardSource] || 0,
      p.accelerateType || '',
      (p.nation && typeof p.nation.id === 'number') ? p.nation.id : -1,
      (p.league && typeof p.league.id === 'number') ? p.league.id : -1,
      (p.club && typeof p.club.id === 'number') ? p.club.id : -1,
      (rar.eaId == null ? -1 : rar.eaId),
      (typeof p.height === 'number') ? p.height : 0,
      p.dateOfBirth || '',
      p.foot || '',
      attrs,
      face
    ]);
  });
  return { ATTR_KEYS, POS_NAMES, rows };
}

// 与 publishObject 内部 hash8 同口径（md5 前 8 位）
function hash8Of(obj) {
  return crypto.createHash('md5').update(Buffer.from(JSON.stringify(obj))).digest('hex').slice(0, 8);
}

// 按 OVR 分 hi / lo；lo 按 eaId 升序，供端上二分 loBounds 定位唯一片
function splitTiers(rows, minOvr) {
  const hiRows = [], loRows = [];
  rows.forEach(r => { (Number(r[P_OVR]) >= minOvr ? hiRows : loRows).push(r); });
  loRows.sort((a, b) => Number(a[P_EA]) - Number(b[P_EA]));
  return { hiRows, loRows };
}

// lo 按字节上限顺序切；返回每片首行 eaId 作为边界数组
// 预留对象包装字节（{v,li,count,rows}），确保最终 JSON.stringify(obj) ≤ maxBytes
function sliceLoShards(loRows, maxBytes) {
  const WRAP = Buffer.byteLength(JSON.stringify({ v: 1, li: 999, count: 99999, rows: [] }));
  const limit = maxBytes - WRAP;
  const shards = [], bounds = [];
  let cur = [], bytes = 0;
  function flush() {
    if (!cur.length) return;
    shards.push({ rows: cur, bytes: bytes });
    bounds.push(cur[0][P_EA]);
    cur = []; bytes = 0;
  }
  loRows.forEach(r => {
    const b = Buffer.byteLength(JSON.stringify(r));
    // 数组内每行还有 1B 逗号分隔符
    if (cur.length && bytes + b + cur.length + 1 > limit) flush();
    cur.push(r); bytes += b;
  });
  flush();
  return { shards, bounds };
}

// 组装根 + 全部分片（纯函数，供单测）
function assemble(rows, EVOS, ATTR_KEYS, POS_NAMES, stamp) {
  const { hiRows, loRows } = splitTiers(rows, MIN_OVR);
  const hiNames = [], hiObjs = [];
  const per = Math.ceil(hiRows.length / SHARD_COUNT);
  for (let i = 0; i < SHARD_COUNT; i++) {
    const slice = hiRows.slice(i * per, (i + 1) * per);
    const name = 'evolab_p' + i;
    hiNames.push(name);
    hiObjs.push({ name: name, obj: { v: 1, generatedAt: stamp, stamp: stamp, si: i, count: slice.length, rows: slice } });
  }
  const lo = sliceLoShards(loRows, LO_SHARD_BYTES);
  const loNames = lo.shards.map((_, i) => 'evolab_l' + i);
  const loObjs = lo.shards.map((s, i) => ({
    name: loNames[i], obj: { v: 1, li: i, count: s.rows.length, rows: s.rows }
  }));
  const allShards = hiObjs.concat(loObjs);
  const shardHashes = {};
  allShards.forEach(x => { shardHashes[x.name] = hash8Of(x.obj); });
  const root = {
    v: 1,
    generatedAt: stamp,
    stamp: stamp,
    minOvr: MIN_OVR,
    playerCount: hiRows.length,
    attrKeys: ATTR_KEYS,
    posNames: POS_NAMES,
    shards: hiNames,
    shardCount: SHARD_COUNT,
    tiers: {
      hi: { minOvr: MIN_OVR, count: hiRows.length, shards: hiNames },
      lo: { maxOvr: MIN_OVR - 1, count: loRows.length, shards: loNames }
    },
    loShards: loNames,
    loBounds: lo.bounds,
    shardHashes: shardHashes,
    hiCount: hiRows.length,
    loCount: loRows.length,
    totalPlayerCount: rows.length,
    evos: EVOS
  };
  return { root: root, shardObjs: allShards, hiRows: hiRows, loRows: loRows };
}

// 动态进化稀有度字典：活跃进化用到的 rarity_id ∩ fut.gg /evolutions/ 目录 → 发布 evolab_rarity。
// 端上拉取后直接补底图/配色/名称，以后新增稀有度零改码、零发版；目录缺失只跳过，不影响主载荷。
function rarityIdsOf(evos) {
  const ids = new Set();
  (evos || []).forEach(function (e) {
    (e.lv || []).forEach(function (lv) {
      const scan = function (ups) {
        (ups || []).forEach(function (u) { if (u && u[0] === 'rarity_id' && u[1] != null) ids.add(Number(u[1])); });
      };
      scan(lv[0]);
      (lv[1] || []).forEach(scan);
    });
  });
  return ids;
}

async function publishEvoRarity(app, evos) {
  let cat = {};
  try {
    cat = JSON.parse(fs.readFileSync(path.join(ROOT, 'cloud-data', 'fc' + VER, 'evo_rarity_catalog.json'), 'utf8'));
  } catch (e) {
    console.log('[evolab_rarity] 无进化稀有度目录，跳过发布：' + e.message);
    return {};
  }
  const map = evoCatalog.buildCatalogMap(cat, rarityIdsOf(evos));
  const obj = { v: 1, map: map };
  if (NO_UPLOAD) {
    const outFile = path.join(ROOT, 'cloud-data', 'evolab_rarity.local.json');
    try {
      fs.writeFileSync(outFile, JSON.stringify(obj));
      console.log('[evolab_rarity] 本地快照 → ' + outFile + '（' + Object.keys(map).length + ' 档）');
    } catch (e) { console.log('⚠️ 本地稀有度字典写入失败: ' + e.message); }
    return map;
  }
  await shouldPublish(app, 'evolab_rarity', obj);
  console.log('[evolab_rarity] 动态字典 ' + Object.keys(map).length + ' 档：' + Object.keys(map).join(', '));
  return map;
}

// 新鲜度守卫：本轮主线真落库（get_evolutions.fetchedAt ≤6h）才发；空跑/手补旧数据需 --force。
// 注意：--no-upload 本地干跑不查（只校验数据），workflow_dispatch 正常跑也走守卫。
async function guardFreshness(db) {
  if (NO_UPLOAD || FORCE) {
    console.log('[evolab] 守卫跳过（--no-upload 或 --force）');
    return;
  }
  let fa = '';
  try {
    const r = await db.collection('meta_fc27').doc('get_evolutions').get();
    const raw = (r && r.data) || null;
    const m = Array.isArray(raw) ? (raw[0] || null) : raw;
    fa = (m && m.fetchedAt) || '';
  } catch (e) { console.log('[evolab] 守卫读 meta 失败（保守放行）: ' + e.message); return; }
  const ageH = fa ? (Date.now() - Date.parse(fa)) / 3600000 : Infinity;
  if (!isFinite(ageH) || ageH > FRESHNESS_HOURS) {
    console.log('[evolab] ⏭️ 跳过发布：get_evolutions.fetchedAt=' + (fa || '缺失') +
      '（距今 ' + (isFinite(ageH) ? ageH.toFixed(1) + 'h' : '未知') + ' > ' + FRESHNESS_HOURS + 'h），主线疑似空跑未落库。' +
      '如需强制发布旧数据用 --force。');
    process.exit(0);
  }
  console.log('[evolab] 守卫通过：数据距今 ' + ageH.toFixed(1) + 'h');
}

// 看门狗：超时后 reject，由 main 的 catch 统一 process.exit(1) → job 失败 → 告警步触发。
function withTimeout(p, ms, label) {
  let timer;
  return Promise.race([
    p,
    new Promise(function (_, rej) { timer = setTimeout(function () { rej(new Error(label + ' 超时 ' + (ms / 1000) + 's（看门狗）')); }, ms); })
  ]).then(function (v) { clearTimeout(timer); return v; }, function (e) { clearTimeout(timer); throw e; });
}

// 增量发布：meta_fc{ver}/<name>.hash 与本次内容 hash 相同则整片跳过
async function shouldPublish(app, name, obj) {
  const h = hash8Of(obj);
  try {
    const r = await app.database().collection('meta_fc' + VER).doc(name).get();
    const raw = (r && r.data) || null;
    const m = Array.isArray(raw) ? (raw[0] || null) : raw;
    if (m && m.hash === h) {
      console.log('[' + name + '] ⏭️ 内容未变（hash=' + h + '），跳过上传');
      return false;
    }
  } catch (e) { /* 首轮无元文档 */ }
  await withTimeout(publishObject(app, name, obj), PUBLISH_TIMEOUT_MS, '发布 ' + name);
  return true;
}

async function main() {
  const cfg = resolve();
  if (cfg.missing.length) { console.error(cfg.hint); process.exit(1); }
  const app = cloudbase.init({ env: cfg.ENV_ID, secretId: cfg.SECRET_ID, secretKey: cfg.SECRET_KEY, timeout: 180000 });
  const db = app.database();
  await guardFreshness(db);

  const evoRaw = await fetchEvolutions(db);
  const EVOS = buildEvos(evoRaw);
  const catCount = {};
  EVOS.forEach(e => { catCount[e.c] = (catCount[e.c] || 0) + 1; });
  console.log('[evolab] 进化 ' + EVOS.length + ' 条（源 ' + evoRaw.length + '），分类 ' + JSON.stringify(catCount));

  const players = await fetchPlayers(db);
  const detMap = await fetchDetails(db, players.map(p => p.eaId));
  const nameZh = loadZhNames();
  const { ATTR_KEYS, POS_NAMES, rows } = buildPlayers(players, detMap, nameZh);
  console.log('[evolab] 球员源 ' + players.length + ' 人 → 可模拟 ' + rows.length + ' 人（全量，属性 ' + ATTR_KEYS.length + ' 项）');

  const unknownKeys = Object.keys(UNKNOWN_REQ);
  if (unknownKeys.length) {
    // 与生产匹配器 gen_evo_eligible.js 同口径：未实现键保守放行（两端都忽略 ⇒ 不会漂移，仅记录）
    console.log('ℹ️ 未在 KEEP_REQ 的 requirements 键（按两端同口径忽略）：' + unknownKeys.map(k => k + '×' + UNKNOWN_REQ[k]).join(', '));
  }

  const stamp = new Date().toISOString();
  const { root, shardObjs, hiRows, loRows } = assemble(rows, EVOS, ATTR_KEYS, POS_NAMES, stamp);
  const rootBytes = Buffer.byteLength(JSON.stringify(root));
  const shardBytes = shardObjs.map(x => Buffer.byteLength(JSON.stringify(x.obj)));
  const totalBytes = rootBytes + shardBytes.reduce((a, b) => a + b, 0);
  console.log('[evolab] 根对象 ' + (rootBytes / 1024).toFixed(0) + ' KB（evos ' + EVOS.length + '），hi ' + hiRows.length +
    ' 人 / lo ' + loRows.length + ' 人，分片 ' + shardObjs.map((x, i) => x.name + '=' + (shardBytes[i] / 1024).toFixed(0) + 'KB/' + x.obj.count + '人').join(', ') +
    ' → 合计 ' + (totalBytes / 1024 / 1024).toFixed(2) + ' MB（players ' + rows.length + ' 人）');
  if (rootBytes > SHARD_WARN_BYTES) {
    console.log('⚠️ 根对象体积告警：' + (rootBytes / 1024).toFixed(0) + 'KB 已超 ' + (SHARD_WARN_BYTES / 1024).toFixed(0) + 'KB（wx.storage 单 key 1MB 上限）');
  }
  shardBytes.forEach((b, i) => {
    if (b > SHARD_WARN_BYTES) {
      console.log('⚠️ 分片体积告警：' + shardObjs[i].name + ' = ' + (b / 1024).toFixed(0) + 'KB 已超 ' + (SHARD_WARN_BYTES / 1024).toFixed(0) + 'KB（接近 wx.storage 单 key 1MB 上限）');
    }
    if (b > SIZE_WARN_BYTES) {
      console.log('⚠️ 上传红线告警：' + shardObjs[i].name + ' 已超 ' + (SIZE_WARN_BYTES / 1024 / 1024).toFixed(1) + 'MB');
    }
  });
  if (hiRows.length > COUNT_WARN) {
    console.log('⚠️ hi 人数告警：' + hiRows.length + ' 人已超 ' + COUNT_WARN + ' —— 端上首屏分片数需重新评估');
  }

  if (NO_UPLOAD) {
    // 本地干跑同时落一份「单对象」快照供端上离线单测（evolab_*_test.js）使用，避免依赖云上旧快照
    try {
      const outFile = path.join(ROOT, 'cloud-data', 'evolab.local.json');
      fs.mkdirSync(path.dirname(outFile), { recursive: true });
      // 只写 hi 档：端上离线单测/离线比对基线均按 OVR>=MIN_OVR 口径，lo 档仅上云端
      fs.writeFileSync(outFile, JSON.stringify(Object.assign({}, root, { players: hiRows })));
      console.log('[evolab] 本地快照 → ' + outFile);
    } catch (e) { console.log('⚠️ 本地快照写入失败（不影响校验）: ' + e.message); }
    await publishEvoRarity(null, EVOS);
    console.log('[evolab] --no-upload：跳过上传（上面即校验结果）');
    return;
  }
  // 先发所有分片（lo 走内容 hash 增量跳过，hi 每日 stamp 变照旧重传），最后发根对象完成原子切换；
  // publishObject 各自复用上传重试 + 回读校验 + 元文档 + 清理旧文件。
  for (let i = 0; i < shardObjs.length; i++) {
    await shouldPublish(app, shardObjs[i].name, shardObjs[i].obj);
  }
  await publishEvoRarity(app, EVOS);
  await shouldPublish(app, 'evolab', root);
  console.log('✅ gen_evolab_static 完成（根 1 + 分片 ' + shardObjs.length + '：hi ' + SHARD_COUNT + ' + lo ' + root.loShards.length + '）');
}

if (require.main === module) {
  main().then(() => process.exit(0)).catch(e => { console.error('ERR', e && (e.stack || e.message)); process.exit(1); });
}

module.exports = { buildEvos, buildPlayers, trimReq, catOf, MIN_OVR, KEEP_REQ, P_EA, P_OVR, SHARD_COUNT, LO_SHARD_BYTES, hash8Of, splitTiers, sliceLoShards, assemble, rarityIdsOf, publishEvoRarity };
