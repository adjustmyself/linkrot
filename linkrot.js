#!/usr/bin/env node
// linkrot.js — Broken Link Checker (整站爬取版)
// 零依賴,需要 Node 18+ (建議 20+)。用法見 README.md 或執行 `node linkrot.js --help`。

import { writeFileSync } from 'node:fs';

// ---------- 參數解析 ----------
function parseArgs(argv) {
  const opts = {
    startUrl: null,
    depth: Infinity,        // 爬取深度 (首頁為 0)
    maxPages: 500,          // 最多爬幾個站內頁面
    concurrency: 10,        // 同時檢查的連結數
    timeout: 15000,         // 單一請求逾時 (ms)
    checkExternal: true,    // 是否檢查外部連結的狀態 (不會往下爬)
    includeAssets: false,   // 是否連 img/script/css 等資源一起檢查
    report: null,           // 報告輸出路徑 (.html / .csv)
    // 預設用真實瀏覽器 UA:許多網站的 WAF 會擋掉「看起來像爬蟲」的 User-Agent (回 403)
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    retries: 1,             // 失敗重試次數
    quiet: false,           // 只印摘要
    exclude: [],            // 排除的網址樣式 (支援 * 萬用字元)
    respectRobots: true,    // 遵守 robots.txt
    delay: 0,               // 每個請求之間的間隔 (ms),避免觸發速率限制
  };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    switch (a) {
      case '--help': case '-h': opts.help = true; break;
      case '--depth': opts.depth = Number(next()); break;
      case '--max-pages': opts.maxPages = Number(next()); break;
      case '--concurrency': opts.concurrency = Number(next()); break;
      case '--timeout': opts.timeout = Number(next()); break;
      case '--no-external': opts.checkExternal = false; break;
      case '--include-assets': opts.includeAssets = true; break;
      case '--report': opts.report = next(); break;
      case '--user-agent': opts.userAgent = next(); break;
      case '--retries': opts.retries = Number(next()); break;
      case '--quiet': opts.quiet = true; break;
      case '--exclude': opts.exclude.push(next()); break;
      case '--ignore-robots': opts.respectRobots = false; break;
      case '--delay': opts.delay = Number(next()); break;
      default:
        if (a.startsWith('-')) { console.error(`未知選項: ${a}`); process.exit(1); }
        rest.push(a);
    }
  }
  opts.startUrl = rest[0] || null;
  return opts;
}

const HELP = `
Broken Link Checker — 整站失效連結檢測 (零依賴 CLI)

用法:
  node linkrot.js <起始網址> [選項]

範例:
  node linkrot.js https://example.com
  node linkrot.js https://example.com --depth 3 --max-pages 200 --report report.html
  node linkrot.js https://example.com --include-assets --concurrency 20

選項:
  --depth <n>          爬取深度,首頁為 0 (預設: 無限)
  --max-pages <n>      最多爬取的站內頁面數 (預設: 500)
  --concurrency <n>    同時檢查的連結數 (預設: 10)
  --timeout <ms>       單一請求逾時毫秒 (預設: 15000)
  --no-external        不檢查外部網站的連結
  --include-assets     連 img / script / css / iframe 等資源一起檢查
  --report <檔案>      輸出報告,副檔名 .html 或 .csv
  --user-agent <字串>  自訂 User-Agent
  --retries <n>        失敗重試次數 (預設: 1)
  --exclude <樣式>     排除符合樣式的網址,可用多次;支援 * 萬用字元
                       例: --exclude "*/logout*" --exclude "*facebook.com*"
  --ignore-robots      不遵守 robots.txt (預設會遵守)
  --delay <ms>         每個請求之間間隔毫秒,搭配 --concurrency 1 最溫和 (預設: 0)
  --quiet              只顯示摘要,不逐條印出
  -h, --help           顯示此說明
`;

// ---------- 工具函式 ----------
function normalizeUrl(url) {
  try {
    const u = new URL(url);
    u.hash = '';                       // 去掉錨點
    if (u.pathname === '') u.pathname = '/';
    return u.href;
  } catch { return null; }
}

