// 正式抓取：fut.gg 的 SBC 与 Evolutions 数据。
// 机制与 fetch_ci.js 完全一致：真实 Chromium 过 Cloudflare → 页面内 fetch 探端点。
// 数据源（r11/r12/r13 探查已坐实）：
//   Evolutions = r2.fut.gg/{ver}/manifest.json 的 active-evolutions / all-evolutions 静态 CDN（hash 空 = 无数据）
//   SBC 列表   = https://www.fut.gg/api/fut/sbc/{ver}?page=N （分页；详情已内嵌在列表的 challenges/awards 里）
// 输出：
//   cloud-data/fc{ver}/sbcs.json        { ver, totalCount, fetchedAt, sets:[...] }
//   cloud-data/fc{ver}/evolutions.json   { ver, fetchedAt, active:[...], all:[...] }
// 用法：
//   node scripts/scrape_sbc_evolutions.js --ver 27
//   node scripts/scrape_sbc_evolutions.js --ver 26 --out cloud-data/fc26
// 失败语义：单个数据源抓取失败不致命（记录 errors[]），只把成功的部分写出；CF 完全没过才 exit 1。

const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const UA = process.env.CF_UA || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36';

// ---- 参数 ----
function parseArgs(argv) {
  const o = { ver: parseInt(process.env.FC_VER, 10) || 27 };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--ver') { o.ver = parseInt(argv[++i], 10) || 27; }
    else if (a === '--out') { o.out = argv[++i]; }
    else if (a === '--no-evo') { o.noEvo = true; }
    else if (a === '--no-sbc') { o.noSbc = true; }
  }
  if (!o.out) o.out = path.resolve(__dirname, '..', 'cloud-data', 'fc' + o.ver);
  return o;
}
const ARGS = parseArgs(process.argv);
const VER = ARGS.ver;

const sleep = ms => new Promise(r => setTimeout(r, ms));

// 验证模式：PROBE_OUT=1 时把输出额外写进 probe/ 目录，便于从 CI artifact 读回核验
// （正式接入每日管线时不需要此开关，数据落 cloud-data/fc{ver}/ 即可）。
const PROBE_OUT = process.env.PROBE_OUT === '1' || process.env.PROBE_OUT === 'true';
const PROBE_DIR = path.resolve(__dirname, '..', 'probe');
function maybeProbe(name, obj) {
  if (PROBE_OUT && obj) {
    if (!fs.existsSync(PROBE_DIR)) fs.mkdirSync(PROBE_DIR, { recursive: true });
    fs.writeFileSync(path.join(PROBE_DIR, name), JSON.stringify(obj, null, 2));
    console.log('  [probe] 已额外写出 probe/' + name);
  }
}

// 空字符串的 MD5（r2.fut.gg 用此表示「该数据集为空」）
const EMPTY_HASH = 'd7517139';

