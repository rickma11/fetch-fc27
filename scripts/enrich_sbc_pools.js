// SBC 奖池「选择球员」富集（2026-12-21 改为全自动规则解析版）。
//
// 旧版问题：① 只拉 fut.gg pool 第 1 页（30 条）→ 大池被截断；② fut.gg 部分池未按规则过滤
// （Year in Review 时间窗），原样落库 ⇒ 端上「挑选球员列表」名单错、右上角数量错。
//
// 新流程（全自动，无人工规则表）：
//   1. 分页拉全 pool（page=1..N 直到 next 为空/收满 total）
//   2. 解析 set.description（sbc_pick_rule.js 的有限语法，7 类子句）→ 可执行谓词
//   3. 求值过滤（时间窗 / 发布渠道 / 排除 SBC 类型 / 总评 / 排除 Hero·Icon）
//   4. 仅 kind=pick 写回 choicePlayers + pickMeta；kind=pack（Upgrade 开包类）不写 choicePlayers
//      （2026-12-21 方案 A：端上旧版不再把这些「开包可能开出」误展示成挑选名单）
//   5. 自校验不通过（issues 非空）⇒ 不写 choicePlayers（端上隐藏该块）+ CI 日志告警「待扩语法」
//
// 数据流：
//   scrape_sbc_evolutions.js 写 sbcs.json（含 set.pool.id/slug、set.createdAt、set.awards）
//        ↓ 本脚本（独立步骤，continue-on-error）
//   回填 choicePlayers / pickMeta 进 sbcs.json
//        ↓ upload_sbcs.js 整文档 upsert 上云（自动带 choicePlayers/pickMeta）
//   端上 utils/sbcs.js#playerAwardsOf 读 choicePlayers 自动消费（数量 = playerAwards.length 自动正确）
//
// 真实 API（CI 实测）：GET https://www.fut.gg/api/fut/players/v2/{ver}/?pool_id={poolId}&page={page}
//   返回 {"data":[...], "total":N, "next":2|null}
//
// 用法：
//   node scripts/enrich_sbc_pools.js --ver 27
//   node scripts/enrich_sbc_pools.js --ver 27 --out cloud-data/fc27
//   ENRICH_OFFLINE_DIR=xxx node scripts/enrich_sbc_pools.js --ver 27 --offline   # 离线调试：池读本地 pool_<id>.json，不开浏览器
//
// 失败语义：单个 pool 抓取失败不致命（记 errors，继续下一个；该 SBC 不写 choicePlayers ⇒ 端上隐藏）；
//           CF 没过才 exit 1。幂等：重复跑覆盖 choicePlayers。

'use strict';
const fs = require('fs');
const path = require('path');
const pickRule = require('./sbc_pick_rule');

const UA = process.env.CF_UA || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36';

function parseArgs(argv) {
  const o = { ver: parseInt(process.env.FC_VER, 10) || 27 };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--ver') { o.ver = parseInt(argv[++i], 10) || 27; }
    else if (a === '--out') { o.out = argv[++i]; }
    else if (a === '--offline') { o.offline = true; }
  }
  if (!o.out) o.out = path.resolve(__dirname, '..', 'cloud-data', 'fc' + o.ver);
  return o;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// 经 CF 上下文分页拉全 pool：循环 page 直到 next 为空 / 收满 total / 空页。
async function fetchPoolAll(page, ver, poolId) {
  return page.evaluate(async ({ ver, id }) => {
    const out = [];
    let total = null, pages = 0;
    for (let p = 1; p <= 12; p++) {
      let r;
      try {
        r = await fetch(`https://www.fut.gg/api/fut/players/v2/${ver}/?pool_id=${id}&page=${p}`, { headers: { Accept: 'application/json' } });
      } catch (e) { break; }
      if (!r.ok) break;
      let j; try { j = JSON.parse(await r.text()); } catch (e) { break; }
      pages++;
      const arr = (j && Array.isArray(j.data)) ? j.data : [];
      if (total == null && j && typeof j.total === 'number') total = j.total;
      for (const it of arr) out.push(it);
      if (!arr.length || !j.next) break;
      if (total != null && out.length >= total) break;
    }
    return { items: out, total: total, pages: pages };
  }, { ver: ver, id: poolId });
}

function toChoicePlayer(p) {
  if (!p) return null;
  const eaId = p.eaId != null ? Number(p.eaId) : null;
  if (!eaId) return null;
  const name = String(p.commonName || p.cardName || p.name || '').trim();
  if (!name) return null;
  const rarity = String(p.rarityName || p.rarity && p.rarity.name || '').trim();
  return {
    eaId: eaId,
    baseEaId: p.basePlayerEaId != null ? Number(p.basePlayerEaId) : null,
    overall: Number(p.overall) || 0,
    name: name,
    rarity: rarity,
    // 胶囊配色随品质：传奇=白蓝、英雄=紫、其余（OTW/金卡等）=金
    rarityCls: p.isIcon ? 'icon' : (p.isHero ? 'hero' : 'gold'),
    position: String(p.position || '')
  };
}

