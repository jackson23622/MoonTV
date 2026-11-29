/**
 * 反爬：按 User-Agent 识别嗅探 / 下载类浏览器和脚本爬虫（middleware 使用，纯函数便于测试）。
 *
 * 只能拦住按真实身份访问的客户端：改 UA 可以绕过，这是基于 UA 的拦截固有的限制。
 */

export type UaVerdict = 'ok' | 'sniffer' | 'bot';

/** 内置视频嗅探 / 一键下载 / 网盘转存的浏览器 */
export const SNIFFER_PATTERNS: RegExp[] = [
  /\bQuark(PC)?\//i, // 夸克（安卓 / iOS / 电脑版）
  /\bUCBrowser\//i, // UC
  /\bUCWEB/i,
  /\bUBrowser\//i, // UC 电脑版
  /\bM?QQBrowser\//i, // QQ 浏览器（微信 / QQ 内置浏览器见下方例外）
  /\bbaiduboxapp\//i, // 百度 App
  /\bbaidubrowser\//i,
  /\b2345Explorer\//i,
  /\bMb2345Browser\//i,
  /\bSogouMobileBrowser\//i, // 搜狗
  /\bMetaSr\b/i,
  /\bSE 2\.X MetaSr/i,
  /\bQihooBrowser\//i, // 360
  /\b360SE\b/i,
  /\b360EE\b/i,
  /\bXBrowser\//i, // X 浏览器
  /\bAlook\//i, // Alook（iOS 视频嗅探）
];

/** 带 QQ 浏览器内核标识、但本身没有嗅探下载功能的 App 内置浏览器 */
const SNIFFER_EXCEPTIONS: RegExp[] = [/\bMicroMessenger\//i, /\sQQ\/[\d.]+/];

/** 放行：电视客户端（React Native 默认 okhttp）、安卓系统组件 */
const ALLOWED_CLIENTS: RegExp[] = [/^okhttp\//i, /\bDalvik\//i];

/** 脚本、无头浏览器、搜索引擎与 AI 爬虫 */
export const BOT_PATTERNS: RegExp[] = [
  /\bcurl\//i,
  /\bwget\//i,
  /python/i, // python-requests、Python-urllib
  /\baiohttp\//i,
  /\bhttpx\//i,
  /scrapy/i,
  /\bgo-http-client\//i,
  /^java\//i,
  /apache-httpclient/i,
  /\bnode-fetch\//i,
  /\bundici\b/i,
  /^node$/i,
  /\baxios\//i,
  /postman/i,
  /\binsomnia\//i,
  /\blibwww-perl/i,
  /HeadlessChrome/i,
  /PhantomJS/i,
  /puppeteer/i,
  /playwright/i,
  /selenium/i,
  /GPTBot|ChatGPT-User|OAI-SearchBot|ClaudeBot|Claude-Web|anthropic-ai|CCBot|Bytespider|PerplexityBot|Amazonbot|Applebot|cohere-ai|Diffbot/i,
  /bot\b|spider|crawl|slurp/i,
];

export function classifyUserAgent(ua: string | null | undefined): UaVerdict {
  const s = (ua || '').trim();
  if (!s) return 'bot';
  if (ALLOWED_CLIENTS.some((re) => re.test(s))) return 'ok';
  if (
    SNIFFER_PATTERNS.some((re) => re.test(s)) &&
    !SNIFFER_EXCEPTIONS.some((re) => re.test(s))
  ) {
    return 'sniffer';
  }
  if (BOT_PATTERNS.some((re) => re.test(s))) return 'bot';
  return 'ok';
}

/** 不做 UA 检查的路径：电视直播订阅（各种播放器 UA）、定时任务、robots 等 */
export function isAntiCrawlExempt(pathname: string): boolean {
  return [
    '/tv/',
    '/api/cron',
    '/robots.txt',
    '/manifest.json',
    '/favicon.ico',
    '/icons/',
    '/logo.png',
  ].some((p) => pathname.startsWith(p));
}

/** 嗅探浏览器看到的提示页（独立 HTML，不加载站点任何脚本和接口） */
export function snifferBlockPage(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex, nofollow">
<title>请更换浏览器</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
    padding: 24px; background: #000; color: #f5f5f7;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Helvetica Neue", sans-serif; }
  .card { width: 100%; max-width: 360px; text-align: center; padding: 32px 24px 24px;
    border-radius: 20px; background: #1c1c1e; box-shadow: 0 20px 60px rgba(0,0,0,.5); }
  h1 { margin: 0 0 10px; font-size: 20px; font-weight: 600; letter-spacing: -.2px; }
  p { margin: 0; font-size: 14px; line-height: 1.6; color: rgba(235,235,245,.6); }
  button { margin-top: 24px; width: 100%; height: 44px; border: 0; border-radius: 12px;
    background: #0a84ff; color: #fff; font-size: 16px; font-weight: 600; }
  .tip { margin-top: 12px; font-size: 12px; min-height: 18px; }
</style>
</head>
<body>
  <div class="card">
    <h1>本站不支持当前浏览器</h1>
    <p>请复制链接，用 Safari、Chrome 或 Edge 打开。</p>
    <button id="copy">复制链接</button>
    <p class="tip" id="tip"></p>
  </div>
<script>
  document.getElementById('copy').onclick = function () {
    var url = location.href, tip = document.getElementById('tip');
    function done(ok) { tip.textContent = ok ? '已复制，请粘贴到其他浏览器打开' : url; }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url).then(function () { done(true); }, function () { done(false); });
    } else {
      var t = document.createElement('textarea'); t.value = url; document.body.appendChild(t); t.select();
      var ok = false; try { ok = document.execCommand('copy'); } catch (e) {} t.remove(); done(ok);
    }
  };
</script>
</body>
</html>`;
}
