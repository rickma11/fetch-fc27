// 只读探针（2026-12-31）：验证 CI runner 上哪条通道能从 fut.gg /evolutions/ 拿到稀有度目录。
// 不写文件、不调云、不改主线，仅打印各通道 status / html 长度 / 解析档数后退出。
// 用途：先确认「通道被挡」是否已解决，再决定是否把自动发现拆成独立 workflow。
// 用法：node scripts/evo_rarity_probe.js
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { chromium } = require('playwright');
const imgLib = require('./images');
const evoCatalog = require('./evo_rarity_catalog');

const UA = process.env.CF_UA || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36';
const EVO_URL = 'https://www.fut.gg/evolutions/';
const API_URL = 'https://www.fut.gg/api/fut/players/v2/27/?page=1';

function report(via, status, html) {
  const cat = evoCatalog.parseEvoRarityHtml(html, imgLib);
  const ids = Object.keys(cat).map(Number).sort((a, b) => a - b);
  console.log(`[probe] ${via} status=${status} html=${String(html || '').length} 解析=${ids.length} 档 ids=${ids.join(',')}`);
  return cat;
}

// 只作「比对打印」，绝不写回目录文件。
function diffExisting(cat) {
  const p = path.resolve(__dirname, '..', 'cloud-data', 'fc27', 'evo_rarity_catalog.json');
  let prev = {};
  try { prev = JSON.parse(fs.readFileSync(p, 'utf8')) || {}; } catch (e) { /* 无基线 */ }
  const added = Object.keys(cat).filter(k => !prev[k]);
  const removed = Object.keys(prev).filter(k => !cat[k]);
  console.log(`[probe] 与现有目录比对：现有 ${Object.keys(prev).length} 档，新增 ${added.length} 档，缺失 ${removed.length} 档`);
  if (added.length) console.log('[probe] 新增：' + added.map(k => k + ':' + cat[k].name).join(' | '));
  if (removed.length) console.log('[probe] 缺失：' + removed.join(','));
}

async function main() {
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

  // 与主线同一套 CF 通过流程：轮询同源 API 直到 200（cf_clearance 为 HttpOnly，只能靠实际请求探测）。
  console.log('[probe] 打开 fut.gg 过 Cloudflare ...');
  await page.goto('https://www.fut.gg/', { waitUntil: 'domcontentloaded', timeout: 60000 });
  let passed = false;
  for (let i = 0; i < 20; i++) {
    let status = 0;
    try {
      status = await page.evaluate(async (u) => {
        try { const r = await fetch(u, { headers: { Accept: 'application/json' } }); return r.status; }
        catch (e) { return -1; }
      }, API_URL);
    } catch (e) { status = -2; }
    if (status === 200) { console.log(`[probe] Cloudflare 已通过（第 ${i + 1} 次尝试）`); passed = true; break; }
    console.log(`[probe] 等待 Cloudflare 挑战解除... status=${status} (${i + 1}/20)`);
    await page.waitForTimeout(3000);
  }
  if (!passed) {
    console.error('[probe] 未能通过 Cloudflare，四条通道均无法验证');
    await browser.close();
    process.exit(10);
  }

  let ok = null;
  for (const via of ['page-fetch', 'curl', 'ctx.request', 'page.goto']) {
    try {
      let status = 0, html = '';
      if (via === 'page-fetch') {
        const r = await page.evaluate(async (u) => {
          const res = await fetch(u, { headers: { Accept: 'text/html,application/xhtml+xml' } });
          return { status: res.status, html: await res.text() };
        }, EVO_URL);
        status = r.status; html = r.html;
      } else if (via === 'curl') {
        const out = execFileSync('curl', [
          '-sSL', '--max-time', '90', '-A', UA,
          '-H', 'Accept: text/html,application/xhtml+xml',
          '-w', '\n__STATUS__%{http_code}', EVO_URL
        ], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
        const i = out.lastIndexOf('\n__STATUS__');
        if (i < 0) throw new Error('curl 未输出状态标记');
        status = Number(out.slice(i + 11).trim());
        html = out.slice(0, i);
      } else if (via === 'ctx.request') {
        const r = await ctx.request.get(EVO_URL, {
          headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml', Referer: 'https://www.fut.gg/' },
          timeout: 60000
        });
        status = r.status(); html = await r.text();
      } else {
        const r = await page.goto(EVO_URL, { waitUntil: 'load', timeout: 60000 });
        status = r ? r.status() : 0;
        html = await page.content();
      }
      const cat = report(via, status, html);
      if (Object.keys(cat).length > 0) { ok = { via, cat }; break; }
    } catch (e) {
      console.log(`[probe] ${via} 异常: ${(e && e.message) || e}`);
    }
  }
  await browser.close();
  if (!ok) {
    console.error('[probe] 四条通道均解析 0 档 —— 通道未闭环');
    process.exit(1);
  }
  console.log(`[probe] ✅ 通道闭环：${ok.via} 解析 ${Object.keys(ok.cat).length} 档`);
  diffExisting(ok.cat);
}

main().catch(e => { console.error('[probe] 致命异常:', e && e.stack || e); process.exit(1); });
