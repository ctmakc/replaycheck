// Renders public/img/og.png (1200x630) from the site fonts and the real run receipt.
// PLAYWRIGHT=/path/to/node_modules/playwright node scripts/render-og.mjs
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT || 'playwright');
const b64 = (f) => readFileSync(f).toString('base64');
const html = `<!doctype html><html><head><style>
@font-face{font-family:RH;src:url(data:font/woff2;base64,${b64('public/fonts/red-hat-display-latin.woff2')}) format("woff2");font-weight:300 900}
@font-face{font-family:AZ;src:url(data:font/woff2;base64,${b64('public/fonts/azeret-mono-latin.woff2')}) format("woff2");font-weight:100 900}
html,body{margin:0;width:1200px;height:630px;background:#121410;color:#E6E2D3;overflow:hidden}
.l{position:absolute;left:64px;top:64px;width:560px}
.brand{display:flex;align-items:center;gap:14px;font:800 30px/1 RH}
.brand img{width:44px;height:44px;border-radius:6px}
h1{font:800 64px/1 RH;letter-spacing:-.04em;margin:56px 0 18px}
.k{font:300 36px/1.1 RH;color:#FFC93C;margin:0 0 30px}
.m{font:500 19px/1.6 AZ;color:#9A9C8C}
.m b{color:#FFC93C;font-weight:500}
.r{position:absolute;right:56px;top:56px;width:500px;background:#1B1E17;border:1px solid #2C3025;border-radius:4px;padding:16px}
.r img{display:block;width:100%}
</style></head><body>
<div class="l"><div class="brand"><img src="data:image/png;base64,${b64('public/logo.png')}">ReplayCheck</div>
<h1>Replay your users' flows after every release.</h1><p class="k">Pay per call, on Celo.</p>
<div class="m">buys browser + checks over x402<br>sells one run for <b>0.05 USDC</b><br>replaycheck.mmix.biz</div></div>
<div class="r"><img src="data:image/webp;base64,${b64('public/img/run-receipt.webp')}"></div>
</body></html>`;
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1200, height: 630 } });
await page.setContent(html, { waitUntil: 'load' });
await page.evaluate(() => document.fonts.ready);
await page.screenshot({ path: 'public/img/og.png', type: 'png' });
await browser.close();
console.log('public/img/og.png');