function dedupByEaId(items) {
  const seen = new Set();
  const out = [];
  (items || []).forEach(function (it) {
    const k = it && it.eaId != null ? Number(it.eaId) : null;
    if (k == null || seen.has(k)) return;
    seen.add(k); out.push(it);
  });
  return out;
}

// 发布反查表：awards[].playerEaId（单人 SBC）优先；其余用「pick SBC 的池成员」补
// （Player Pick 的候选卡经 pick SBC 发布，awards 无 playerEaId → 不补的话 YiR 类规则会把它们误判 no-release-sbc）。
function buildEnhancedReleaseMap(sets, poolRawBySetId) {
  const map = pickRule.buildReleaseMap(sets);
  (sets || []).forEach(function (s) {
    if (!s || !s.pool || !s.pool.id) return;
    const parsed = pickRule.parseRule(s.name, s.description, {});
    if (parsed.kind !== 'pick') return;
    const raw = poolRawBySetId.get(String(s._id != null ? s._id : s.id)) || [];
    raw.forEach(function (it) {
      const k = Number(it.eaId);
      if (map[k] == null) map[k] = { id: String(s._id != null ? s._id : s.id), name: String(s.name || ''), createdAt: s.createdAt || '' };
    });
  });
  return map;
}

// 核心编排（可单测）：给定 sets、拉池函数、refTs → 就地改 sets，返回摘要。
async function enrichSets(sets, fetchPoolRaw, opts) {
  const o = opts || {};
  const refTs = o.refTs || Date.now();
  const poolSets = sets.filter(s => s && s.pool && s.pool.id);

  // Pass 1：拉全所有池
  const poolRawBySetId = new Map();
  const fetchErrors = [];
  for (const s of poolSets) {
    const sid = String(s._id != null ? s._id : s.id);
    try {
      const res = await fetchPoolRaw(s.pool.id);
      poolRawBySetId.set(sid, dedupByEaId(res && res.items ? res.items : []));
    } catch (e) {
      fetchErrors.push({ id: sid, poolId: s.pool.id, message: String(e && e.message || e) });
      poolRawBySetId.set(sid, []);
    }
    if (o.slowMs && o.slowMs > 0) await sleep(o.slowMs);
  }

  // Pass 2：解析 + 过滤 + 写回
  const releaseMap = buildEnhancedReleaseMap(sets, poolRawBySetId);
  const report = { total: poolSets.length, pick: 0, pack: 0, written: 0, hidden: [], issues: [], excluded: [], fetchErrors: fetchErrors };

  for (const s of poolSets) {
    const id = String(s._id != null ? s._id : s.id);
    const raw = poolRawBySetId.get(id) || [];
    const parsed = pickRule.parseRule(s.name, s.description, { refTs: refTs });

    if (!raw.length) {
      delete s.choicePlayers;
      report.hidden.push({ id: id, name: s.name, reason: 'pool-empty' });
      continue;
    }

    if (parsed.kind === 'pack') {
      // 方案 A：开包类不写 choicePlayers（不是挑选名单）；仅留元信息
      delete s.choicePlayers;
      s.pickMeta = { kind: 'pack', poolTotal: raw.length, parser: pickRule.PARSER_VERSION };
      report.pack++;
      continue;
    }

    report.pick++;
    const res = pickRule.applyRule(parsed, raw, releaseMap, { refTs: refTs });
    if (!res.ok) {
      delete s.choicePlayers;
      s.pickMeta = { kind: 'pick', poolTotal: raw.length, eligible: 0, error: res.issues, parser: pickRule.PARSER_VERSION };
      report.hidden.push({ id: id, name: s.name, reason: 'unverified:' + res.issues.join(',') });
      report.issues.push({ id: id, name: s.name, issues: res.issues, rule: String(s.description || '') });
      continue;
    }
    const cps = res.eligible.map(toChoicePlayer).filter(Boolean);
    s.choicePlayers = cps;
    s.pickMeta = {
      kind: 'pick',
      poolTotal: raw.length,
      eligible: cps.length,
      excluded: res.excluded.length,
      applied: res.applied,
      parser: pickRule.PARSER_VERSION
    };
    report.written++;
    if (res.excluded.length) {
      report.excluded.push({ id: id, name: s.name, poolTotal: raw.length, eligible: cps.length, excluded: res.excluded.map(e => ({ eaId: e.eaId, name: e.name, reason: e.reason })) });
    }
    if (res.warn && res.warn.length) console.log(`  ⚠️ [${id}] ${s.name} warn: ${res.warn.join(',')}`);
  }
  return report;
}

