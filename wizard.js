// wizard.js — 雙擊執行用的互動介面 (中文提示由 Node 處理,穩定不受 cmd 編碼影響)
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

// 自行緩衝 line 事件,避免「管線輸入時 readline 連續送出多行、來不及接」的經典問題。
// 這樣互動輸入與管線輸入 (測試) 都能正確運作。
const buffered = [];
let waiter = null;
let closed = false;
rl.on('line', (l) => { if (waiter) { const w = waiter; waiter = null; w(l); } else buffered.push(l); });
rl.on('close', () => { closed = true; if (waiter) { const w = waiter; waiter = null; w(null); } });
const ask = (q) => {
  process.stdout.write(q);
  if (buffered.length) return Promise.resolve(buffered.shift());
  if (closed) return Promise.resolve(null);
  return new Promise((res) => { waiter = res; });
};
const yes = (s) => /^(y|yes|是|好)/i.test((s ?? '').trim());        // 預設否
const no = (s) => /^(n|no|否|不)/i.test((s ?? '').trim());          // 預設是

async function main() {
  console.log('='.repeat(60));
  console.log('  失效連結檢測工具 (Broken Link Checker)');
  console.log('='.repeat(60));

  while (true) {
    console.log('');
    const urlIn = await ask('請輸入要檢查的網址 (直接按 Enter 離開): ');
    let url = (urlIn ?? '').trim();
    if (!url) break;
    if (!/^https?:\/\//i.test(url)) url = 'https://' + url; // 沒打 http 就自動補上

    const depth = ((await ask('爬取深度 (Enter = 無限,或輸入數字如 3): ')) ?? '').trim();
    const maxp = ((await ask('最多爬幾頁 (Enter = 預設 500): ')) ?? '').trim();
    const ignoreRobots = yes(await ask('整站掃描?(無視網站的 robots.txt 限制) (y/N): '));
    const gentle = !no(await ask('溫和模式?(放慢速度,較不會被封鎖,建議掃別人的站) (Y/n): '));

    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const report = join(here, `report_${ts}.html`);
    const args = [join(here, 'linkrot.js'), url, '--report', report];
    if (depth) args.push('--depth', depth);
    if (maxp) args.push('--max-pages', maxp);
    if (ignoreRobots) args.push('--ignore-robots');
    if (gentle) args.push('--concurrency', '3', '--delay', '300', '--timeout', '25000');

    console.log(`\n開始檢查: ${url}`);
    console.log(`模式: ${ignoreRobots ? '整站掃描(無視 robots.txt)' : '遵守 robots.txt'}` +
                ` · ${gentle ? '溫和模式' : '一般速度'}`);
    console.log(`報告會輸出到: ${report}`);
    console.log('-'.repeat(60));

    await new Promise((resolve) => {
      const child = spawn(process.execPath, args, { stdio: 'inherit' });
      child.on('close', resolve);
      child.on('error', (e) => { console.error('無法啟動檢查程式:', e.message); resolve(); });
    });

    console.log('-'.repeat(60));
    // 自動用預設瀏覽器打開報告
    spawn('cmd', ['/c', 'start', '', report], { stdio: 'ignore', detached: true }).unref();
    console.log('檢查完成,已開啟報告。\n');
  }

  rl.close();
  console.log('\n再見!');
}

main();