function sameHost(a, b) {
  try { return new URL(a).host === new URL(b).host; } catch { return false; }
}

function isHttp(url) {
  return /^https?:\/\//i.test(url);
}

// 把萬用字元樣式 (含 *) 轉成正則。無 * 時視為「包含子字串」。
function patternToRegExp(pattern) {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return pattern.includes('*') ? new RegExp('^' + escaped + '$', 'i')
                               : new RegExp(escaped.replace(/^\.\*|\.\*$/g, ''), 'i');
}

function makeExcluder(patterns) {
  if (!patterns.length) return () => false;
  const regexes = patterns.map(patternToRegExp);
  return (url) => regexes.some(re => re.test(url));
}

// ---------- robots.txt ----------
// 取回並解析單一 origin 的 robots.txt,提供 isAllowed(url)。
async function loadRobots(origin, opts) {
  const empty = { isAllowed: () => true, loaded: false };
  if (!opts.respectRobots) return empty;
  let text;
  try {
    const res = await fetchWithTimeout(new URL('/robots.txt', origin).href, {
      redirect: 'follow',
      headers: { 'User-Agent': opts.userAgent },
    }, opts.timeout);
    if (!res.ok) return { ...empty, loaded: true }; // 沒有 robots = 全部允許
    text = await res.text();
  } catch {
    return { ...empty, loaded: false };
  }

  // 解析成各 user-agent 群組的 rules: { agent, rules:[{allow, path}] }
  const groups = [];
  let current = null;
  for (let line of text.split(/\r?\n/)) {
    line = line.replace(/#.*$/, '').trim();
    if (!line) continue;
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const field = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (field === 'user-agent') {
      if (!current || current.rules.length) { current = { agents: [], rules: [] }; groups.push(current); }
      current.agents.push(value.toLowerCase());
    } else if ((field === 'disallow' || field === 'allow') && current) {
      current.rules.push({ allow: field === 'allow', path: value });
    }
  }

  // 選出適用群組:優先精確符合 UA 的,其次 '*'
  const ua = opts.userAgent.toLowerCase();
  const specific = groups.find(g => g.agents.some(a => a !== '*' && a && ua.includes(a)));
  const star = groups.find(g => g.agents.includes('*'));
  const active = specific || star;
  if (!active) return { isAllowed: () => true, loaded: true };

  // 各規則轉正則 (robots 路徑支援 * 與 $)
  const rules = active.rules
    .filter(r => r.path !== '' || !r.allow) // 空 Disallow 代表全部允許
    .map(r => {
      const anchored = r.path.endsWith('$');
      const p = anchored ? r.path.slice(0, -1) : r.path;
      const re = new RegExp('^' + p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + (anchored ? '$' : ''));
      return { allow: r.allow, re, len: r.path.length };
    });

  const isAllowed = (url) => {
    let path;
    try { const u = new URL(url); path = u.pathname + u.search; } catch { return true; }
    let best = null; // 最長匹配規則勝出
    for (const r of rules) {
      if (r.re.test(path) && (!best || r.len > best.len)) best = r;
    }
    return best ? best.allow : true;
  };
  return { isAllowed, loaded: true };
}

// 還原 HTML 實體 (網址中常見 &amp;,以及數字實體如 &#38;)
function decodeEntities(s) {
  return s
    .replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"').replace(/&#0?39;/g, "'").replace(/&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, d) => { try { return String.fromCodePoint(+d); } catch { return _; } })
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => { try { return String.fromCodePoint(parseInt(h, 16)); } catch { return _; } });
}