(async () => {
  if (!fs.existsSync(ARGS.out)) fs.mkdirSync(ARGS.out, { recursive: true });

  const browser = await chromium.launch({
    headless: true,
    args: ['--disable-blink-features=AutomationControlled', '--no-sandbox', '--disable-dev-shm-usage']
  });
  const ctx = await browser.newContext({
    userAgent: UA,
    locale: 'en-US',
    viewport: { width: 1280, height: 800 },
    timezoneId: 'America/New_York'
  });
  const page = await ctx.newPage();
  page.on('console', m => { const t = m.text(); if (/error|fail/i.test(t)) console.log('[browser]', t); });

  console.log('打开 fut.gg 过 Cloudflare ...');
  // R108 复盘：入口 goto 没有任何重试，曾因 runner 出口 DNS/路由瞬时抖动（约 1.5 分钟）+ CF 边缘 502
  // 直接 FATAL。后面 CF 轮询已自带 30 次×3s 重试，唯独这一步漏了。这里补 2~3 次重试（间隔 15s）。
  const GOTO_MAX_RETRIES = 3;          // 最多 3 次重试（共 4 次尝试）
  const GOTO_RETRY_INTERVAL = 15000;   // 15s，落在 10~20s 区间
  let gotoOk = false;
  let gotoLastErr = null;
  for (let attempt = 1; attempt <= GOTO_MAX_RETRIES + 1; attempt++) {
    try {
      await page.goto('https://www.fut.gg/sbc/', { waitUntil: 'domcontentloaded', timeout: 60000 });
      gotoOk = true;
      if (attempt > 1) console.log(`page.goto 成功（第 ${attempt} 次尝试，前面 ${attempt - 1} 次失败已自动重试）`);
      break;
    } catch (e) {
      gotoLastErr = e;
      if (attempt <= GOTO_MAX_RETRIES) {
        console.error(`page.goto 第 ${attempt}/${GOTO_MAX_RETRIES + 1} 次失败：${e.message}；${GOTO_RETRY_INTERVAL / 1000}s 后重试`);
        await sleep(GOTO_RETRY_INTERVAL);
      }
    }
  }
  if (!gotoOk) {
    console.error(`page.goto 重试 ${GOTO_MAX_RETRIES} 次仍失败，放弃。最后错误：${gotoLastErr && gotoLastErr.message}`);
    await browser.close();
    process.exit(1);
  }

  // 轮询 SBC 列表第 1 页，直到 200 —— 既验证 CF 通关、又确认 SBC 端点可达
  let passed = false;
  const probeUrl = `https://www.fut.gg/api/fut/sbc/${VER}?page=1`;
  for (let i = 0; i < 30; i++) {
    let status = -1;
    try {
      status = await page.evaluate(async (u) => {
        try { const r = await fetch(u, { headers: { Accept: 'application/json' } }); return r.status; }
        catch (e) { return -1; }
      }, probeUrl);
    } catch (e) { status = -2; }
    if (status === 200) { passed = true; console.log(`Cloudflare 已通过（第 ${i + 1} 次尝试），SBC 端点可达`); break; }
    if (status === 404) { console.log('SBC 端点 404（该版本可能尚未上线 SBC）——继续等 CF，但视为未过'); break; }
    console.log(`等待 Cloudflare 挑战解除... status=${status} (${i + 1}/30)`);
    await page.waitForTimeout(3000);
  }
  if (!passed) {
    // 404 不算「没过 CF」——可能是该版本无 SBC；但若连 200 都没拿到，视为 CF 没过
    console.error('未能确认 Cloudflare 通过（SBC 端点未返回 200）。退出。');
    await browser.close();
    process.exit(1);
  }

  const errors = [];
  const fetchedAt = new Date().toISOString();

  // ---------- SBC 列表（分页）----------
  let sbcs = null;
  if (!ARGS.noSbc) {
    try {
      sbcs = await page.evaluate(async (ver) => {
        const BASE = `https://www.fut.gg/api/fut/sbc/${ver}`;
        const sleep = ms => new Promise(r => setTimeout(r, ms));
        const sets = [];
        let page = 1, totalPages = 1, totalCount = 0;
        while (page <= totalPages) {
          const r = await fetch(`${BASE}?page=${page}`, { headers: { Accept: 'application/json' } });
          if (!r.ok) throw new Error(`SBC page ${page} status=${r.status}`);
          const j = await r.json();
          const arr = Array.isArray(j.data) ? j.data : [];
          sets.push(...arr);
          if (typeof j.totalPages === 'number') totalPages = j.totalPages;
          if (typeof j.totalCount === 'number') totalCount = j.totalCount;
          console.log(`  SBC page ${page}/${totalPages} +${arr.length} (累计 ${sets.length}/${totalCount || '?'})`);
          page++;
          if (page <= totalPages) await sleep(400); // 轻微限速，避免触发风控
        }
        return { ver: String(ver), totalCount, totalPages, count: sets.length, sets };
      }, VER);
      sbcs.fetchedAt = fetchedAt;
      console.log(`SBC 完成：totalCount=${sbcs.totalCount} 实抓 ${sbcs.count} 组`);
      fs.writeFileSync(path.join(ARGS.out, 'sbcs.json'), JSON.stringify(sbcs, null, 2));
      maybeProbe('sbcs.json', sbcs);
    } catch (e) {
      errors.push({ source: 'sbc', message: e.message });
      console.error('SBC 抓取失败：', e.message);
    }
  }

  // ---------- Evolutions ----------
  // R(2026-12-20)：r2.fut.gg 的 /manifest.json 在浏览器内 fetch 持续被 Cloudflare 拦
  // （TypeError: Failed to fetch，连跑 3 次 CI 全中招，但脚本吞错仍报 success ⇒ 静默断更）。
  // 改走 fut.gg 前端同源的 S3 直连域名（从其 bundle 挖出，AWS 直连无 CF challenge），
  // Node 原生 fetch 即可，不再依赖浏览器上下文；r2 保留兜底。
  // 输出形状不变：{ ver, manifestKeys, activeHash, allHash, active[], all[], fetchedAt }
  let evo = null;
  if (!ARGS.noEvo) {
    const crypto = require('crypto');
    const md5 = s => crypto.createHash('md5').update(s).digest('hex').slice(0, 8);
    const keyOf = { 'active-evolutions': 'active', 'all-evolutions': 'all' };
    const S3_BASE = `https://s3.eu-west-2.amazonaws.com/game-assets.fut.gg/${VER}/cdn-data`;
    const R2_BASE = `https://r2.fut.gg/${VER}`;

    // 取一份列表：先 S3 直连，失败再 r2（在浏览器页内 fetch）。返回 { list, hash }。
    async function fetchList(key) {
      const s3Url = `${S3_BASE}/${key}.json`;
      try {
        const r = await fetch(s3Url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(30000) });
        if (r.ok) {
          const txt = await r.text();
          const arr = JSON.parse(txt);
          const list = Array.isArray(arr) ? arr : (arr.data || []);
          console.log(`  ${key} [S3]: ${list.length} 条`);
          return { list, hash: md5(txt) };
        }
        console.error(`  ${key} [S3] status=${r.status}，尝试 r2 兜底`);
      } catch (e) {
        console.error(`  ${key} [S3] 失败：${e.message}，尝试 r2 兜底`);
      }
      // 兜底：r2 静态 CDN（浏览器页内 fetch，可能仍被 CF 拦）
      const out = await page.evaluate(async ({ base, key }) => {
        const sleep = ms => new Promise(r => setTimeout(r, ms));
        const mr = await fetch(`${base}/manifest.json`, { headers: { Accept: 'application/json' } });
        if (!mr.ok) throw new Error(`manifest status=${mr.status}`);
        const manifest = await mr.json();
        const hash = manifest[key];
        if (!hash || hash === 'd7517139') return { list: [], hash: hash || '' };
        const r = await fetch(`${base}/${key}.v1.${hash}.json`, { headers: { Accept: 'application/json' } });
        if (!r.ok) throw new Error(`${key} status=${r.status}`);
        const arr = await r.json();
        await sleep(300);
        return { list: Array.isArray(arr) ? arr : (arr.data || []), hash };
      }, { base: R2_BASE, key });
      console.log(`  ${key} [r2]: ${out.list.length} 条`);
      return out;
    }

    try {
      const out = { ver: String(VER), manifestKeys: [], active: [], all: [] };
      const a = await fetchList('active-evolutions');
      out.active = a.list; out.activeHash = a.hash;
      const b = await fetchList('all-evolutions');
      out.all = b.list; out.allHash = b.hash;
      out.manifestKeys = ['active-evolutions', 'all-evolutions'];
      if (!out.all.length) throw new Error('进化数据为空（S3 与 r2 均未取到）');
      evo = out;
      evo.fetchedAt = fetchedAt;
      console.log(`Evolutions 完成：active=${evo.active.length} all=${evo.all.length}`);
      fs.writeFileSync(path.join(ARGS.out, 'evolutions.json'), JSON.stringify(evo, null, 2));
      maybeProbe('evolutions.json', evo);
    } catch (e) {
      errors.push({ source: 'evolutions', message: e.message });
      console.error('Evolutions 抓取失败：', e.message);
    }
  }

  await browser.close();

  const summary = {
    ver: VER,
    fetchedAt,
    sbc: sbcs ? { totalCount: sbcs.totalCount, count: sbcs.count } : (ARGS.noSbc ? 'skipped' : 'failed'),
    evolutions: evo ? { active: evo.active.length, all: evo.all.length } : (ARGS.noEvo ? 'skipped' : 'failed'),
    errors
  };
  fs.writeFileSync(path.join(ARGS.out, 'sbc_evo_summary.json'), JSON.stringify(summary, null, 2));
  maybeProbe('sbc_evo_summary.json', summary);
  console.log('===== 抓取摘要 =====');
  console.log(JSON.stringify(summary, null, 2));
  if (errors.length) { console.error('存在抓取错误，但已写出成功部分'); }
})().catch(e => { console.error('FATAL', e); process.exit(1); });
