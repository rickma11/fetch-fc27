// 分层卡（Evo Lab 单卡）所需的 国籍/联赛/俱乐部 小图标增量同步。
//
// 背景：roster 下发时只保留了 nation/league/club.name（见 warm_roster.js 字段投影），
// 而分层卡底部要显示这三枚 EA 官方 logo。本脚本从 players_fc27 全量去重出
// nation/league/club.imagePath（约 957 枚），走浏览器通道下载 80px WebP →
// 上传云存储 fc27/icons/icon_<内容hash>.webp，并生成端上静态映射
// eafc-miniapp/pkg-evolab/data/entity_icons.json（英文名称 → 文件名）。
//
// 命名确定性：icon_<imagePath 文件名里的 EA 内容 hash 前16位>.webp，
// 同名即同内容，EA 换 logo 即换 hash ⇒ 增量只补变化的那几枚。
//
// 用法：node scripts/sync_entity_icons.js [--ver 27] [--dry]
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const { chromium } = require('playwright');
const sharp = require('sharp');
const cloudbase = require('@cloudbase/node-sdk');
const { resolve } = require('./tcb_env');
const dl = require('./imgdl');

const UA = process.env.CF_UA || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36';
const CDN = 'https://game-assets.fut.gg/';
const ICON_TRANSFORM = 'cdn-cgi/image/quality=85,format=auto,width=80/';
const CONC = Math.max(1, Number(process.env.FC_ICON_CONC || 4));
const MAX_TRY = 3;
const BATCH = 50;
const ROOT = path.resolve(__dirname, '..');
const IMG_DIR = path.join(ROOT, 'images_out', 'icons');
const MANIFEST = path.join(ROOT, 'cloud-data', 'fc27', 'entity_icons_manifest.json');
const APP_MAP = path.resolve(__dirname, '../../eafc-miniapp/pkg-evolab/data/entity_icons.json');

function argVer() {
  const a = process.argv.find(x => x.startsWith('--ver='));
  if (a) return Number(a.slice(6));
  const i = process.argv.indexOf('--ver');
  return i >= 0 ? Number(process.argv[i + 1]) : 27;
}
const VER = argVer() || 27;
const DRY = process.argv.indexOf('--dry') >= 0;

function iconKeyOf(imagePath) {
  const base = String(imagePath || '').split('/').pop();
  const m = /\.([0-9a-f]{16,})\./i.exec(base);
  return (m ? m[1] : '').slice(0, 16);
}
function iconFileNameOf(imagePath) {
  const k = iconKeyOf(imagePath);
  return k ? 'icon_' + k + '.webp' : '';
}
function iconSrcUrlOf(imagePath) {
  return imagePath ? CDN + ICON_TRANSFORM + String(imagePath) : '';
}

