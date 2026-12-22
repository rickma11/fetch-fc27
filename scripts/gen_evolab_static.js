// gen_evolab_static.js — Evo Lab（进化模拟）静态数据发布（2026-12-22，P0）
//
// 目的：把「进化定义 + 可模拟球员」打成一个静态 JSON 对象传云存储，端上
//   utils/cloudJson#fetchObject('evolab') 按日缓存直读 —— 零云函数调用（对齐 coach_mbti / community_score 范式）。
//
// 数据源（真源＝云库，规则 142）：
//   · evolutions_fc{ver}  全量 → 过滤过期/无候选/装饰（只留 Excellence）+ 裁剪 requirements
//   · players_fc{ver}     overall >= MIN_OVR 全量重算（**不是增量**：新卡达标当天自动进名单）
//   · details_fc{ver}     34 个 attribute* 子属性 + face 六维（无属性的球员无法模拟，剔除）
//
// 输出（publishObject）：
//   fc{ver}/data/evolab/evolab.<hash8>.json + meta_fc{ver}/evolab 元文档
//   载荷：{ v, generatedAt, minOvr, playerCount, attrKeys, posNames, evos[], players[] }
//   —— **minOvr / playerCount 是端上界面规则说明文案的唯一来源**（端上不硬编码阈值）。
//   —— 进化中文名不在此产出：端上走 utils/evolutions.js#evolutionNameZh（Gitee 词典，热更新）。
//   —— 比赛风格 / 角色字典不在此产出：端上已有 data/playstyles.js / roles.js / roleNames.js。
//
// 增长守卫：人数/体积超阈值时打 ⚠️ 告警（不阻断发布），提示该上调 MIN_OVR 了（见 docs/43 §3.1）。
//
// 用法：node scripts/gen_evolab_static.js [ver] [--no-upload]
'use strict';

const fs = require('fs');
const path = require('path');
const { resolve } = require('./tcb_env');
const cloudbase = require('@cloudbase/node-sdk');
const { publishObject } = require('./gen_static_lists.js');
const pf = require('./positionsFutgg.js');

const ROOT = path.resolve(__dirname, '..');
const VER = Number((process.argv[2] && /^\d+$/.test(process.argv[2])) ? process.argv[2] : (process.env.FC_VER || 27));
const NO_UPLOAD = process.argv.indexOf('--no-upload') >= 0;

