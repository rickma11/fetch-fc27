// 详情六维对账自愈（2026-12-03）
//
// 背景：fut.gg 详情接口偶发整面异常（如某时段 DEF 六个字段全返回 99），列表接口却正常。
// 现有增量签名只取列表字段（sig.js#sigSource），详情异常/恢复都不会改变列表签名 ⇒
// 一旦在某个时点把脏详情写进云库，之后永远不会被重抓修正（ABA 问题：上游恢复后终态与基线相同）。
//
// 判据（不依赖具体数值 99）：同一张卡的「列表六维 face」与「云库详情六维 face」
// 任一维差值 >= 2 即判为可疑，强制重抓详情、写回当前真值。
//   - 正常卡：列表与详情口径本身允许 ±1 误差（实测全库 17 张差 1，均放过）。
//   - 异常卡：整面污染时差值 9~18，全部命中。
//   - Akinfenwa 的 attributeStrength=99 是真实值，facePhysicality 两表一致 ⇒ 不命中。
//
// 用法：node scripts/detail_reconcile.js [--ver 27] [--out file.json] [--min-diff 2] [--dry-run]
// 默认写 cloud-data/fc27/detail_reconcile.json（fetch_ci.js 读取并并入 changedIds）。
// 只读云库、不改任何文档。
const fs = require('fs');
const path = require('path');
const cb = require('@cloudbase/node-sdk');
const { resolve } = require('./tcb_env');
const { normFaceStats } = require('./sig');

const ROOT = path.resolve(__dirname, '..');
const FACE_KEYS = ['pace', 'shooting', 'passing', 'dribbling', 'defending', 'physicality'];

function arg(name, def) {
  const a = process.argv.find(x => x.startsWith('--' + name + '='));
  return a ? a.slice(name.length + 3) : def;
}
const VER = Number(arg('ver', '27'));
const MIN_DIFF = Number(arg('min-diff', '2'));
const DRY = process.argv.includes('--dry-run');
const OUT = path.resolve(ROOT, arg('out', `cloud-data/fc${VER}/detail_reconcile.json`));

// 纯函数：给定列表项数组 + 详情 face 映射，返回可疑 eaId 列表。供单测直接调用。
function findSuspicious(listItems, detailFaces, minDiff) {
  const threshold = (minDiff == null || !isFinite(minDiff)) ? 2 : minDiff;
  const out = [];
  for (const it of listItems) {
    if (!it || it.eaId == null) continue;
    const df = detailFaces[it.eaId];
    if (!df) continue; // 云库还没有详情文档（新卡）→ 交给新增流程，不对账
    const lf = normFaceStats(it);
    let bad = false;
    for (const k of FACE_KEYS) {
      const a = Number(lf[k]), b = Number(df[k]);
      if (!isFinite(a) || !isFinite(b)) continue;
      if (Math.abs(a - b) >= threshold) { bad = true; break; }
    }
    if (bad) out.push(it.eaId);
  }
  return out;
}

async function loadDetailFaces(db) {
  const out = {};
  for (let skip = 0; ; skip += 1000) {
    const r = await db.collection('details_fc27')
      .field({ eaId: 1, facePace: 1, faceShooting: 1, facePassing: 1, faceDribbling: 1, faceDefending: 1, facePhysicality: 1 })
      .skip(skip).limit(1000).get();
    const rows = r.data || [];
    for (const d of rows) {
      if (d.eaId == null) continue;
      out[d.eaId] = {
        pace: d.facePace, shooting: d.faceShooting, passing: d.facePassing,
        dribbling: d.faceDribbling, defending: d.faceDefending, physicality: d.facePhysicality
      };
    }
    if (rows.length < 1000) break;
  }
  return out;
}

async function main() {
  const env = resolve();
  if (env.missing.length) throw new Error(env.hint);
  const app = cb.init({ env: env.ENV_ID, secretId: env.SECRET_ID, secretKey: env.SECRET_KEY });
  const db = app.database();

  // 本步骤跑在 Fetch 之前，dump 尚不存在 ⇒ 直接读云库两表对账：
  // players_fc27（列表侧，签名来源）vs details_fc27（详情侧，可能被污染）。
  const players = {};
  for (let skip = 0; ; skip += 1000) {
    const r = await db.collection('players_fc27').field({ eaId: 1, facePace: 1, faceShooting: 1, facePassing: 1, faceDribbling: 1, faceDefending: 1, facePhysicality: 1 }).skip(skip).limit(1000).get();
    const rows = r.data || [];
    for (const d of rows) if (d.eaId != null) players[d.eaId] = {
      pace: d.facePace, shooting: d.faceShooting, passing: d.facePassing,
      dribbling: d.faceDribbling, defending: d.faceDefending, physicality: d.facePhysicality
    };
    if (rows.length < 1000) break;
  }
  const details = await loadDetailFaces(db);
  const ids = Object.keys(players).map(Number).filter(id => details[id]);
  const suspicious = [];
  for (const id of ids) {
    const p = players[id], d = details[id];
    let bad = false;
    for (const k of FACE_KEYS) {
      const a = Number(p[k]), b = Number(d[k]);
      if (!isFinite(a) || !isFinite(b)) continue;
      if (Math.abs(a - b) >= MIN_DIFF) { bad = true; break; }
    }
    if (bad) suspicious.push(id);
  }

  const out = {
    generatedAt: new Date().toISOString(),
    ver: VER,
    minDiff: MIN_DIFF,
    players: Object.keys(players).length,
    details: Object.keys(details).length,
    ids: suspicious.sort((a, b) => a - b)
  };
  if (DRY) {
    console.log('[dry-run] 对账结果:', JSON.stringify(out, null, 2));
  } else {
    fs.mkdirSync(path.dirname(OUT), { recursive: true });
    fs.writeFileSync(OUT, JSON.stringify(out));
    console.log('详情对账写入', OUT, '| 可疑卡', suspicious.length, '条');
  }
  console.log('  列表侧', out.players, '详情侧', out.details, '阈值', MIN_DIFF);
  if (suspicious.length) console.log('  可疑 eaId:', suspicious.join(','));
}

if (require.main === module) {
  main().then(() => process.exit(0)).catch(e => { console.error('详情对账失败:', e.message); process.exit(1); });
}
module.exports = { findSuspicious, FACE_KEYS };