// 纯函数：从云库球员文档提取去重实体图标任务与端上映射（便于单测）
function collectEntities(docs) {
  const kinds = ['nation', 'league', 'club'];
  const byKind = { nation: {}, league: {}, club: {} };
  const tasks = {};
  for (const p of (docs || [])) {
    for (const kind of kinds) {
      const ent = p && p[kind];
      if (!ent || !ent.name || !ent.imagePath) continue;
      const file = iconFileNameOf(ent.imagePath);
      if (!file) continue;
      if (!byKind[kind][ent.name]) {
        byKind[kind][ent.name] = file;
      }
      if (!tasks[file]) {
        tasks[file] = { file, name: ent.name, kind, imagePath: String(ent.imagePath) };
      }
    }
  }
  return { byKind, tasks: Object.keys(tasks).sort().map(k => tasks[k]) };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function main() {
  const cred = resolve();
  if (cred.missing.length) { console.error(cred.hint); process.exit(1); }
  const app = cloudbase.init({
    env: cred.ENV_ID, secretId: cred.SECRET_ID, secretKey: cred.SECRET_KEY, timeout: 120000
  });
  const bucket = '636c-' + cred.ENV_ID + '-1475854307';
  const prefix = 'cloud://' + cred.ENV_ID + '.' + bucket + '/fc' + VER + '/icons/';
  const cloudPath = f => 'fc' + VER + '/icons/' + f;

  // 1) 扫云库全量（只取三个实体字段，控制读量）
  const all = [];
  for (let skip = 0; ; skip += 1000) {
    const r = await app.database().collection('players_fc27')
      .field({ nation: true, league: true, club: true }).skip(skip).limit(1000).get();
    const d = r.data || [];
    if (!d.length) break;
    all.push.apply(all, d);
    if (d.length < 1000) break;
  }
  const { byKind, tasks } = collectEntities(all);
  console.log('[icons] 云库 ' + all.length + ' 人 → 去重 '
    + ['nation', 'league', 'club'].map(k => k + ':' + Object.keys(byKind[k]).length).join(' / ')
    + ' → 图标文件 ' + tasks.length + ' 张');
  if (DRY) { console.log('[icons] --dry 自检完成，未下载/未上传'); return; }
  if (!tasks.length) { console.log('[icons] 无图标任务，跳过'); return; }

  // 2) 增量manifest：只下 imagePath 变的
  let man = {};
  try { man = JSON.parse(fs.readFileSync(MANIFEST, 'utf8')); } catch (e) { /* 首跑 */ }
  const todo = tasks.filter(t => !man[t.file] || man[t.file].imagePath !== t.imagePath || !fs.existsSync(path.join(IMG_DIR, t.file)));
  console.log('[icons] 待下载 ' + todo.length + ' 张（未变跳过 ' + (tasks.length - todo.length) + '）');
  if (todo.length) {
    fs.mkdirSync(IMG_DIR, { recursive: true });
    let done = 0, failed = 0, cursor = 0;
    //  curl 通道：本机走 7890 代理时 Cloudflare 会挑战 Playwright 指纹，
    //  但 curl 直连 CDN 变换地址可正常下载（CI 出口不设本变量，沿用浏览器通道）。
    if (process.env.FC_ICON_CHANNEL === 'curl') {
      const proxy = process.env.FC_ICON_PROXY || '';
      async function worker() {
        while (true) {
          const i = cursor++;
          if (i >= todo.length) return;
          const t = todo[i];
          const out = path.join(IMG_DIR, t.file);
          // curl 输出走 stdout Buffer（不把含中文的目录路径传给原生 curl.exe，避免 (23) 写文件失败）
          const args = ['-sS', '-f', '-m', '30', '-H', 'Accept: image/webp,image/png,*/*'];
          if (proxy) args.push('-x', proxy);
          args.push(iconSrcUrlOf(t.imagePath));
          let ok = false, lastErr = null;
          for (let k = 1; k <= 3 && !ok; k++) {
            try {
              const buf = await new Promise((res, rej) =>
                cp.execFile('curl', args, { timeout: 35000, maxBuffer: 4 * 1024 * 1024, encoding: 'buffer' },
                  (e, stdout) => e ? rej(e) : res(stdout)));
              if (!buf || !buf.length) throw new Error('empty body');
              await sharp(buf).resize(80, 80, { fit: 'inside', withoutEnlargement: true })
                .webp({ quality: 85 }).toFile(out);
              ok = true;
            } catch (e) { lastErr = e; }
          }
          if (ok) done++;
          else { failed++; if (failed <= 5) console.log('[icons] 下载失败', t.file, (lastErr && lastErr.message) || lastErr); }
        }
      }
      await Promise.all(Array.from({ length: Math.min(CONC, todo.length) }, worker));
      console.log('[icons] curl 下载完成: 成功 ' + done + ' | 失败 ' + failed);
    } else {
      const proxy = process.env.FC_ICON_PROXY ? { server: process.env.FC_ICON_PROXY } : undefined;
      const browser = await chromium.launch({
        headless: true,
        proxy: proxy,
        args: ['--disable-blink-features=AutomationControlled', '--no-sandbox', '--disable-dev-shm-usage']
      });
      const ctx = await browser.newContext({ userAgent: UA, locale: 'en-US', viewport: { width: 1280, height: 800 } });
      const page = await ctx.newPage();
      const sink = new dl.ImgSink(page);
      try {
        await page.goto('https://www.fut.gg/', { waitUntil: 'domcontentloaded', timeout: 60000 });
        const probeFile = path.join(IMG_DIR, '_icon_probe.bin');
        let channel = await dl.probe(ctx, page, sink, iconSrcUrlOf(todo[0].imagePath), probeFile, UA);
        try { fs.unlinkSync(probeFile); } catch (e) { }
        if (!channel) throw new Error('图片下载通道不可用');
        const order = channel === 'A' ? ['A', 'B', 'C'] : channel === 'B' ? ['B', 'C', 'A'] : ['C', 'B', 'A'];
        const pick = (ch, url, file, tmo) =>
          ch === 'A' ? dl.methodA(ctx, url, file, UA)
            : ch === 'B' ? dl.methodB(page, url, file)
              : sink.fetch(url, file, tmo);
        async function worker() {
          while (true) {
            const i = cursor++;
            if (i >= todo.length) return;
            const t = todo[i];
            const raw = path.join(IMG_DIR, t.file + '.raw');
            const out = path.join(IMG_DIR, t.file);
            let ok = false, lastErr = null;
            for (const ch of order) {
              try { await pick(ch, iconSrcUrlOf(t.imagePath), raw, 60000); ok = true; break; }
              catch (e) { lastErr = e; }
            }
            if (ok) {
              try {
                await sharp(raw).resize(80, 80, { fit: 'inside', withoutEnlargement: true })
                  .webp({ quality: 85 }).toFile(out);
                fs.unlinkSync(raw);
                done++;
              } catch (e) { ok = false; lastErr = e; }
            }
            if (!ok) { failed++; if (failed <= 5) console.log('[icons] 下载失败', t.file, (lastErr && lastErr.message) || lastErr); }
          }
        }
        await Promise.all(Array.from({ length: Math.min(CONC, todo.length) }, worker));
        console.log('[icons] 下载完成: 成功 ' + done + ' | 失败 ' + failed);
      } finally { await browser.close(); }
    }
  }

  // 3) 云端已存在检查（分批 getTempFileURL，失败安全退化为全部上传）
  const existed = new Set();
  for (let i = 0; i < tasks.length; i += BATCH) {
    const chunk = tasks.slice(i, i + BATCH);
    try {
      const r = await app.getTempFileURL({ fileList: chunk.map(t => prefix + t.file) });
      const list = (r && r.fileList) || [];
      list.forEach((it, j) => {
        if (it && (it.status === 0 || it.code === 'SUCCESS' || it.code === 'success' || it.code === 0 || it.tempFileURL)) {
          existed.add(chunk[j].file);
        }
      });
    } catch (e) { console.warn('[icons] 存在性查询失败，按全量上传退化:', e.message); break; }
  }
  const uploadNames = tasks.map(t => t.file).filter(f => {
    if (existed.has(f)) return false;
    try { return fs.existsSync(path.join(IMG_DIR, f)); } catch (e) { return false; }
  });
  console.log('[icons] 云端已存在 ' + existed.size + '/' + tasks.length + ' → 待上传 ' + uploadNames.length);
  let upDone = 0, upFail = 0, cursor = 0;
  const upOk = new Set();
  async function uploader() {
    while (true) {
      const i = cursor++;
      if (i >= uploadNames.length) return;
      const f = uploadNames[i];
      let ok = false, lastErr = null;
      for (let t = 1; t <= MAX_TRY && !ok; t++) {
        try {
          await app.uploadFile({ cloudPath: cloudPath(f), fileContent: fs.readFileSync(path.join(IMG_DIR, f)) });
          ok = true;
        } catch (e) { lastErr = e; await sleep(1000 * t); }
      }
      if (ok) { upDone++; upOk.add(f); }
      else { upFail++; console.error('[icons] 上传失败', f, (lastErr && lastErr.message) || lastErr); }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONC, uploadNames.length) }, uploader));
  console.log('[icons] 上传完成: 成功 ' + upDone + ' | 失败 ' + upFail);

  // 4) 写增量 manifest 与端上映射：只写「云端确实存在」的图标（已存在或本次上传成功）
  const present = new Set([].concat(Array.from(existed), Array.from(upOk)));
  for (const t of tasks) {
    if (present.has(t.file)) man[t.file] = { name: t.name, kind: t.kind, imagePath: t.imagePath };
  }
  fs.mkdirSync(path.dirname(MANIFEST), { recursive: true });
  fs.writeFileSync(MANIFEST, JSON.stringify(man));
  const appMap = { nation: {}, league: {}, club: {} };
  for (const kind of ['nation', 'league', 'club']) {
    for (const name of Object.keys(byKind[kind])) {
      const f = byKind[kind][name];
      if (present.has(f)) appMap[kind][name] = f;
    }
  }
  fs.mkdirSync(path.dirname(APP_MAP), { recursive: true });
  fs.writeFileSync(APP_MAP, JSON.stringify(appMap));
  console.log('[icons] 映射已写 ' + APP_MAP + ' | '
    + ['nation', 'league', 'club'].map(k => k + ':' + Object.keys(appMap[k]).length).join(' / '));
  console.log('ENTITY_ICONS_OK files=' + tasks.length + ' uploaded=' + upDone);
}

if (require.main === module) {
  main().catch(e => { console.error('[icons] 失败:', e); process.exit(1); });
}
module.exports = { iconKeyOf, iconFileNameOf, iconSrcUrlOf, collectEntities };
