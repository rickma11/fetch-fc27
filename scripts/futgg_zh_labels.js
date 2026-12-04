'use strict';
// fut.gg 官方简体中文标签抓取（2026-12-03 纳入 fetch-fc27）
//
// 实测结论：/zh-cn/api/... 会 301 跳回同一份英文 API，中文不在那里。真正的中文是三套「标签表」：
//   1) GET /api/localization/{ver}/labels/zh-cn/  → {labels:{key:[en,zh]}}
//      · evolution.{eaId} / evolutionDescription.{eaId}（进化名 / 进化描述）
//   2) GET /api/fut/objectives/{ver}/groups?page=N + Accept-Language: zh-CN,zh;q=0.9
//      → 每页响应额外带 labels：objectiveGroup.* / objectiveGroupDescription.* /
//        objective.* / objectiveDescription.*
//   3) GET /api/fut/sbc/{ver}?page=N + 同一请求头
//      → sbcSet.* / sbcSetDescription.* / sbcChallenge.* / sbcChallengeDescription.* / sbcAward.* / sbcCategory.*
//
// 本模块只产出「英文原文 → 中文」映射，供 gen_objectives.js（任务数据）与 gen_dict_static.js（词典补缺）消费。
// 不含球员名：标签表无 player.*（实测 0/30），球员中文继续用 player_names_zh.json（规则 149）。
// 全部 best-effort：任一源失败只写 stats，不抛给调用方；调用方按「拿不到就维持原链路」处理。
//
// 代理：显式 FUTGG_PROXY > 环境 HTTPS_PROXY/HTTP_PROXY；CI 不设则直连（已实测直连可用）。
// 用法：
//   const z = require('./futgg_zh_labels.js');
//   const fetched = await z.fetchAll(27);
//   z.lookup(fetched.objectives, 'objectiveGroup', 220, 'Daily Objectives')  → '每日目标'
//   const maps = z.toDictMaps(fetched);  // {basic:{en:zh}, evolutions:{en:zh}, stats}

const { execFile } = require('child_process');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const ZH_HEADERS = ['-H', 'Accept-Language: zh-CN,zh;q=0.9'];
const HAN = /[\u3400-\u4dbf\u4e00-\u9fff]/;

function proxyArgs() {
  const p = process.env.FUTGG_PROXY || process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '';
  return p ? ['-x', p] : [];
}

// curl 子进程抓 JSON（node fetch 不读代理；fut.gg 按出口 IP 拦机房）
function curlJSON(url, tries, withZh) {
  tries = tries || 3;
  return new Promise(function (resolve, reject) {
    function attempt(n) {
      const args = ['-sL', '--compressed', '--max-time', '60', '-A', UA]
        .concat(withZh ? ZH_HEADERS : [])
        .concat(proxyArgs(), [url]);
      execFile('curl', args, { maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' }, function (err, stdout) {
        if (err) {
          if (n < tries) return setTimeout(function () { attempt(n + 1); }, 1000 * n);
          return reject(new Error('curl 退出 ' + err.code));
        }
        try { resolve(JSON.parse(stdout)); }
        catch (e) {
          if (n < tries) return setTimeout(function () { attempt(n + 1); }, 1000 * n);
          reject(new Error('JSON 解析失败: ' + String(stdout).slice(0, 120)));
        }
      });
    }
    attempt(1);
  });
}

// 分页列表：中文标签散落在每一页响应的 labels 里，必须逐页合并（只取第 1 页会漏大量条目）
async function pagedLabels(baseUrl, tries) {
  const first = await curlJSON(baseUrl + '?page=1', tries, true);
  const labels = Object.assign({}, first.labels || {});
  const pages = Number(first.totalPages) || 1;
  for (let p = 2; p <= pages; p++) {
    const r = await curlJSON(baseUrl + '?page=' + p, tries, true);
    Object.assign(labels, r.labels || {});
  }
  return { labels: labels, pages: pages, lang: first.labelsLanguage || '' };
}

