// 进化专属稀有度目录（2026-12-31）：从 fut.gg /evolutions/ SSR 内嵌数据自动解析
// 名称 / 官方底图 / 配色三要素，供 CI 增量下载并与活跃进化的 rarity_id 取交集后发布
// 小程序端动态字典 evolab_rarity —— 以后上线新稀有度不需要手工维护映射、不需要发版。
//
// 依据：fut.gg /evolutions/ 页面内嵌两类片段（与 rarityEaId 同号，实测 10 档齐全）：
//   · rarityName:"…",rarityEaId:137,textColor:"ffdf92",overallColor:"…",lineColor:"014332"
//   · 2027/rarities-level-0-large/137.<ea内容hash>.png
// 底图命名沿用 images.js 的 16 位内容指纹口径（fc27/images/rarity_<hash>.webp）。
// 纯函数模块，无网络/云依赖，可被 test/ 直接 require。
'use strict';

// 兼容 Next.js flight 数据的两种序列化：rarityName:"…" 与 "rarityName":"…"（键名可带引号、冒号后可有空格）
const RARITY_RE = /"?rarityName"?\s*:\s*"([^"]+)"\s*,\s*"?rarityEaId"?\s*:\s*(\d+)\s*,\s*"?textColor"?\s*:\s*"([^"]+)"\s*,\s*"?overallColor"?\s*:\s*"([^"]+)"\s*,\s*"?lineColor"?\s*:\s*"([^"]+)"/g;
const IMG_RE = /2027\/rarities-level-0-large\/(\d+)\.([0-9a-f]+)\.png/gi;

function hexLum(hex) {
  const s = String(hex || '').trim();
  if (!/^[0-9a-f]{6}$/i.test(s)) return 128;
  const r = parseInt(s.slice(0, 2), 16), g = parseInt(s.slice(2, 4), 16), b = parseInt(s.slice(4, 6), 16);
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

// 按 fut.gg 官方 textColor / lineColor 推导分层卡配色：
// 亮色文字 → 暗底（白字 + 官方深色胶囊 + 阴影 + 浅绿增益）；
// 深色文字 → 亮底（深色字 + 金色胶囊 + 无阴影 + 深绿增益）。
function themeOf(textColor, lineColor) {
  const tc = String(textColor || '').replace(/^#/, '').trim();
  const lc = String(lineColor || '').replace(/^#/, '').trim();
  const light = hexLum(tc) >= 170;
  const tcOk = /^[0-9a-f]{6}$/i.test(tc);
  const lcOk = /^[0-9a-f]{6}$/i.test(lc);
  return {
    c: tcOk ? '#' + tc : (light ? '#f8fafc' : '#2d2410'),
    fill: lcOk ? '#' + lc : (light ? 'rgba(15,23,42,0.72)' : '#e1be5d'),
    green: light ? '#4ade80' : '#15803d',
    shadow: light
  };
}

function parseEvoRarityHtml(html, imgLib) {
  const s = String(html || '');
  const dir = {};
  const imgs = {};
  let m;
  RARITY_RE.lastIndex = 0;
  while ((m = RARITY_RE.exec(s))) {
    const id = Number(m[2]);
    if (!dir[id]) dir[id] = { name: m[1], textColor: m[3], overallColor: m[4], lineColor: m[5] };
  }
  IMG_RE.lastIndex = 0;
  while ((m = IMG_RE.exec(s))) {
    const id = Number(m[1]);
    if (!imgs[id]) imgs[id] = m[0];
  }
  const out = {};
  Object.keys(dir).forEach(function (k) {
    const id = Number(k);
    const imagePath = imgs[id];
    if (!imagePath || !imgLib) return;
    const fk = imgLib.rarityFileKeyOf(imagePath);
    if (!fk) return;
    const th = themeOf(dir[id].textColor, dir[id].lineColor);
    out[k] = {
      id: id,
      name: dir[id].name,
      imagePath: imagePath,
      key: fk,
      file: imgLib.rarityFileNameOf(imagePath),
      c: th.c, fill: th.fill, green: th.green, shadow: th.shadow
    };
  });
  return out;
}

// 只发布活跃进化真用到的 rarity_id（id → {n,f,c,fill,green,shadow}）；
// 历史档一旦随新进化重新上线，rarityIds 会自动包含它，目录里命中即带出。
function buildCatalogMap(catalog, rarityIds) {
  const out = {};
  const ids = rarityIds instanceof Set ? Array.from(rarityIds) : Object.keys(rarityIds || {});
  ids.forEach(function (raw) {
    const id = Number(raw);
    const e = catalog && catalog[id];
    if (!e || !e.name || !e.file) return;
    out[String(id)] = { n: e.name, f: e.file, c: e.c, fill: e.fill, green: e.green, shadow: !!e.shadow };
  });
  return out;
}

module.exports = { parseEvoRarityHtml: parseEvoRarityHtml, themeOf: themeOf, buildCatalogMap: buildCatalogMap };