// 從 HTML 抽出連結。回傳 [{ url, type }]
function extractLinks(html, baseUrl, includeAssets) {
  const found = [];
  const push = (raw, type) => {
    if (!raw) return;
    raw = decodeEntities(raw.trim());
    if (!raw || raw.startsWith('#')) return;
    if (/^(javascript:|mailto:|tel:|data:|blob:)/i.test(raw)) return;
    let abs;
    try { abs = new URL(raw, baseUrl).href; } catch { return; }
    if (!isHttp(abs)) return;
    found.push({ url: normalizeUrl(abs), type });
  };

  // <a href>, <area href>
  for (const m of html.matchAll(/<(?:a|area)\b[^>]*?\shref\s*=\s*("([^"]*)"|'([^']*)'|([^\s">]+))/gi)) {
    push(m[2] ?? m[3] ?? m[4], 'link');
  }

  if (includeAssets) {
    // src 屬性: img, script, iframe, source, video, audio, embed
    for (const m of html.matchAll(/<(?:img|script|iframe|source|video|audio|embed|track)\b[^>]*?\ssrc\s*=\s*("([^"]*)"|'([^']*)'|([^\s">]+))/gi)) {
      push(m[2] ?? m[3] ?? m[4], 'asset');
    }
    // <link href> (css 等)
    for (const m of html.matchAll(/<link\b[^>]*?\shref\s*=\s*("([^"]*)"|'([^']*)'|([^\s">]+))/gi)) {
      push(m[2] ?? m[3] ?? m[4], 'asset');
    }
  }
  return found;
}

function looksLikeHtml(contentType) {
  return !contentType || /text\/html|application\/xhtml/i.test(contentType);
}

// ---------- 請求檢查 ----------
// 統一的逾時 fetch:用 AbortController + clearTimeout,避免殘留計時器
// (殘留的 AbortSignal.timeout 計時器會在 Windows 上讓 process.exit 觸發斷言崩潰)。
async function fetchWithTimeout(url, options, timeout) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeout);
  try {
    return await fetch(url, { ...options, signal: ctrl.signal });
  } finally {
    clearTimeout(t);
  }
}

async function requestOnce(url, method, opts) {
  const res = await fetchWithTimeout(url, {
    method,
    redirect: 'follow',
    headers: { 'User-Agent': opts.userAgent, 'Accept': '*/*' },
  }, opts.timeout);
  return { status: res.status, ok: res.ok, contentType: res.headers.get('content-type'), finalUrl: res.url };
}

// 檢查單一 URL。先 HEAD,不支援就改 GET。回傳結果物件。
async function checkUrl(url, opts) {
  let lastErr = null;
  for (let attempt = 0; attempt <= opts.retries; attempt++) {
    try {
      let r = await requestOnce(url, 'HEAD', opts);
      // 有些伺服器對 HEAD 回 405/501/403,改用 GET 再試
      if ([405, 501, 403, 400].includes(r.status)) {
        r = await requestOnce(url, 'GET', opts);
      }
      return {
        url, status: r.status, ok: r.ok,
        contentType: r.contentType, finalUrl: r.finalUrl,
        broken: !r.ok, reason: r.ok ? '' : `HTTP ${r.status}`,
      };
    } catch (e) {
      lastErr = e;
      // 逾時或網路錯誤,重試前稍等
      if (attempt < opts.retries) await new Promise(r => setTimeout(r, 500));
    }
  }
  const reason = lastErr?.name === 'AbortError' ? '逾時 (timeout)' : (lastErr?.cause?.code || lastErr?.message || '連線失敗');
  return { url, status: 0, ok: false, broken: true, reason };
}

// 只對站內 HTML 頁面抓內容 (為了繼續爬)。
async function fetchHtml(url, opts) {
  try {
    const res = await fetchWithTimeout(url, {
      redirect: 'follow',
      headers: { 'User-Agent': opts.userAgent, 'Accept': 'text/html,*/*' },
    }, opts.timeout);
    const ct = res.headers.get('content-type');
    if (!looksLikeHtml(ct)) return { html: null, finalUrl: res.url };
    return { html: await res.text(), finalUrl: res.url };
  } catch {
    return { html: null, finalUrl: url };
  }
}