async function fetchAll(ver) {
  ver = Number(ver || 27);
  const out = { ver: ver, global: {}, objectives: {}, sbcs: {}, stats: {} };
  try {
    const g = await curlJSON('https://www.fut.gg/api/localization/' + ver + '/labels/zh-cn/', 3);
    out.global = g.labels || {};
    out.stats.global = Object.keys(out.global).length;
  } catch (e) { out.stats.globalError = e.message; }
  try {
    const r = await pagedLabels('https://www.fut.gg/api/fut/objectives/' + ver + '/groups', 3);
    out.objectives = r.labels;
    out.stats.objLabels = Object.keys(r.labels).length;
    out.stats.objPages = r.pages;
    out.stats.objLang = r.lang;
  } catch (e) { out.stats.objError = e.message; }
  try {
    const r = await pagedLabels('https://www.fut.gg/api/fut/sbc/' + ver, 3);
    out.sbcs = r.labels;
    out.stats.sbcLabels = Object.keys(r.labels).length;
    out.stats.sbcPages = r.pages;
    out.stats.sbcLang = r.lang;
  } catch (e) { out.stats.sbcError = e.message; }
  return out;
}

// 按 eaId 精确取一条中英对照；英文原文必须与当前数据一致才认，防止 fut.gg 文案漂移后硬套错译。
function lookup(labels, prefix, eaId, rawEn) {
  if (eaId == null || !labels) return '';
  const v = labels[prefix + '.' + eaId];
  if (!Array.isArray(v) || v.length < 2) return '';
  const en = String(v[0] == null ? '' : v[0]).trim();
  const zh = String(v[1] == null ? '' : v[1]).trim();
  if (!en || !zh || en !== String(rawEn == null ? '' : rawEn).trim() || !HAN.test(zh)) return '';
  return zh;
}

// 从标签表提取「英文 → 中文」：只收真中文、排除 en===zh（人名/代号）。
function en2zh(labels, prefix) {
  const map = {};
  if (!labels) return map;
  const pre = prefix + '.';
  Object.keys(labels).forEach(function (k) {
    if (k.indexOf(pre) !== 0) return;
    const v = labels[k];
    if (!Array.isArray(v) || v.length < 2) return;
    const en = String(v[0] == null ? '' : v[0]).trim();
    const zh = String(v[1] == null ? '' : v[1]).trim();
    if (!en || !zh || en === zh || !HAN.test(zh)) return;
    if (!(en in map)) map[en] = zh;
  });
  return map;
}

// 词典补缺用：SBC 名称/描述/挑战/奖励/分类 + 任务组/任务名称描述 + 进化描述 → basic.map；
// 进化名 → evolutions.map。Gitee 已有键由调用方保护，本模块不做覆盖决策。
const BASIC_PREFIXES = [
  ['sbcSet', 'sbcs'], ['sbcSetDescription', 'sbcs'],
  ['sbcChallenge', 'sbcs'], ['sbcChallengeDescription', 'sbcs'],
  ['sbcAward', 'sbcs'], ['sbcCategory', 'sbcs'],
  ['objectiveGroup', 'objectives'], ['objectiveGroupDescription', 'objectives'],
  ['objective', 'objectives'], ['objectiveDescription', 'objectives'],
  ['evolutionDescription', 'global']
];

function toDictMaps(fetched) {
  fetched = fetched || {};
  const basic = {};
  const stats = {};
  BASIC_PREFIXES.forEach(function (pair) {
    const m = en2zh(fetched[pair[1]], pair[0]);
    stats[pair[0]] = Object.keys(m).length;
    Object.keys(m).forEach(function (k) { if (!(k in basic)) basic[k] = m[k]; });
  });
  const evolutions = {};
  const evo = en2zh(fetched.global, 'evolution');
  stats.evolution = Object.keys(evo).length;
  Object.keys(evo).forEach(function (k) { if (!(k in evolutions)) evolutions[k] = evo[k]; });
  stats.basicTotal = Object.keys(basic).length;
  return { basic: basic, evolutions: evolutions, stats: stats };
}

// 奖励名对照（2026-12-04）：从全局标签表提取 pack.* / item.* 的「英文奖励名 → 中文」，
// 供 gen_dict_static.js 的 AWARDS 段补缺。种子表已在 Gitee miniapp-dictionaries.json#AWARDS，
// 合并时 Gitee 已有键不动、这里只补新出现的奖励名（Gitee 优先、fut.gg 补缺，同 12-03 口径）。
function toAwardsMap(fetched) {
  fetched = fetched || {};
  const awards = {};
  const stats = {};
  ['pack', 'item'].forEach(function (prefix) {
    const m = en2zh(fetched.global, prefix);
    stats[prefix] = Object.keys(m).length;
    Object.keys(m).forEach(function (k) { if (!(k in awards)) awards[k] = m[k]; });
  });
  stats.total = Object.keys(awards).length;
  return { awards: awards, stats: stats };
}

module.exports = { fetchAll: fetchAll, lookup: lookup, toDictMaps: toDictMaps, toAwardsMap: toAwardsMap, curlJSON: curlJSON };
