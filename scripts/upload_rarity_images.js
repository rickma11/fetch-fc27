// 把 images_out/ 里的稀有度小卡面（rarity_{rarityId}.webp，由 fetch_ci.js 阶段 4b 下载）
// 上传到云存储 fc{ver}/images/，供小程序筛选弹层的稀有度格子展示。
//
// 与 upload_images.js 的区别：稀有度卡面全库只有几~几十张，不需要签名增量清单驱动 ——
// 这里只负责把**本次真的下载出来的文件**原样上传（确定性命名，覆盖上传幂等）。
//
// ⚠️ 云端命名 fc{ver}/images/rarity_<16位hash>.webp 里的 hash 取自 EA 图片文件名的内容指纹
//    ⇒ **同名即同内容** ⇒ 「云端已存在 ⇒ 跳过」是安全的（与 sync_sbc_covers.js 的内容指纹跳过同款思路）。
//
// ── 2026-12-10 优化（实测 run 292：该步耗时 1031s = job 总时长 2261s 的 46%，36 张平均 28s/张）──
//   根因①：这里沿用「for 循环逐张 await uploadFile」的**串行**写法，而同仓 upload_images.js
//           早已改用 worker 池并发（CONC=10）。本脚本是漏改的旧写法。
//   根因②：**无「云端已存在则跳过」检查** ⇒ 36 张每天全部重传（内容一天都没变）。
//   修法：① 改 worker 池并发（CONC 可用 FC_IMG_UP_CONC 调）；② 上传前批量 getTempFileURL 查云端，
//         已存在则跳过。
//   ⚠️ 下载侧（fetch_ci 阶段 4b）判重里那个 `!fs.existsSync(IMG_DIR/file)` 在全新 runner 上恒为
//      false（images_out 是 gitignore 的临时目录）⇒ 每天仍会重下 36 张；但实测下载只花 ~1s
//      （36 张小图复用球员图片通道），**不是瓶颈**，故本次不动下载侧，避免影响下载/上传契约。
//
// 用法：node scripts/upload_rarity_images.js --ver 27
const fs = require('fs');
const path = require('path');
const cloudbase = require('@cloudbase/node-sdk');
const { resolve } = require('./tcb_env');
const imgLib = require('./images');

// ⚠️ 凭证解析与 cloudbase.init 必须留在主流程内（见下方 (async () => { ... })），不要在模块顶层调用：
//    test/rarity_upload.test.js 会 require 本模块导出纯函数，而 CI 的 Unit tests 步骤没有 TCB 凭证；
//    顶层 resolve() + process.exit(1) 会让 npm test 在 CI 恒失败（每日误报 Server酱 告警）。
//    此处只保留纯函数与常量，require 本模块不再需要任何云开发凭证。

