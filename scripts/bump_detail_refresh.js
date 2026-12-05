// bump_detail_refresh.js —— 「风格/角色变化」通知端上：递增详情刷新版本戳。
//
// 背景（2026-12-05）：
//   fut.gg 给球员「只加比赛风格 / 只改化学角色、属性不变」时，端上的 attrVersion
//   （只哈希 34 项 attributes）不变 ⇒ 详情缓存不刷新 ⇒ 小程序永远显示旧风格。
//   典型症状：第 3 赛季英超 Barclaysmen 的 Cucurella（eaId 50570879）线上已加第 5 个
//   比赛风格（playstyles[11,12,21,23] + playstylesPlus[10]），小程序仍只显示 4 个。
//
// 职责划分（重要）：
//   · 抓取 / 写库  → fetch_ci.js + fetch_futgg.js + upload_db.js（每日主线，本脚本不碰）
//   · 判定「风格变了没有」 → fetch_ci.js 的 styleSig 比对，结果写在 changes.json.styleChanged
//   · 本脚本        → 只做一件事：若 changes.json.styleChanged > 0，把
//                      meta_fc{ver}/detail_refresh.version 加 1。
//   · 端上          → 进详情页比对本地戳 vs 云端戳，不一致 ⇒ 强制重拉详情、覆盖本地缓存
//                      （见 eafc-miniapp/utils/playerCache.js#checkRefreshVersion
//                        与 pages/detail/detail.js 的 force 通道）
//
// 运行点：GitHub Actions 独立 workflow playstyle-refresh.yml
//   （workflow_run 串联「Fetch FC27 Daily」完成后触发 ⇒ 不需要 cron-job.org 配置）。
//   本地也可手动跑：node scripts/bump_detail_refresh.js [--ver 27] [--dry-run]
//
// ⚠️ 幂等性：同一份 changes.json 重复跑会重复加版本号（版本号只增不减，端上比对用
//   「云端 > 本地」，重复加不会导致端上多刷）。但为避免主线重跑导致的无谓打扰，
//   本脚本用「已处理的 changes.date」做去重：同一份 changes.json 只打一次戳。
//
// ⚠️ 云库写入约束（规则 164）：doc.get() 返回的文档含 _id / _openid，
//   整对象 set() 会报 -501007。本脚本只用 doc.update() 写**增量字段**，不整档覆盖。

'use strict';
const fs = require('fs');
const path = require('path');
const cloudbase = require('@cloudbase/node-sdk');
const { resolve } = require('./tcb_env.js');

const argv = process.argv.slice(2);
const DRY = argv.indexOf('--dry-run') >= 0;
let VER = 27;
for (let i = 0; i < argv.length; i++) {
  if ((argv[i] === '--ver' || argv[i] === '-v') && argv[i + 1]) VER = parseInt(argv[++i], 10) || 27;
}

const ROOT = path.resolve(__dirname, '..');
const CHANGES = path.join(ROOT, 'cloud-data', `fc${VER}`, 'changes.json');

function log(...a) { console.log('[bump_detail_refresh]', ...a); }

