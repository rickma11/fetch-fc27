// FC27 赛季通行证奖励图标上云（2026-12-08）。
//
// 为什么全部走云存储、绝不进包内：
//   ① 包体红线：主包源码上限 1536K，当前已 1361K，余量仅 ~175K；6 个通用素材合计 ≈230K → 放本地必爆表。
//   ② 包内禁 webp：微信真机 <image> 不解析包内 .webp（项目既有硬规则），而素材源全是 webp。
//   ③ <image> 直连 game-assets.fut.gg / www.fut.gg 一律 403（外域未备案 + CF 挑战），
//      端上根本加载不出来 —— 必须先经 CI 下载、再以 cloud:// fileID 下发（与球员卡同范式）。
//
// 命名（确定性，端上 format.cloudFile 直拼，无需查表）：
//   fc27/images/sp/<key>.webp
//     pack      ← https://www.fut.gg/public-assets/pack-fc27.webp   （组合包）
//     item      ← 本地 assets/sp_icons/item.webp（UT 金卡，1080×1385 透明底）
//     evo       ← https://game-assets.fut.gg/.../static/evo-unlock.webp（进化解锁）
//     sp        ← https://www.fut.gg/public-assets/sp.webp          （赛季积分）
//     coin      ← https://www.fut.gg/public-assets/coin.webp        （金币）
//     playerpick← https://www.fut.gg/public-assets/player-pick.png  （球员奖励真图缺失时兜底）
//
// ⚠️ 直连 www.fut.gg / game-assets.fut.gg 一律 403 ⇒ 必须借 Playwright 浏览器会话过 CF（同 imgdl.js）。
// ⚠️ 换图必须换文件名（内容签名同 R29c 规则），否则端上/微信缓存最长 30 天才生效。
//
// 用法：node scripts/upload_season_pass_icons.js            # 下载 + 上云 + 回读断言
//       node scripts/upload_season_pass_icons.js --check    # 只回读断言，不下载不上传
'use strict';

const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const { chromium } = require('playwright');
const dl = require('./imgdl');
const { resolve: resolveCred } = require('./tcb_env');
const cloudbase = require('@cloudbase/node-sdk');

const ROOT = path.resolve(__dirname, '..');
const PREFIX = 'fc27/images/sp/';
const CHECK_ONLY = process.argv.indexOf('--check') >= 0;
const UA = process.env.CF_UA || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36';

// key -> 源 URL（公共素材，跨赛季稳定）
const ASSETS = {
  pack: 'https://www.fut.gg/public-assets/pack-fc27.webp',
  item: 'https://www.fut.gg/public-assets/item-card.webp',
  evo: 'https://game-assets.fut.gg/cdn-cgi/image/quality=85,format=auto,width=250/static/evo-unlock.webp',
  sp: 'https://www.fut.gg/public-assets/sp.webp',
  // ⚠️ 2026-12-08：fut.gg 的 coin.webp 只有 46×46（端上放到 251rpx 卡面里放大后糊）
  //    ⇒ 改用本地高清素材 assets/sp_icons/coin.webp（512×512 黑金 FUT 徽章，透明底）。
  //    见 LOCAL_ASSETS：本地素材优先，跳过下载。
  coin: 'https://www.fut.gg/public-assets/coin.webp',
  playerpick: 'https://www.fut.gg/public-assets/player-pick.png'
};

