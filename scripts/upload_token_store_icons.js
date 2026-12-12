// upload_token_store_icons —— 代币商城「外观」通用图标上云存储（2026-12-12）
//
// 源图 assets/token_store/cosmetic.png（1398×1556 透明底）→ sharp 转 webp（保留 alpha，宽 320）
//   → 上传云存储 fc{ver}/images/ts/cosmetic.webp。
//   端上取址：format.cloudFile('fc27/images/ts/cosmetic.webp') → <image> 原生支持 cloud:// fileID（规则92）。
//   数据层 gen_token_store.js#imagePathOf 对 cosmetic 写死这条路径（全商城唯一新增图）。
//
// 🔴 透明底：源图必须带 alpha（四角 alpha=0）。sharp webp 默认保留 alpha；
//    严禁 flatten 到白底——否则端上深色卡片里会出现一块白方块（规则 231）。
// 🔴 幂等：固定文件名 + 覆盖语义（同国旗口径，规则 99 例外）。源图改了重跑即生效，
//    单张图上传成本可忽略，不做「跳过已存在」的探测（避免为一次上传引入 getTempFileURL 依赖）。
//
// 用法：node scripts/upload_token_store_icons.js 27 [--dry]
'use strict';
process.chdir(require('path').resolve(__dirname));

const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const gen = require('./gen_static_lists.js');

const VER = process.argv[2] || '27';
const DRY = process.argv.indexOf('--dry') >= 0;
const SRC = path.resolve(__dirname, '..', 'assets', 'token_store', 'cosmetic.png');
const WIDTH = 320;                       // 卡面 250rpx 宽 × 2 倍图 ≈ 足够，体积 ~10KB
const TIMEOUT_MS = 120000;               // 规则125B：上传 20~45KB/s ⇒ 单文件给足超时
const RETRY = 3;

function uploadOnce(app, cloudPath, buf) {
  return new Promise(function (resolve, reject) {
    let done = false;
    const timer = setTimeout(function () {
      if (done) return;
      done = true;
      reject(new Error('uploadFile 超时 ' + TIMEOUT_MS + 'ms'));
    }, TIMEOUT_MS);
    app.uploadFile({ cloudPath: cloudPath, fileContent: buf })
      .then(function (r) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(r && (r.fileID || r.cloudPath || JSON.stringify(r)));
      })
      .catch(function (e) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(e);
      });
  });
}

async function uploadWithRetry(app, cloudPath, buf) {
  let last = null;
  for (let i = 1; i <= RETRY; i++) {
    try {
      return await uploadOnce(app, cloudPath, buf);
    } catch (e) {
      last = e;
      console.log('  ! 第 ' + i + '/' + RETRY + ' 次失败：' + ((e && e.message) || e));
      if (i < RETRY) await new Promise(function (r) { setTimeout(r, 800 * i); });
    }
  }
  throw last;
}

(async () => {
  if (!fs.existsSync(SRC)) throw new Error('源图不存在：' + SRC);
  const srcMeta = await sharp(SRC).metadata();
  if (!srcMeta.hasAlpha) throw new Error('源图没有 alpha 通道（须透明底，规则231）：' + SRC);

  const buf = await sharp(SRC)
    .resize({ width: WIDTH, withoutEnlargement: true })
    .webp({ quality: 90, alphaQuality: 100 })
    .toBuffer();

  // 回读产物自检：必须是带 alpha 的 webp（sharp 转码后再看一眼，防止参数把 alpha 丢了）
  const outMeta = await sharp(buf).metadata();
  if (outMeta.format !== 'webp' || !outMeta.hasAlpha) {
    throw new Error('产物不是带 alpha 的 webp：' + JSON.stringify({ format: outMeta.format, hasAlpha: outMeta.hasAlpha }));
  }
  const cloudPath = 'fc' + VER + '/images/ts/cosmetic.webp';
  console.log('[ts-icons] 源图 ' + srcMeta.width + '×' + srcMeta.height + ' (' + (fs.statSync(SRC).size / 1024).toFixed(0) + 'KB)' +
    ' → ' + outMeta.width + '×' + outMeta.height + ' webp (' + (buf.length / 1024).toFixed(1) + 'KB) → ' + cloudPath);

  if (DRY) { console.log('[ts-icons] --dry，未上传'); process.exit(0); }

  const app = gen.initCloud();
  const fid = await uploadWithRetry(app, cloudPath, buf);
  console.log('[ts-icons] 上传成功：' + fid);
  process.exit(0);
})().catch(function (e) {
  console.error('[ts-icons] ERR', (e && e.message) || e);
  process.exit(1);
});