async function main() {
  const t0 = Date.now();

  // ---- 1) 读 changes.json（与主线交接点）----
  let changes = null;
  try {
    changes = JSON.parse(fs.readFileSync(CHANGES, 'utf8'));
  } catch (e) {
    // 读不到 = 主线没提交 changes.json（可能落库失败 / 首次运行还没提交过）
    // → 静默跳过，**绝不瞎打戳**。
    log('读不到 changes.json（' + ((e && e.message) || e) + '）→ 跳过，不打戳');
    console.log('RESULT_JSON=' + JSON.stringify({
      ok: true, skipped: true, reason: 'changes.json 不可读', ver: VER,
      at: new Date().toISOString()
    }));
    return;
  }

  const styleChanged = Number(changes.styleChanged);
  if (!Number.isFinite(styleChanged) || styleChanged <= 0) {
    log('本次无风格/角色变化（styleChanged=' + styleChanged + '）→ 不打戳，端上零打扰');
    console.log('RESULT_JSON=' + JSON.stringify({
      ok: true, skipped: true, reason: '无风格变化', styleChanged: styleChanged || 0,
      ver: VER, at: new Date().toISOString()
    }));
    return;
  }
  log('检测到风格/角色变化：' + styleChanged + ' 人（changes.date=' + changes.date + '）');

  // ---- 2) 去重：同一份 changes.date 只打一次 ----
  const cfg = resolve();
  if (cfg.missing.length) throw new Error(cfg.hint);
  const app = cloudbase.init({
    env: cfg.ENV_ID, secretId: cfg.SECRET_ID, secretKey: cfg.SECRET_KEY, timeout: 180000
  });
  const db = app.database();
  const metaCol = db.collection('meta_fc' + VER).doc('detail_refresh');

  let cur = {};
  try {
    const g = await metaCol.get();
    const dd = (g && g.data) || null;
    cur = (Array.isArray(dd) ? (dd[0] || {}) : (dd || {}));
  } catch (e) { /* 文档不存在，从 0 起 */ }

  const curVersion = Number(cur.version) || 0;
  if (cur.lastChangesDate && cur.lastChangesDate === changes.date) {
    log('该份 changes.date 已打过戳（lastChangesDate=' + changes.date + '）→ 跳过，避免重复打扰');
    console.log('RESULT_JSON=' + JSON.stringify({
      ok: true, skipped: true, reason: '该份 changes 已处理', styleChanged: styleChanged,
      version: curVersion, ver: VER, at: new Date().toISOString()
    }));
    return;
  }

  const newVersion = curVersion + 1;
  if (DRY) {
    log('DRY-RUN：本次将把版本戳从 ' + curVersion + ' 提到 ' + newVersion + '（未写库）');
    console.log('RESULT_JSON=' + JSON.stringify({
      ok: true, dryRun: true, styleChanged: styleChanged,
      fromVersion: curVersion, newVersion: newVersion, ver: VER,
      at: new Date().toISOString()
    }));
    return;
  }

  // ---- 3) 递增版本戳（只用 update 写增量字段，规避 -501007）----
  // 🔴 F5（2026-12-05）：同时写「当日风格变化的 eaId 明细」⇒ 端上「第二基准」。
  //   动机：A′ 方案的陈旧判定单点依赖 roster（列表层）。一旦 roster 拉不到（配额爆/解压失败/网络差），
  //   判定链路整条失效 ⇒ 风格变化刷不出来。本字段提供独立于 roster 的第二基准：
  //   端上比对「该 eaId 是否在当日明细里」即可判断是否需要强刷。
  //
  //   changedDays 结构：{ 'YYYY-MM-DD': { version: N, ids: [eaId...] } }
  //   · 按天累积（保留最近 8 天）—— 端上按天比对「改过但还没刷过」的球员。
  //   · 用 version 而非日期做比较 ⇒ 同一天内多次打戳也能正确判定。
  //   · 体积控制：每天 ids 最多 2000 个（正常个位数～几十个），最多 8 天 ⇒ 文档极小。
  //   ⚠️ update() 是 $set 语义 ⇒ changedDays 整个字段被覆盖 ⇒ 必须「读旧 + 合并 + 写回」。
  const changedIds = Array.isArray(changes.styleChangedIds)
    ? changes.styleChangedIds.slice(0, 2000).map(Number).filter(n => Number.isFinite(n) && n > 0)
    : [];
  const dayKey = String(changes.date || new Date().toISOString()).slice(0, 10);
  // ⚠️ 数组也是 typeof 'object' ⇒ 必须显式排除 Array.isArray，否则 Object.assign 会把
  //    数组下标当键混进 changedDays（库里若被写脏，端上比对会拿到错误分组）。
  const prevDays = (cur.changedDays && typeof cur.changedDays === 'object' && !Array.isArray(cur.changedDays))
    ? cur.changedDays : {};
  const changedDays = Object.assign({}, prevDays);
  changedDays[dayKey] = { version: newVersion, ids: changedIds };
  // 只保留最近 8 天（按日期键排序裁剪）
  const dayKeys = Object.keys(changedDays).sort();
  while (dayKeys.length > 8) { delete changedDays[dayKeys.shift()]; }
  const payload = {
    version: newVersion,
    updatedAt: new Date().toISOString(),
    count: styleChanged,
    ver: VER,
    lastChangesDate: changes.date || null,
    // 🔴 F5：第二基准（按天累积的变化明细）。字段缺失（老版本脚本写的文档）⇒ 端上按「无明细」处理。
    changedDays: changedDays,
    changedIds: changedIds,           // 当日明细（便捷字段，便于排查）
    changedIdsTruncated: !!changes.styleChangedTruncated,
    changedDate: changes.date || null
  };
  try {
    await metaCol.update(payload);
  } catch (e) {
    // 文档还不存在 ⇒ update 会失败（文档不存在），改用 set 创建（payload 是我们自己的
    // 干净对象，不含 _id/_openid ⇒ 不会触发 -501007）。
    try {
      await metaCol.set(payload);
    } catch (e2) {
      throw new Error('写 detail_refresh 版本戳失败: update=' + ((e && e.message) || e) +
        ' | set=' + ((e2 && e2.message) || e2));
    }
  }
  log('版本戳 detail_refresh.version: ' + curVersion + ' → ' + newVersion + '（' + styleChanged + ' 人风格变化）');

  console.log('RESULT_JSON=' + JSON.stringify({
    ok: true, ver: VER, styleChanged: styleChanged,
    fromVersion: curVersion, newVersion: newVersion,
    changesDate: changes.date || null,
    elapsedSec: Math.round((Date.now() - t0) / 1000),
    at: new Date().toISOString()
  }));
}

main().catch(function (e) {
  console.error('[bump_detail_refresh] 失败:', (e && e.stack) || e);
  console.log('RESULT_JSON=' + JSON.stringify({
    ok: false, error: (e && e.message) || String(e), ver: VER, at: new Date().toISOString()
  }));
  process.exit(1);
});