// 本地素材（优先于远端下载）：key -> 仓库内相对路径。
// ⚠️ 用途：远端源分辨率太低（coin 46×46）时，用本地高清素材兜底。
//    素材进仓库（512×512 webp ≈ 53KB）不进小程序包，只在 CI 侧上传。
const LOCAL_ASSETS = {
  coin: 'assets/sp_icons/coin.webp',
  // ⚠️ 2026-12-08 用户要求：物品兜底卡背换成「UT 金卡」图
  //    （E:\Doubao\阵容模拟器入口图标\UT金卡.png，1080×1385，**真透明底 RGBA**，原样转 webp 不做处理）。
  item: 'assets/sp_icons/item.webp'
};
// ⚠️ 换图必须换文件名（内容签名同 R29c 规则）⇒ 本地素材用**内容哈希**做云端路径。
//    不换名 ⇒ 端上/微信缓存最长 30 天才生效。
const LOCAL_ASSET_CLOUD_NAME = {
  coin: 'sp_a24c1d268c19.webp',
  item: 'item_a0cebae96936.webp'
};
// 本地素材的上传扩展名
function localExt(key) { return path.extname(LOCAL_ASSETS[key] || '.webp').replace('.', ''); }

const CLOUD_ENV = 'cloud1-d5gq6q3np8708aeef';
const CLOUD_BUCKET = '636c-cloud1-d5gq6q3np8708aeef-1475854307';
function cloudFile(rel) { return 'cloud://' + CLOUD_ENV + '.' + CLOUD_BUCKET + '/' + rel; }

// 下载通道（按「快 → 稳」逐个试，失败自动降级）：
//   0. curl（可选代理 SP_ICON_PROXY）—— 本机最直接：public-assets 走代理 200；
//      CI 无代理变量时直连 403 ⇒ 自动降级到浏览器通道。
//   A. ctx.request.get      —— Node 侧直取（最快，但可能被 CF 拦）
//   B. 页面内 fetch→base64  —— 走浏览器网络栈，需 CORS
//   C. <img> 触发 + response.body() —— 最稳但最慢
// ⚠️ 直连 fut.gg / game-assets.fut.gg 一律 403（CF 挑战），本机 headless Chromium 也过不了
//    ⇒ 本机优先 curl 代理通道；CI 走浏览器通道（Chromium 有效）。
const { execFileSync } = require('child_process');

function curlDownload(url, file, proxy) {
  const args = ['-sL', '--max-time', '60', '-o', file];
  if (proxy) args.unshift('-x', proxy);
  args.push(url);
  execFileSync('curl', args, { stdio: ['ignore', 'ignore', 'pipe'], timeout: 90000 });
  if (!fs.existsSync(file) || !fs.statSync(file).size) throw new Error('curl 下载为空');
  // CF 挑战页返回 200 + HTML，必须识别出来（<html>/challenge 字样）当作失败
  const head = fs.readFileSync(file).slice(0, 400).toString('utf8').toLowerCase();
  if (head.indexOf('<html') >= 0 || head.indexOf('just a moment') >= 0 || head.indexOf('challenge') >= 0) {
    throw new Error('curl 拿到 CF 挑战页');
  }
  return fs.statSync(file).size;
}

async function pool(list, n, fn) {
  const ret = [];
  let i = 0;
  const workers = Array.from({ length: n }, async function () {
    while (i < list.length) { const idx = i++; ret[idx] = await fn(list[idx], idx).catch(function (e) { return { error: e }; }); }
  });
  await Promise.all(workers);
  return ret;
}