// ---------- 主流程 ----------
async function run(opts) {
  const start = normalizeUrl(opts.startUrl);
  if (!start || !isHttp(start)) {
    console.error('請提供有效的起始網址 (http/https)。');
    process.exit(1);
  }

  const t0 = Date.now();
  const isExcluded = makeExcluder(opts.exclude);
  const origin = new URL(start).origin;
  const robots = await loadRobots(origin, opts);
  if (opts.respectRobots && robots.loaded) process.stderr.write('已載入 robots.txt。\n');

  const crawlQueue = [{ url: start, depth: 0 }]; // 待爬的站內頁面
  const crawled = new Set();                     // 已爬頁面
  const sources = new Map();                     // url -> Set(出現在哪些頁面)
  const allLinks = new Set();                    // 所有待檢查的連結
  const results = new Map();                     // url -> 檢查結果

  const addSource = (link, from) => {
    if (!sources.has(link)) sources.set(link, new Set());
    if (from) sources.get(link).add(from);
  };
  let robotsBlocked = 0; // 因 robots.txt 而未往下爬的站內連結數

  // 第一階段:BFS 爬取站內頁面,蒐集所有連結
  process.stderr.write('開始爬取…\n');
  while (crawlQueue.length && crawled.size < opts.maxPages) {
    // 一次抓一批頁面 (並行)
    const batch = [];
    while (crawlQueue.length && batch.length < opts.concurrency && crawled.size + batch.length < opts.maxPages) {
      const item = crawlQueue.shift();
      if (crawled.has(item.url)) continue;
      crawled.add(item.url);
      batch.push(item);
    }
    if (!batch.length) break;

    await Promise.all(batch.map(async ({ url, depth }) => {
      const { html } = await fetchHtml(url, opts);
      if (!opts.quiet) process.stderr.write(`  [爬取 ${crawled.size}] ${url}\n`);
      if (!html) return;
      for (const { url: link, type } of extractLinks(html, url, opts.includeAssets)) {
        if (!link) continue;
        if (type === 'asset' && !opts.includeAssets) continue;
        if (isExcluded(link)) continue;              // 命中排除樣式:略過
        allLinks.add(link);
        addSource(link, url);
        // 站內 HTML 連結 → 排入續爬 (資源不爬;遵守 robots.txt)
        if (type === 'link' && sameHost(link, start) && depth < opts.depth && !crawled.has(link)) {
          if (robots.isAllowed(link)) crawlQueue.push({ url: link, depth: depth + 1 });
          else robotsBlocked++;
        }
      }
    }));
  }

  // 收斂待檢查清單:排除外部 (若 --no-external)
  let toCheck = [...allLinks];
  if (!opts.checkExternal) toCheck = toCheck.filter(u => sameHost(u, start));

  process.stderr.write(`\n爬取完成:${crawled.size} 個頁面,共 ${toCheck.length} 個連結待檢查。\n`);
  if (robotsBlocked > 0 && crawled.size <= 1) {
    process.stderr.write(`⚠ 此網站的 robots.txt 禁止爬蟲往下抓取,因此只檢查了起始頁上的連結。\n`);
    process.stderr.write(`  若要整站掃描,請加上 --ignore-robots (請自行斟酌對方站方規範)。\n`);
  }
  process.stderr.write('開始檢查連結…\n');

  // 第二階段:並行檢查所有連結狀態
  let done = 0;
  const queue = [...toCheck];
  async function worker() {
    while (queue.length) {
      const url = queue.shift();
      if (opts.delay > 0) await new Promise(r => setTimeout(r, opts.delay));
      const r = await checkUrl(url, opts);
      results.set(url, r);
      done++;
      if (!opts.quiet) {
        const tag = r.broken ? '✗' : '✓';
        process.stderr.write(`  [${done}/${toCheck.length}] ${tag} ${r.status || '---'} ${url}\n`);
      } else if (done % 25 === 0) {
        process.stderr.write(`  已檢查 ${done}/${toCheck.length}\n`);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, opts.concurrency) }, worker));

  // ---------- 匯整結果 ----------
  const broken = [...results.values()].filter(r => r.broken)
    .map(r => ({ ...r, sources: [...(sources.get(r.url) || [])] }))
    .sort((a, b) => (a.status - b.status) || a.url.localeCompare(b.url));

  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  printSummary({ crawled: crawled.size, checked: toCheck.length, broken, secs });

  if (opts.report) writeReport(opts.report, { start, crawled: crawled.size, checked: toCheck.length, broken, secs });

  // 用 exitCode 而非 process.exit():後者會在連線尚未關閉時於 Windows 觸發 libuv 斷言崩潰。
  process.exitCode = broken.length ? 2 : 0;
}

