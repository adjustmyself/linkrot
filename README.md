# linkrot — 整站失效連結檢測工具

類似 [brokenlinkcheck.com](https://www.brokenlinkcheck.com/) 的命令列版本。零依賴,只需要 Node 18+(建議 20+)。

從起始網址開始,沿著站內連結一頁頁爬取,收集所有連結(站內 + 站外),
逐一檢查 HTTP 狀態,最後列出所有失效連結,以及它們分別出現在哪些頁面。

## 快速開始

### 方式一:雙擊執行(Windows,免記指令)

直接雙擊 **`check.bat`**,依提示輸入網址即可。精靈會問你深度、頁數、是否整站掃描、是否溫和模式,跑完自動用瀏覽器打開報告,並可連續檢查下一個網站。

### 方式二:命令列

```powershell
node linkrot.js https://example.com
```

常用範例:

```powershell
# 限制深度與頁數,並輸出 HTML 報告
node linkrot.js https://example.com --depth 3 --max-pages 200 --report report.html

# 連圖片 / JS / CSS 等資源一起檢查,提高並行數
node linkrot.js https://example.com --include-assets --concurrency 20

# 只檢查站內連結、輸出 CSV(可用 Excel 開)
node linkrot.js https://example.com --no-external --report result.csv

# 溫和模式:整站掃描但放慢速度,較不會被封鎖
node linkrot.js https://example.com --ignore-robots --concurrency 3 --delay 300
```

## 選項

| 選項 | 說明 | 預設 |
|------|------|------|
| `--depth <n>` | 爬取深度,首頁為 0 | 無限 |
| `--max-pages <n>` | 最多爬取的站內頁面數 | 500 |
| `--concurrency <n>` | 同時檢查的連結數 | 10 |
| `--timeout <ms>` | 單一請求逾時毫秒 | 15000 |
| `--no-external` | 不檢查外部網站的連結 | (預設會檢查) |
| `--include-assets` | 連 img/script/css/iframe 等資源一起檢查 | 關 |
| `--report <檔案>` | 輸出報告,`.html` 或 `.csv` | 無 |
| `--user-agent <字串>` | 自訂 User-Agent | 瀏覽器 UA |
| `--retries <n>` | 失敗重試次數 | 1 |
| `--exclude <樣式>` | 排除符合樣式的網址,可用多次;支援 `*` 萬用字元 | 無 |
| `--ignore-robots` | 不遵守 robots.txt | (預設會遵守) |
| `--delay <ms>` | 每個請求之間間隔毫秒,搭配 `--concurrency 1` 最溫和 | 0 |
| `--quiet` | 只顯示摘要 | 關 |

### 排除規則範例

```powershell
# 略過登出連結與所有 facebook 連結
node linkrot.js https://example.com --exclude "*/logout*" --exclude "*facebook.com*"
```

有 `*` 時視為萬用字元比對整個網址;沒有 `*` 時視為「網址包含這段字串」。被排除的網址不會被檢查也不會被爬取。

## 運作方式

1. **爬取**:從起始網址開始 BFS,只沿著「同網域的 HTML 頁面」往下爬(到達 `--depth` 或 `--max-pages` 為止),並遵守 `robots.txt`(可用 `--ignore-robots` 關閉)。外部連結會被檢查但不會往下爬。
2. **檢查**:對每個唯一連結先送 `HEAD`,若伺服器不支援(405/501/403/400)則改用 `GET`。逾時或連線失敗會依 `--retries` 重試。
3. **報告**:任何非 2xx/3xx 狀態、逾時或連線錯誤都算失效,並附上該連結出現在哪些來源頁面。

## 離開碼(exit code)

- `0`:沒有失效連結
- `2`:有失效連結(方便接 CI / 排程判斷)
- `1`:參數錯誤或執行例外

## 常見問題

**Q:深度設無限,為什麼只撈到起始頁的連結、不往下爬?**
多半是該網站的 `robots.txt` 寫了 `Disallow: /`(禁止爬蟲抓取全站)。本工具預設會遵守 robots.txt,所以只檢查起始頁上的連結。此時畫面會顯示提醒。若要整站掃描,加上 `--ignore-robots`(請自行斟酌對方站方規範與法律)。

**Q:整站被回 403 / 掃不動?**
很多網站有 WAF,會擋掉「看起來像爬蟲」的 User-Agent。本工具預設已使用瀏覽器 UA;若仍被擋,可用 `--user-agent` 換一個字串,或用 `--delay` 放慢速度避免觸發封鎖。

## 備註

- HTML 連結是用正則抽取(非完整 DOM 解析),對絕大多數網站夠用;極少數異常標記可能漏抓。
- 有些網站會擋機器人(回 403/429),那是對方的防護,不一定代表連結真的壞掉。
- 請善用工具:掃自己的網站沒問題;掃別人的站請放慢速度並尊重 `robots.txt`。

## 授權

MIT License