// 🔴 阈值单常量：改这里即可（端上从静态 JSON 的 minOvr 字段读，不硬编码）
const MIN_OVR = 75;
// 增长守卫（规则：体积逼近「上传 ≤2M」红线前先告警）
const SIZE_WARN_BYTES = 1.8 * 1024 * 1024;
const COUNT_WARN = 6500;
// 独立 workflow 守卫（2026-12-22）：workflow_run 在主线 success 后触发，但主线 images-only /
// 空跑也 success 却不落库 → 用 get_evolutions.fetchedAt 判断是否本轮真落库（≤6h 才发布）。
const FRESHNESS_HOURS = 6;
const FORCE = process.argv.indexOf('--force') >= 0;
// 看门狗：单次 publishObject 卡死时快速失败（2026-12-22 曾卡 62min），不拖垮整条流水线。
const PUBLISH_TIMEOUT_MS = 120000;
// 🔴 载荷分片（2026-12-22 P1）：wx.storage 单 key 上限 1MB —— 根对象 evos 约 57KB，
//    players 固定切 4 片（evolab_p0..p3，每片约 270KB，各片独立走 meta_fc27/<name> + 端上日缓存）。
//    names 固定不变（片数固定，避免孤儿对象）；每片自带 stamp 供端上校验与根一致。
const SHARD_COUNT = 4;
const SHARD_WARN_BYTES = 0.9 * 1024 * 1024;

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
function catOf(e) {
  if (e.isCosmeticEvolution === true || e.doesNotUpgradePlayer === true) return 'cosmetic';
  if (Number(e.totalTrainingTime || 0) > 0) return 'camp';
  if (e.roleOnly === true) return 'role';
  const n = String(e.name || '');
  if (e.categorySlug === 'playstyle-lab') return 'evo';
  if (/\[SP\+?\s*\d*\]/i.test(n)) return 'reward';
  if (/pathway/i.test(n + ' ' + (e.description || '') + ' ' + (e.slug || ''))) return 'reward';
  if (e.objectiveGroupName || e.isRewardEvolution === true) return 'reward';
  if ((e.levels || []).length && e.levels.every(L => (L.upgrades || []).length && L.upgrades.every(u => String(u.upgrade).startsWith('role_plus')))) return 'role';
  if (e.hasUpgradeChoices === true) return 'reward';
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
  for (let skip = 0; skip < 12000; skip += 500) {
    const r = await db.collection('players_fc' + VER)
      .where({ overall: db.command.gte(MIN_OVR) })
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

// 进化数据：evolutions_fc{ver} → 端上可消费的投影（字段与 docs/43 §3 一致）
function buildEvos(evoRaw) {
  const valid = evoRaw.filter(e => e.isStale !== true && e.isExpired !== true
    && !(typeof e.numberOfPlayers === 'number' && e.numberOfPlayers === 0))
    .filter(e => catOf(e) !== 'cosmetic' || /excellence/i.test(String(e.name || '')));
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
  console.log('[evolab] 球员源 ' + players.length + ' 人 → 可模拟 ' + rows.length + ' 人（OVR >= ' + MIN_OVR + '，属性 ' + ATTR_KEYS.length + ' 项）');

  const unknownKeys = Object.keys(UNKNOWN_REQ);
  if (unknownKeys.length) {
    // 与生产匹配器 gen_evo_eligible.js 同口径：未实现键保守放行（两端都忽略 ⇒ 不会漂移，仅记录）
    console.log('ℹ️ 未在 KEEP_REQ 的 requirements 键（按两端同口径忽略）：' + unknownKeys.map(k => k + '×' + UNKNOWN_REQ[k]).join(', '));
  }

  const stamp = new Date().toISOString();
  const shardNames = [];
  for (let i = 0; i < SHARD_COUNT; i++) shardNames.push('evolab_p' + i);
  const root = {
    v: 1,
    generatedAt: stamp,
    stamp: stamp,
    minOvr: MIN_OVR,
    playerCount: rows.length,
    attrKeys: ATTR_KEYS,
    posNames: POS_NAMES,
    shards: shardNames,
    shardCount: SHARD_COUNT,
    evos: EVOS
  };
  // 固定 4 片、按顺序均分（端上按 shards 顺序 concat 即还原原 players 顺序）
  const shardObjs = [];
  const per = Math.ceil(rows.length / SHARD_COUNT);
  for (let i = 0; i < SHARD_COUNT; i++) {
    const slice = rows.slice(i * per, (i + 1) * per);
    shardObjs.push({ v: 1, generatedAt: stamp, stamp: stamp, si: i, count: slice.length, rows: slice });
  }

  const rootBytes = Buffer.byteLength(JSON.stringify(root));
  const shardBytes = shardObjs.map(o => Buffer.byteLength(JSON.stringify(o)));
  const totalBytes = rootBytes + shardBytes.reduce((a, b) => a + b, 0);
  console.log('[evolab] 根对象 ' + (rootBytes / 1024).toFixed(0) + ' KB（evos ' + EVOS.length + '） + 分片 ' +
    shardBytes.map((b, i) => 'evolab_p' + i + '=' + (b / 1024).toFixed(0) + 'KB/' + shardObjs[i].count + '人').join(', ') +
    ' → 合计 ' + (totalBytes / 1024).toFixed(0) + ' KB（players ' + rows.length + ' 人）');
  if (totalBytes > SIZE_WARN_BYTES) {
    console.log('⚠️ 体积告警：合计 ' + (totalBytes / 1024 / 1024).toFixed(2) + 'MB 已超 ' + (SIZE_WARN_BYTES / 1024 / 1024).toFixed(1) + 'MB —— 接近云存储 2M 上传红线，请上调 MIN_OVR（当前 ' + MIN_OVR + '）或增加分片');
  }
  shardBytes.forEach((b, i) => {
    if (b > SHARD_WARN_BYTES) {
      console.log('⚠️ 分片体积告警：evolab_p' + i + ' = ' + (b / 1024).toFixed(0) + 'KB 已超 ' + (SHARD_WARN_BYTES / 1024).toFixed(0) + 'KB（接近 wx.storage 单 key 1MB 上限，请调大 SHARD_COUNT）');
    }
  });
  if (rows.length > COUNT_WARN) {
    console.log('⚠️ 人数告警：' + rows.length + ' 人已超 ' + COUNT_WARN + ' —— 端上列表/解析会变慢，请评估上调 MIN_OVR（当前 ' + MIN_OVR + '）');
  }

  if (NO_UPLOAD) {
    // 本地干跑同时落一份「单对象」快照供端上离线单测（evolab_engine_test.js）使用，避免依赖云上旧快照
    try {
      const outFile = path.join(ROOT, 'cloud-data', 'evolab.local.json');
      fs.mkdirSync(path.dirname(outFile), { recursive: true });
      fs.writeFileSync(outFile, JSON.stringify(Object.assign({}, root, { players: rows })));
      console.log('[evolab] 本地快照 → ' + outFile);
    } catch (e) { console.log('⚠️ 本地快照写入失败（不影响校验）: ' + e.message); }
    console.log('[evolab] --no-upload：跳过上传（上面即校验结果）');
    return;
  }
  // 先发分片、最后发根对象：客户端拿到的根 stamp 与分片 stamp 一致才算完整快照；
  // publishObject 各自复用上传重试 + 回读校验 + 元文档 + 清理旧文件。
  // 每次包 120s 看门狗：任一对象卡住就快速失败（不静默挂死），由 workflow 告警步通知。
  for (let i = 0; i < SHARD_COUNT; i++) {
    await withTimeout(publishObject(app, shardNames[i], shardObjs[i]), PUBLISH_TIMEOUT_MS, '发布 ' + shardNames[i]);
  }
  await withTimeout(publishObject(app, 'evolab', root), PUBLISH_TIMEOUT_MS, '发布 evolab 根对象');
  console.log('✅ gen_evolab_static 完成（根 1 + 分片 ' + SHARD_COUNT + '）');
}

if (require.main === module) {
  main().then(() => process.exit(0)).catch(e => { console.error('ERR', e && (e.stack || e.message)); process.exit(1); });
}

module.exports = { buildEvos, buildPlayers, trimReq, catOf, MIN_OVR, KEEP_REQ };
