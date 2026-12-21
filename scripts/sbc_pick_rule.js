'use strict';
// SBC 奖池规则「自动解析 + 求值过滤 + 自校验」（纯函数，无网络、无 IO）。
//
// 背景（2026-12-21）：enrich_sbc_pools.js 之前把 fut.gg pool 原样写进 choicePlayers：
//   ① 只拉第 1 页（30 条），大池被截断；② fut.gg 部分池未按规则过滤（Year in Review 时间窗）。
// 方案：不维护「逐 SBC 人工规则表」，改成有限语法解析 description → 可执行谓词 → 过滤，
//   并在 CI 里对 48 条真实规则全量自校验；解析不出/无法求值时由调用方「隐藏该 SBC 名单 + 告警」。
//
// 规则文本（EA 模板）只有 7 类子句：
//   1. 显式候选      between A, B, C and D                       → 池即候选（仅校验名单，不裁剪）
//   2. 活动系列集合  Destined for Glory, Future Stars, ...      → 池权威（fut.gg 已筛），不裁剪
//   3. 排除 Hero/Icon (not including Heroes) / (not including Icons) → rarityName 匹配
//   4. 总评门槛      rated 86 or higher / up to 88 / Max. 86 / 86+ → overall 比较
//   5. TOTW 周区间   from TOTW 1 to 6                            → 池权威（rarityName 无周次字段），不裁剪
//   6. 发布渠道+时间窗+排除 SBC 类型  released via select SBCs between Nov 6th and Dec 3rd
//                    (not including Base Icon, Base Hero or Squad Foundations SBCs)
//        → 用 sbcs_fc27.awards[].playerEaId 反查「发布该卡的 SBC」：时间窗按卡 createdAt(UTC)，
//          排除按发布 SBC 的 name 关键词。这是唯一实测出现池偏差的子句（5528 池含 12-04 卡）。
//   7. 类型          name 含 Pick → pick；否则 pack（开包类，方案 A：不写 choicePlayers）
//
// 自校验（不通过 ⇒ issues 非空 ⇒ 调用方不写 choicePlayers、CI 告警）：
//   - 出现 between 但既非候选名单也非日期窗        → unparsed-between
//   - 出现 not including 但排除项一个都没解析出来   → unparsed-exclusion
//   - 出现 released 但既无时间窗也无 releaseViaSbc → unparsed-release
//   - 有日期窗但某些成员缺 createdAt               → missing-date
//
// ⚠️ 不裁剪的「池权威」子句（活动系列集合 / TOTW 周区间 / 显式候选）：fut.gg 的 pool 本身
//   已是按这些规则筛好的集合（2026-12-21 抽查 5447 池 121 人全 6 系列 0 Hero、5548 池 137
//   人全 Base Icon、5319 池 71 人全 TOTW、5494 池全 Base/Ultimate Scream Hero 且 ≥86）。
//   唯一已知偏差是时间窗类，故只有可求值子句参与裁剪。

const PARSER_VERSION = 'sbc-pick-rule-v1';

const MONTHS = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7,
  august: 8, september: 9, october: 10, november: 11, december: 12,
  jan: 1, feb: 2, mar: 3, apr: 4, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12
};

function dayNum(s) {
  const m = /(\d{1,2})/.exec(String(s || ''));
  return m ? Number(m[1]) : 0;
}

// refTs：判定年份用（UTC 毫秒时间戳）。跨年窗（11月→1月）与「刚过去的上一个窗口」在此处理。
function resolveWindow(monthsDays, refTs) {
  const ref = new Date(refTs || Date.now());
  const y = ref.getUTCFullYear();
  const [startMd, endMd] = monthsDays;
  const mk = (md, yr, isEnd) => md ? Date.UTC(yr, md.m - 1, md.d, isEnd ? 23 : 0, isEnd ? 59 : 0, isEnd ? 59 : 0, isEnd ? 999 : 0) : null;
  let s = mk(startMd, y, false);
  let e = mk(endMd, y, true);
  if (s != null && e != null && e < s) e = mk(endMd, y + 1, true);       // 11月→1月 跨年窗
  // 窗口整体落在未来（例如 1 月跑、规则写的是去年 11-06~12-03）→ 往前挪一年
  if (s != null && s > refTs + 90 * 86400000) s = mk(startMd, y - 1, false);
  if (e != null && e > refTs + 90 * 86400000) e = mk(endMd, y - 1, true);
  return { start: s, end: e };
}