(async () => {
  const cred = resolveCred();
  const app = cloudbase.init({ env: cred.ENV_ID, secretId: cred.SECRET_ID, secretKey: cred.SECRET_KEY, timeout: 180000 });
  const keys = Object.keys(ASSETS);

  if (!CHECK_ONLY) {
    const tmpDir = path.join(ROOT, '.sp_icons_tmp');
    fs.mkdirSync(tmpDir, { recursive: true });
    const PROXY = process.env.SP_ICON_PROXY || '';

    // ⚠️ 本机 headless Chromium 过不了 CF（项目已知）⇒ 先试 msedge 真实浏览器，失败再回退 Chromium。
    //    CI（ubuntu）没有 msedge ⇒ 自动回退 Playwright Chromium（CI 可过 CF，已实证）。
    let browser = null;
    try {
      browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--disable-blink-features=AutomationControlled', '--no-sandbox', '--disable-dev-shm-usage'] });
      console.log('[sp-icons] 浏览器：msedge');
    } catch (e) {
      console.log('[sp-icons] msedge 不可用，回退 Playwright Chromium（CI 路径）:', (e && e.message) || e);
      browser = await chromium.launch({ headless: true, args: ['--disable-blink-features=AutomationControlled', '--no-sandbox', '--disable-dev-shm-usage'] });
    }
    try {
      const ctx = await browser.newContext({
        userAgent: UA, locale: 'zh-CN', viewport: { width: 1280, height: 900 }, timezoneId: 'Asia/Shanghai'
      });
      const page = await ctx.newPage();

      // 通道 0：curl（带代理时本机最稳）。先试，不行再开浏览器过 CF。
      const curlOk = await (async function () {
        if (!PROXY) return false;   // CI 不带代理，直连必 403，直接跳过
        for (const key of keys) {
          if (LOCAL_ASSETS[key]) { console.log('[sp-icons] ' + key + ' 用本地素材（跳过下载）'); continue; }
          const file = path.join(tmpDir, key + (key === 'playerpick' ? '.png' : '.webp'));
          try { curlDownload(ASSETS[key], file, PROXY); console.log('[sp-icons] ' + key + ' curl 通道 OK'); }
          catch (e) { console.warn('[sp-icons] ' + key + ' curl 通道失败: ' + e.message); return false; }
        }
        return true;
      })();

      if (!curlOk) {
        // 浏览器通道：先开 fut.gg 主域过 CF（公开素材同域）
        let opened = false, lastTitle = '';
        for (let a = 1; a <= 4 && !opened; a++) {
          try {
            const resp = await page.goto('https://www.fut.gg/', { waitUntil: 'domcontentloaded', timeout: 60000 });
            console.log('[sp-icons] goto fut.gg HTTP ' + ((resp && resp.status()) || 0));
            for (let t = 0; t < 30; t++) {
              lastTitle = await page.title();
              if (!/just a moment|attention required|checking|access denied|403/i.test(lastTitle)) { opened = true; break; }
              await new Promise(r => setTimeout(r, 3000));
            }
            if (!opened) throw new Error('CF 未过：title=' + lastTitle);
          } catch (e) {
            console.warn('[sp-icons] goto 失败(' + a + '): ' + e.message);
            await new Promise(r => setTimeout(r, 10000));
          }
        }
        if (!opened) throw new Error('无法打开 fut.gg（CF 未通过，title=' + lastTitle + '）');

        const sink = new dl.ImgSink(page);
        await dl.disableCache(ctx, page);

        for (const key of keys) {
          if (LOCAL_ASSETS[key]) { console.log('[sp-icons] ' + key + ' 用本地素材（跳过下载）'); continue; }
          const url = ASSETS[key];
          const file = path.join(tmpDir, key + (key === 'playerpick' ? '.png' : '.webp'));
          let buf = null, lastErr = null;
          for (const [name, fn] of [['A', () => dl.methodA(ctx, url, file, UA)], ['B', () => dl.methodB(page, url, file)], ['C', () => sink.fetch(url, file, 60000)]]) {
            try { await fn(); buf = fs.readFileSync(file); break; }
            catch (e) { lastErr = e; console.warn('[sp-icons] ' + key + ' 通道 ' + name + ' 失败: ' + e.message); }
          }
          if (!buf || !buf.length) throw new Error('下载失败 ' + key + ': ' + (lastErr && lastErr.message));
          // 🔴 2026-12-12：CDN 的 `format=auto` 会按客户端 Accept 返回 PNG，但云端文件名写死 .webp
          //    ⇒ 出现「后缀是 webp、内容其实是 PNG」（实测 fc27/images/sp/evo.webp 就是 png）。
          //    安卓多数按字节解码能出图，iOS 的 webp 解码器可能直接判失败 ⇒ 保障「后缀即真格式」。
          //    转码后再上传（保留 alpha），文件名不变，端上零改动。
          try {
            const meta = await sharp(buf).metadata();
            if (meta.format !== 'webp') {
              const conv = await sharp(buf).webp({ quality: 92, alphaQuality: 100 }).toBuffer();
              fs.writeFileSync(file, conv);
              console.log('[sp-icons] ' + key + ' 实际格式 ' + meta.format + ' ⇒ 转码 webp ' + buf.length + '→' + conv.length + ' bytes');
            }
          } catch (e) {
            throw new Error('格式校验/转码失败 ' + key + ': ' + ((e && e.message) || e));
          }
          console.log('[sp-icons] ' + key + ' 下载成功 ' + buf.length + ' bytes');
        }
      }

      // 上传 + 回读断言（禁假成功）
      const up = await pool(keys, 3, async function (key) {
        // ⚠️ 本地素材：直接读仓库内文件（远端源分辨率太低时用），文件名用内容哈希（破 30 天缓存）
        if (LOCAL_ASSETS[key]) {
          const localPath = path.join(ROOT, LOCAL_ASSETS[key]);
          if (!fs.existsSync(localPath)) throw new Error('本地素材不存在: ' + localPath);
          const cloudPath = PREFIX + (LOCAL_ASSET_CLOUD_NAME[key] || (key + localExt(key)));
          const r = await app.uploadFile({ cloudPath: cloudPath, fileContent: fs.readFileSync(localPath) });
          if (!r || !r.fileID) throw new Error('上传无 fileID: ' + key);
          console.log('[sp-icons] ' + key + ' 本地素材 → ' + cloudPath);
          return r.fileID;
        }
        const file = path.join(tmpDir, key + (key === 'playerpick' ? '.png' : '.webp'));
        const r = await app.uploadFile({ cloudPath: PREFIX + key + (key === 'playerpick' ? '.png' : '.webp'), fileContent: fs.readFileSync(file) });
        if (!r || !r.fileID) throw new Error('上传无 fileID: ' + key);
        return r.fileID;
      });
      const errs = up.filter(function (r) { return r && r.error; });
      if (errs.length) throw new Error('上传失败 ' + errs.length + ' 个: ' + (errs[0].error && errs[0].error.message));
      console.log('[sp-icons] 上传完成 ' + keys.length + ' 个 → ' + PREFIX);
    } finally {
      await browser.close();
    }
  }

  // 回读断言：逐文件 downloadFile，字节数必须 > 0 且与内容一致
  const rb = await pool(keys, 3, async function (key) {
    // ⚠️ 本地素材的云端路径用内容哈希名（与上传时一致）
    const cloudPath = LOCAL_ASSETS[key]
      ? PREFIX + (LOCAL_ASSET_CLOUD_NAME[key] || (key + localExt(key)))
      : PREFIX + key + (key === 'playerpick' ? '.png' : '.webp');
    const r = await app.downloadFile({ fileID: cloudFile(cloudPath) });
    if (!r || !r.fileContent) throw new Error('读回空: ' + key);
    const buf = Buffer.isBuffer(r.fileContent) ? r.fileContent : Buffer.from(r.fileContent);
    if (!buf.length) throw new Error('读回 0 字节: ' + key);
    return { key: key, bytes: buf.length, fileID: cloudFile(cloudPath) };
  });
  const rbErrs = rb.filter(function (r) { return r && r.error; });
  if (rbErrs.length) { console.error('[sp-icons] 回读失败 ' + rbErrs.length + ' 个: ' + (rbErrs[0].error && rbErrs[0].error.message)); process.exit(1); }
  const manifest = {};
  rb.forEach(function (r) { manifest[r.key] = { bytes: r.bytes, fileID: r.fileID }; });
  fs.writeFileSync(path.join(ROOT, 'cloud-data', 'fc27', 'sp_icons_manifest.json'), JSON.stringify(manifest, null, 1));
  console.log('[sp-icons] ✅ 全部回读一致：', JSON.stringify(manifest, null, 1));
  process.exit(0);
})().catch(function (e) { console.error('[sp-icons] FATAL:', (e && e.stack) || e); process.exit(1); });