function argVer() {
  const a = process.argv.find(x => x.startsWith('--ver='));
  if (a) return Number(a.slice(6));
  const i = process.argv.indexOf('--ver');
  return i >= 0 ? Number(process.argv[i + 1]) : 27;
}
const VER = argVer() || 27;
const ROOT = path.resolve(__dirname, '..');
const IMG_DIR = path.join(ROOT, 'images_out');
const MAX_TRY = 3;
// 并发度：与 upload_images.js 同口径（FC_IMG_UP_CONC），默认 10。
const CONC = Math.max(1, Number(process.env.FC_IMG_UP_CONC || 10));
// 云存储桶前缀：与 audit_images.js / gen_card_pool.js 同口径构造。
// ⚠️ fileID 形如 cloud://<env>.<bucket>/<cloudPath>，bucket 后缀没法凭空拼（见 delete_simple_images.js
//    头注：曾尝试硬编码失败），故沿用仓库既有约定 '636c-' + envId + '-1475854307'。
// 按需初始化（只在真正上传的主流程里调用，require 模块时不触碰凭证/SDK）。
function initCloud(cred, ver) {
  const app = cloudbase.init({
    env: cred.ENV_ID,
    secretId: cred.SECRET_ID,
    secretKey: cred.SECRET_KEY,
    timeout: 120000
  });
  const bucket = '636c-' + cred.ENV_ID + '-1475854307';
  const prefix = 'cloud://' + cred.ENV_ID + '.' + bucket + '/fc' + ver + '/images/';
  return { app, prefix };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ── 可测纯函数（导出供 test/rarity_upload.test.js 单测；不改变运行时行为）────────────
// 云端命名 fc{ver}/images/rarity_<16位hash>.webp 里的 hash 是 EA 图片内容指纹
// ⇒ **同名即同内容** ⇒ 「云端已存在 ⇒ 跳过」安全。
/** 从 getTempFileURL 的返回里挑出「确实存在」的文件名。
 *  判定口径（**任一**信号即算存在）：
 *    · status === 0            —— 部分 SDK 版本返回这个
 *    · code === 'SUCCESS'/'0'  —— 实测本仓真实云返回的是这个（status 为 undefined）
 *    · 有 tempFileURL           —— 兜底（delete_prev_snapshot.js 同款）
 *  ⚠️ 红线：**不确定 ⇒ 判「不存在」**（⇒ 照常上传），绝不因信息缺失而漏传。
 *    故 status/code 都缺失、且无 tempFileURL 时一律判不存在（真机实测不存在时返回
 *    code='STORAGE_FILE_NONEXIST' 且无 tempFileURL；空/缺失 item 同样按不存在处理）。 */
function pickExisting(result, names) {
  const hit = new Set();
  const list = (result && result.fileList) || [];
  for (let i = 0; i < list.length; i++) {
    const it = list[i] || {};
    const code = it.code;
    const okByCode = code === 'SUCCESS' || code === 'success' || code === 0;
    const ok = (it.status === 0) || okByCode || !!it.tempFileURL;
    if (ok) {
      const nm = names[i];
      if (nm) hit.add(nm);
    }
  }
  return hit;
}

/** 从待传列表里剔除云端已存在的（保持原顺序）。 */
function planUploads(names, existed) {
  const ex = existed instanceof Set ? existed : new Set(existed || []);
  return names.filter(n => !ex.has(n));
}

module.exports = { pickExisting, planUploads };

/**
 * 批量查云端已存在的文件。
 * @returns {Promise<Set<string>>} 存在于云端的文件名集合
 * ⚠️ 查询失败**不**当作「不存在」的静默跳过源：查不到就返回空集 ⇒ 全部照常上传（安全方向退化，
 *    宁可多传一次也不漏传）。这与 sync_sbc_covers.js 的跳过口径一致。
 */
async function existingOnCloud(ctx, names) {
  const hit = new Set();
  if (!names.length) return hit;
  try {
    const fileList = names.map(n => ctx.prefix + n);
    const r = await ctx.app.getTempFileURL({ fileList });
    const got = pickExisting(r, names);
    hit.clear();
    got.forEach(n => hit.add(n));
    console.log(`[rarity-up] 云端已存在 ${hit.size}/${names.length} 张`);
  } catch (e) {
    console.warn('[rarity-up] 云端存在性查询失败，本次全部上传（安全方向退化）:', (e && e.message) || e);
  }
  return hit;
}

(async () => {
  // 被 require 时（单测）只导出纯函数，不跑上传主流程，也不解析凭证。
  if (require.main !== module) return;

  // 凭证解析放在主流程内：缺凭证仍立即失败，但不影响单测 require 纯函数。
  const cred = resolve();
  if (cred.missing.length) {
    console.error(cred.hint);
    process.exit(1);
  }
  const ctx = initCloud(cred, VER);

  // 只挑 rarity_<内容hash>.webp（球员图片是纯数字/带后缀命名，不会误伤）
  const files = (fs.existsSync(IMG_DIR) ? fs.readdirSync(IMG_DIR) : [])
    .filter(f => /^rarity_[0-9a-f]+\.webp$/.test(f));
  if (!files.length) {
    console.log('没有 images_out/rarity_*.webp（本次未下载稀有度卡面），跳过');
    return;
  }

  // ① 云端已存在 ⇒ 跳过（同名即同内容，跳过安全）
  const existed = await existingOnCloud(ctx, files);
  const todo = files.filter(n => !existed.has(n));
  const skipped = files.length - todo.length;
  console.log(`待上传稀有度卡面 ${todo.length} 张（跳过已存在 ${skipped}）→ fc${VER}/images/`);
  if (!todo.length) {
    console.log('稀有度卡面全部已存在于云端，无需上传');
    return;
  }

  // ② 并发上传（worker 池，与 upload_images.js 同口径；原来逐张串行 ⇒ 36 张要 17 分钟）
  let done = 0, failed = 0, finished = 0;
  let cursor = 0;
  async function worker() {
    while (true) {
      const i = cursor++;
      if (i >= todo.length) return;
      const name = todo[i];
      const local = path.join(IMG_DIR, name);
      const cloudPath = `fc${VER}/images/${name}`;
      let ok = false, lastErr = null;
      for (let t = 1; t <= MAX_TRY && !ok; t++) {
        try {
          await ctx.app.uploadFile({ cloudPath, fileContent: fs.readFileSync(local) });
          ok = true;
        } catch (e) {
          lastErr = e;
          await sleep(1000 * t);
        }
      }
      if (ok) done++;
      else { failed++; console.error('[rarity-up] 上传失败', name, (lastErr && lastErr.message) || lastErr); }
      finished++;
      if (finished % 10 === 0 || finished === todo.length) {
        console.log(`[rarity-up] 上传进度 ${finished}/${todo.length} | 成功 ${done} | 失败 ${failed}`);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONC, todo.length) }, worker));

  console.log(`稀有度卡面上传完成: 成功 ${done} | 失败 ${failed} | 跳过(云端已有) ${skipped}`);
  // 失败不 exit 非零：与球员图片上传同语义（continue-on-error），下次运行按清单增量补
})();
