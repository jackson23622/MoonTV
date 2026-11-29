import { classifyUserAgent, isAntiCrawlExempt } from './anti-crawl';

const UA = {
  quarkAndroid:
    'Mozilla/5.0 (Linux; U; Android 13; zh-CN; 22081212C Build/TKQ1.220829.002) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/100.0.4896.58 Quark/6.11.2.531 Mobile Safari/537.36',
  quarkIos:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Quark/6.10.5.2085 Mobile',
  quarkPc:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/112.0.5615.50 Safari/537.36 QuarkPC/1.8.0.170',
  uc: 'Mozilla/5.0 (Linux; U; Android 12; zh-CN; V2148A Build/SP1A.210812.003) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/100.0.4896.58 UCBrowser/16.2.8.1300 Mobile Safari/537.36',
  qqBrowser:
    'Mozilla/5.0 (Linux; U; Android 13; zh-cn; PGEM10 Build/TP1A.220905.001) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/109.0.5414.86 MQQBrowser/14.6 Mobile Safari/537.36 COVC/046701',
  baidu:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 SP-engine/2.80.0 main%2F1.0 baiduboxapp/13.42.0.10 (Baidu; P2 16.6) NABar/1.0',
  sogou:
    'Mozilla/5.0 (Linux; Android 12; ...) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0 Mobile Safari/537.36 SogouMobileBrowser/5.39.6',
  qihoo:
    'Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/108.0.0.0 Safari/537.36 QIHU 360SE',
  wechat:
    'Mozilla/5.0 (Linux; Android 13; PGEM10 Build/TP1A.220905.001; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/111.0.5563.116 Mobile Safari/537.36 XWEB/5235 MMWEBSDK/20230805 MMWEBID/1234 MicroMessenger/8.0.42.2460(0x28002A35) WeChat/arm64 Weixin NetType/WIFI Language/zh_CN ABI/arm64 MQQBrowser/6.2',
  qqApp:
    'Mozilla/5.0 (Linux; Android 13; PGEM10 Build/TP1A.220905.001; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/109.0 MQQBrowser/6.2 TBS/046701 Mobile Safari/537.36 V1_AND_SQ_8.9.80_4614_YYB_D QQ/8.9.80.12440 NetType/WIFI',
  chrome:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  safari:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
  edge: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
  firefox:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 14.1; rv:132.0) Gecko/20100101 Firefox/132.0',
  tvClient: 'okhttp/4.9.2',
  curl: 'curl/8.5.0',
  python: 'python-requests/2.31.0',
  go: 'Go-http-client/2.0',
  headless:
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/120.0.0.0 Safari/537.36',
  gptbot:
    'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)',
  googlebot:
    'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
};

describe('classifyUserAgent', () => {
  it.each([
    'quarkAndroid',
    'quarkIos',
    'quarkPc',
    'uc',
    'qqBrowser',
    'baidu',
    'sogou',
    'qihoo',
  ] as const)('嗅探 / 下载类浏览器：%s', (k) => {
    expect(classifyUserAgent(UA[k])).toBe('sniffer');
  });

  it.each([
    'wechat',
    'qqApp',
    'chrome',
    'safari',
    'edge',
    'firefox',
    'tvClient',
  ] as const)('正常放行：%s', (k) => {
    expect(classifyUserAgent(UA[k])).toBe('ok');
  });

  it.each(['curl', 'python', 'go', 'headless', 'gptbot', 'googlebot'] as const)(
    '脚本 / 爬虫：%s',
    (k) => {
      expect(classifyUserAgent(UA[k])).toBe('bot');
    }
  );

  it('空 UA 视为脚本', () => {
    expect(classifyUserAgent('')).toBe('bot');
    expect(classifyUserAgent(null)).toBe('bot');
    expect(classifyUserAgent('   ')).toBe('bot');
  });
});

describe('isAntiCrawlExempt', () => {
  it('电视直播订阅、定时任务、robots 免检；页面和接口不免检', () => {
    expect(isAntiCrawlExempt('/tv/live.m3u')).toBe(true);
    expect(isAntiCrawlExempt('/api/cron')).toBe(true);
    expect(isAntiCrawlExempt('/robots.txt')).toBe(true);
    expect(isAntiCrawlExempt('/')).toBe(false);
    expect(isAntiCrawlExempt('/login')).toBe(false);
    expect(isAntiCrawlExempt('/api/search')).toBe(false);
  });
});