// ── CLI 入口 ──────────────────────────────────────────────────────────────
async function main() {
  const ARGS = parseArgs(process.argv);
  const VER = ARGS.ver;
  const OFFLINE_DIR = process.env.ENRICH_OFFLINE_DIR || '';

  const sbcsPath = path.join(ARGS.out, 'sbcs.json');
  if (!fs.existsSync(sbcsPath)) { console.error('找不到 ' + sbcsPath); process.exit(1); }
  const sbcs = JSON.parse(fs.readFileSync(sbcsPath, 'utf8'));
  const sets = Array.isArray(sbcs.sets) ? sbcs.sets : [];
  const targets = sets.filter(s => s && s.pool && s.pool.id);
  console.log(`sbcs.json 共 ${sets.length} 组，其中带 pool.id 的 SBC = ${targets.length} 组`);
  if (!targets.length) { console.log('无带 pool 的 SBC，跳过。'); process.exit(0); }

  let browser = null, page = null;
  let fetchPoolRaw;

  if (OFFLINE_DIR) {
    console.log(`[offline] 池数据读自 ${OFFLINE_DIR}（不开浏览器）`);
    fetchPoolRaw = async (poolId) => {
      const f = path.join(OFFLINE_DIR, 'pool_' + poolId + '.json');
      const j = JSON.parse(fs.readFileSync(f, 'utf8'));
      return { items: j.data || [], total: j.total, pages: 1 };
    };
  } else {
    const { chromium } = require('playwright');
    browser = await chromium.launch({
      headless: true,
      args: ['--disable-blink-features=AutomationControlled', '--no-sandbox', '--disable-dev-shm-usage']
    });
    const ctx = await browser.newContext({ userAgent: UA, locale: 'en-US', viewport: { width: 1280, height: 800 }, timezoneId: 'America/New_York' });
    page = await ctx.newPage();
    page.on('console', m => { const t = m.text(); if (/error|fail/i.test(t)) console.log('[browser]', t); });

    console.log('打开 fut.gg 过 Cloudflare ...');
    await page.goto('https://www.fut.gg/sbc/', { waitUntil: 'domcontentloaded', timeout: 60000 });
    let passed = false;
    const probeUrl = `https://www.fut.gg/api/fut/sbc/${VER}?page=1`;
    for (let i = 0; i < 30; i++) {
      let status = -1;
      try {
        status = await page.evaluate(async (u) => {
          try { const r = await fetch(u, { headers: { Accept: 'application/json' } }); return r.status; } catch (e) { return -1; }
        }, probeUrl);
      } catch (e) { status = -2; }
      if (status === 200) { passed = true; console.log(`Cloudflare 已通过（第 ${i + 1} 次）`); break; }
      if (status === 404) break;
      console.log(`等待 CF... status=${status} (${i + 1}/30)`);
      await page.waitForTimeout(3000);
    }
    if (!passed) { console.error('CF 未通过，退出。'); await browser.close(); process.exit(1); }

    fetchPoolRaw = async (poolId) => fetchPoolAll(page, VER, poolId);
  }

  const refTs = Date.parse(sbcs.fetchedAt || '') || Date.now();
  let report;
  try {
    report = await enrichSets(sets, fetchPoolRaw, { refTs: refTs, slowMs: OFFLINE_DIR ? 0 : 350 });
  } finally {
    if (browser) await browser.close();
  }

  fs.writeFileSync(sbcsPath, JSON.stringify(sbcs, null, 2));

  console.log('\n===== 富集摘要 =====');
  console.log(JSON.stringify({
    ver: VER, parser: pickRule.PARSER_VERSION, fetchedAt: sbcs.fetchedAt || '',
    poolSets: report.total, pick: report.pick, pack: report.pack, written: report.written,
    hidden: report.hidden, issues: report.issues, fetchErrors: report.fetchErrors,
    excluded: report.excluded.map(e => ({ id: e.id, name: e.name, poolTotal: e.poolTotal, eligible: e.eligible, excluded: e.excluded }))
  }, null, 2));
  if (report.issues.length) {
    console.log('\n⚠️ [待扩语法] 以下 pick 类 SBC 规则解析未通过，已隐藏名单（不写 choicePlayers），请扩展 sbc_pick_rule.js 语法：');
    report.issues.forEach(x => console.log(`   [${x.id}] ${x.name} → ${x.issues.join(',')} | 规则: ${x.rule}`));
  }
  console.log(`已写回 ${sbcsPath}`);
}

if (require.main === module) {
  main().catch(e => { console.error('FATAL', e); process.exit(1); });
}

module.exports = { enrichSets: enrichSets, toChoicePlayer: toChoicePlayer, dedupByEaId: dedupByEaId, buildEnhancedReleaseMap: buildEnhancedReleaseMap };