// 解析一条 SBC 的 name + description。返回：
//   { kind: 'pick'|'pack', clauses: {explicitCandidates?, window?, releaseViaSbc?, excludeSbcTypes[],
//     overallMin?, overallMax?, excludeHeroes?, excludeIcons?}, issues: [...] }
function parseRule(name, description, opts) {
  const o = opts || {};
  const nm = String(name || '');
  const desc = String(description || '');
  const text = nm + ' . ' + desc;
  const issues = [];
  const clauses = {};

  // 7. 类型：name/描述含 Pick → pick；否则 pack（开包类）
  const kind = /\bpick\b/i.test(nm) || /\bplayer pick\b/i.test(desc) || /\b1 of \d+\b/i.test(desc) ? 'pick' : 'pack';

  // 2. 日期窗：between <Mon> <D> and <Mon> <D> / up until <Mon> <D> / from <Mon> <D> to <Mon> <D>
  let startMd = null, endMd = null;
  let betweenDate = false;
  let m;
  m = /\bbetween\s+(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept|sep|oct|nov|dec)\.?\s*(\d{1,2})(?:st|nd|rd|th)?\s+and\s+(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept|sep|oct|nov|dec)\.?\s*(\d{1,2})(?:st|nd|rd|th)?/i.exec(desc);
  if (m) {
    betweenDate = true;
    startMd = { y: 0, m: MONTHS[m[1].toLowerCase()], d: dayNum(m[2]) };
    endMd = { y: 0, m: MONTHS[m[3].toLowerCase()], d: dayNum(m[4]) };
  }
  if (!m) {
    m = /\b(?:up until|until|before|up to)\s+(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept|sep|oct|nov|dec)\.?\s*(\d{1,2})(?:st|nd|rd|th)?/i.exec(desc);
    if (m) { endMd = { y: 0, m: MONTHS[m[1].toLowerCase()], d: dayNum(m[2]) }; }
  }

  // 1. 显式候选名单：非日期的 between ...（候选是 2~4 个人名）
  if (/\bbetween\b/i.test(desc) && !betweenDate) {
    const cm = /\bbetween\s+([^.()]+?)(?:\.|\(|$)/i.exec(desc);
    if (cm) {
      const list = cm[1].split(/,\s*(?:and\s+)?|\s+and\s+/).map(s => s.trim()).filter(Boolean);
      // 至少 2 项且不像日期/数字
      if (list.length >= 2 && !list.some(s => MONTHS[s.toLowerCase()] || /^\d+$/.test(s))) {
        clauses.explicitCandidates = list;
      } else {
        issues.push('unparsed-between');
      }
    } else {
      issues.push('unparsed-between');
    }
  }

  // 6. 发布渠道 / 时间窗 / 排除 SBC 类型
  if (/\breleased\b/i.test(desc)) {
    if (/\breleased\s+via\s+(?:select\s+)?SBCs?\b/i.test(desc)) clauses.releaseViaSbc = true;
    if (startMd || endMd) clauses.window = { startMd: startMd, endMd: endMd };
    if (!clauses.releaseViaSbc && !clauses.window) issues.push('unparsed-release');
  }
  const exSbc = /not including\s+([^()]+?)\s+SBCs?\b/i.exec(desc);
  if (exSbc) {
    clauses.excludeSbcTypes = exSbc[1].split(/,\s*(?:or\s+)?|\s+or\s+/).map(s => s.trim()).filter(Boolean);
  }

  // 3. 排除 Heroes / Icons（注意不能和 "not including ... SBCs" 混淆）
  if (/not including\s+heroes\b/i.test(desc)) clauses.excludeHeroes = true;
  if (/not including\s+icons\b/i.test(desc)) clauses.excludeIcons = true;
  if (/not including/i.test(desc) && !clauses.excludeHeroes && !clauses.excludeIcons && !clauses.excludeSbcTypes) {
    issues.push('unparsed-exclusion');
  }

  // 4. 总评门槛：name 的 "Max. 86" / "83+"，desc 的 "rated 86 or higher" / "rated 89 or lower" / "up to 88"
  let min = null, max = null;
  m = /\bmax\.?\s*(\d{2,3})\b/i.exec(nm);
  if (m) max = Number(m[1]);
  m = /(?:^|\s)(\d{2,3})\+\s/.exec(nm + ' ');
  if (m) min = Number(m[1]);
  m = /\brated\s+(\d{2,3})\s+or\s+higher\b/i.exec(desc);
  if (m) min = Number(m[1]);
  m = /\brated\s+(\d{2,3})\s+or\s+lower\b/i.exec(desc);
  if (m) max = Number(m[1]);
  m = /\bup to\s+(\d{2,3})\b/i.exec(desc);
  if (m) max = Number(m[1]);
  if (min != null) clauses.overallMin = min;
  if (max != null) clauses.overallMax = max;

  return { kind: kind, clauses: clauses, issues: issues };
}

// 对池成员求值。poolItems：fut.gg 原始 item（eaId/overall/rarityName/isHero/isIcon/createdAt...）。
// releaseMap：{ eaId: {id, name, createdAt} } —— 由 sbcs_fc27.awards[].playerEaId 反查。
// 返回 { ok, eligible, excluded:[{eaId,name,reason}], issues:[...], applied:[clauseName...] }
function applyRule(parsed, poolItems, releaseMap, opts) {
  const o = opts || {};
  const refTs = o.refTs || Date.now();
  const items = Array.isArray(poolItems) ? poolItems : [];
  const rel = releaseMap || {};
  const c = (parsed && parsed.clauses) || {};
  const issues = (parsed && parsed.issues ? parsed.issues.slice() : []);
  const applied = [];
  const excluded = [];
  const keep = [];

  let win = null;
  if (c.window) win = resolveWindow([c.window.startMd, c.window.endMd], refTs);

  const needRelease = !!(c.releaseViaSbc || win || (c.excludeSbcTypes && c.excludeSbcTypes.length));

  for (const it of items) {
    let drop = null;
    const rarity = String(it.rarityName || '');
    const ov = Number(it.overall) || 0;

    if (c.overallMin != null && ov < c.overallMin) drop = 'overall<' + c.overallMin;
    if (!drop && c.overallMax != null && ov > c.overallMax) drop = 'overall>' + c.overallMax;
    if (!drop && c.excludeHeroes && (/hero/i.test(rarity) || it.isHero)) drop = 'hero';
    if (!drop && c.excludeIcons && /icon/i.test(rarity)) drop = 'icon';

    if (!drop && needRelease) {
      const rs = rel[Number(it.eaId)];
      if (!rs) {
        // 规则说「released via select SBCs」/按发布 SBC 判定，但反查不到发布 SBC → 无法证明合格
        drop = 'no-release-sbc';
      } else {
        if (c.excludeSbcTypes && c.excludeSbcTypes.length) {
          const low = String(rs.name || '').toLowerCase();
          if (c.excludeSbcTypes.some(x => low.indexOf(String(x).toLowerCase()) >= 0)) drop = 'excluded-sbc-type';
        }
        if (!drop && win) {
          const t = Date.parse(it.createdAt || rs.createdAt || '');
          if (!isFinite(t)) { issues.push('missing-date'); drop = 'missing-date'; }
          else if ((win.start != null && t < win.start) || (win.end != null && t > win.end)) drop = 'out-of-window';
        }
      }
    }

    if (drop) excluded.push({ eaId: it.eaId, name: it.commonName || it.cardName || '', reason: drop, release: rel[Number(it.eaId)] ? rel[Number(it.eaId)].name : '', createdAt: it.createdAt || '' });
    else keep.push(it);
  }

  if (c.window) applied.push('window');
  if (c.releaseViaSbc) applied.push('releaseViaSbc');
  if (c.excludeSbcTypes && c.excludeSbcTypes.length) applied.push('excludeSbcTypes');
  if (c.overallMin != null || c.overallMax != null) applied.push('overall');
  if (c.excludeHeroes) applied.push('excludeHeroes');
  if (c.excludeIcons) applied.push('excludeIcons');
  if (c.explicitCandidates) applied.push('explicitCandidates(verify-only)');

  // 显式候选：校验池名单是否都在描述名单里（仅告警，不裁剪——池本身即候选）
  let verifyWarn = [];
  if (c.explicitCandidates && c.explicitCandidates.length) {
    const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, '');
    const cands = c.explicitCandidates.map(norm);
    const miss = items.filter(it => {
      const n = norm(it.commonName || it.cardName || '');
      return n && !cands.some(x => x === n || x.indexOf(n) >= 0 || n.indexOf(x) >= 0);
    });
    if (miss.length) verifyWarn.push('explicit-candidate-mismatch:' + miss.length);
  }

  const dedupIssues = [...new Set(issues)];
  return {
    ok: dedupIssues.length === 0,
    eligible: keep,
    excluded: excluded,
    issues: dedupIssues,
    warn: verifyWarn,
    applied: applied,
    window: win
  };
}

// 从 sbcs_fc27 文档集合构建「球员 eaId → 发布它的 SBC」反查表（awards[].playerEaId）。
function buildReleaseMap(docs) {
  const map = {};
  (docs || []).forEach(function (d) {
    if (!d) return;
    (d.awards || []).forEach(function (a) {
      if (a && a.playerEaId != null && map[Number(a.playerEaId)] == null) {
        map[Number(a.playerEaId)] = { id: String(d._id != null ? d._id : d.id), name: String(d.name || ''), createdAt: d.createdAt || '' };
      }
    });
  });
  return map;
}

module.exports = {
  PARSER_VERSION: PARSER_VERSION,
  parseRule: parseRule,
  applyRule: applyRule,
  buildReleaseMap: buildReleaseMap
};