function printSummary({ crawled, checked, broken, secs }) {
  console.log('\n' + '='.repeat(60));
  console.log(`爬取頁面: ${crawled}   檢查連結: ${checked}   耗時: ${secs}s`);
  console.log(`失效連結: ${broken.length}`);
  console.log('='.repeat(60));
  if (!broken.length) { console.log('\n✓ 沒有發現失效連結!'); return; }
  console.log('');
  for (const b of broken) {
    console.log(`✗ [${b.status || 'ERR'}] ${b.reason}`);
    console.log(`  連結: ${b.url}`);
    const srcs = b.sources.slice(0, 5);
    for (const s of srcs) console.log(`  ↳ 出現在: ${s}`);
    if (b.sources.length > 5) console.log(`  ↳ …以及另外 ${b.sources.length - 5} 個頁面`);
    console.log('');
  }
}

// ---------- 報告輸出 ----------
function writeReport(path, data) {
  if (path.toLowerCase().endsWith('.csv')) {
    const rows = [['status', 'reason', 'broken_url', 'found_on']];
    for (const b of data.broken)
      for (const s of (b.sources.length ? b.sources : ['']))
        rows.push([b.status, b.reason, b.url, s]);
    const csv = rows.map(r => r.map(c => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\r\n');
    writeFileSync(path, '﻿' + csv, 'utf8'); // BOM 讓 Excel 正確辨識 UTF-8
  } else {
    writeFileSync(path, htmlReport(data), 'utf8');
  }
  console.log(`\n報告已輸出: ${path}`);
}

function esc(s) {
  return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

function htmlReport({ start, crawled, checked, broken, secs }) {
  const rows = broken.map(b => `
    <tr>
      <td class="st">${b.status || 'ERR'}</td>
      <td>${esc(b.reason)}</td>
      <td><a href="${esc(b.url)}" target="_blank" rel="noreferrer">${esc(b.url)}</a></td>
      <td>${b.sources.map(s => `<a href="${esc(s)}" target="_blank" rel="noreferrer">${esc(s)}</a>`).join('<br>')}</td>
    </tr>`).join('');
  return `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8">
<title>失效連結報告 — ${esc(start)}</title>
<style>
  body{font:14px/1.5 system-ui,"Segoe UI",sans-serif;margin:2rem;color:#1a1a1a}
  h1{font-size:1.3rem} .meta{color:#555;margin-bottom:1rem}
  table{border-collapse:collapse;width:100%} th,td{border:1px solid #ddd;padding:8px;text-align:left;vertical-align:top}
  th{background:#f4f4f4} .st{font-weight:700;color:#c0392b;white-space:nowrap}
  tr:nth-child(even){background:#fafafa} a{color:#2563eb;word-break:break-all}
  .ok{color:#16a34a;font-size:1.1rem}
</style></head><body>
<h1>失效連結報告</h1>
<div class="meta">
  起始網址: <a href="${esc(start)}">${esc(start)}</a><br>
  爬取頁面: ${crawled} · 檢查連結: ${checked} · 失效: <b>${broken.length}</b> · 耗時: ${secs}s<br>
  產生時間: ${new Date().toLocaleString()}
</div>
${broken.length
  ? `<table><thead><tr><th>狀態</th><th>原因</th><th>失效連結</th><th>出現於頁面</th></tr></thead><tbody>${rows}</tbody></table>`
  : `<p class="ok">✓ 沒有發現失效連結!</p>`}
</body></html>`;
}

// ---------- 進入點 ----------
const opts = parseArgs(process.argv.slice(2));
if (opts.help || !opts.startUrl) {
  console.log(HELP);
  process.exit(opts.help ? 0 : 1); // --help 視為正常;缺網址才算錯誤
}
run(opts).catch(e => { console.error('執行錯誤:', e); process.exitCode = 1; });
