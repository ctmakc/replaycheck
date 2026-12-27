// ReplayCheck as a paid service. This process is the upstream behind `buy gate paywall.yml`:
// the gate answers 402, verifies and settles the caller's USDC payment to the agent wallet,
// then forwards the request here. Each run in turn buys its browser sessions and inference
// from the buy gateway, so one customer payment fans out into paid calls to other services.
import { withCsp } from './csp.js';
import { createServer } from 'node:http';
import { mkdirSync, readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join, normalize, extname } from 'node:path';
import { createHash } from 'node:crypto';
import { gzipSync, brotliCompressSync, constants as zc } from 'node:zlib';
import { runTask } from './runner.js';
import { writeReport } from './report.js';
import { receipts } from './pay.js';
import { agentAccount } from './wallet.js';
import { network, ATTRIBUTION_CODE } from './config.js';

const PORT = Number(process.env.PORT || 8742);
if (!process.env.REPLAYCHECK_AGENT_ID && network().slug === 'celo' && existsSync('reports/mainnet-state.json')) {
  try { const st = JSON.parse(readFileSync('reports/mainnet-state.json', 'utf8')); if (st.agentId) process.env.REPLAYCHECK_AGENT_ID = String(st.agentId); } catch {}
}
const PUBLIC_BASE = process.env.REPLAYCHECK_PUBLIC_BASE || `http://127.0.0.1:${PORT}`;
const MAX_TASKS = 3, MAX_STEPS = 12;
// Free demo runs (Celo Sepolia only): one at a time, at most DEMO_PER_HOUR per hour.
const DEMO_PER_HOUR = Number(process.env.REPLAYCHECK_DEMO_PER_HOUR || 30);
let demoBusy = false; const demoTimes = [];

// Public site: pages, versioned assets (/img, /fonts get ?v=<hash> and a year of cache), robots/sitemap/llms/security.txt.
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.webp': 'image/webp', '.woff2': 'font/woff2', '.mp4': 'video/mp4', '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml; charset=utf-8' };
const SITE_HEADERS = { 'x-frame-options': 'DENY', 'cross-origin-opener-policy': 'same-origin', 'referrer-policy': 'strict-origin-when-cross-origin' };
const hash8 = (buf) => createHash('sha256').update(buf).digest('hex').slice(0, 10);
function packText(body) { const b = Buffer.from(body); return { raw: b, br: brotliCompressSync(b, { params: { [zc.BROTLI_PARAM_QUALITY]: 11 } }), gz: gzipSync(b, { level: 9 }) }; }
function buildSite() {
  const site = new Map();
  const add = (path, file, cache, body) => {
    const type = TYPES[extname(file)] || 'application/octet-stream';
    let data = body ?? readFileSync(file), csp;
    if (type === TYPES['.html']) ({ body: data, csp } = withCsp(String(data)));
    const text = /^(text|application\/xml)/.test(type);
    site.set(path, { type, cache, csp, ...(text ? packText(data) : { raw: data }) });
  };
  const versions = {};
  for (const dir of ['img', 'fonts']) for (const f of readdirSync(`public/${dir}`)) {
    const file = `public/${dir}/${f}`; versions[`/${dir}/${f}`] = hash8(readFileSync(file));
    add(`/${dir}/${f}`, file, 'public, max-age=31536000, immutable');
  }
  const css = readFileSync('public/site.css', 'utf8');
  const page = (file) => readFileSync(file, 'utf8')
    .replace('<!--CSS-->', `<style>\n${css}</style>`)
    .replace(/(["(])(\/(?:img|fonts)\/[A-Za-z0-9._-]+)(?=["')])/g, (m, q, u) => versions[u] ? `${q}${u}?v=${versions[u]}` : m);
  add('/', 'public/index.html', 'no-cache', page('public/index.html'));
  add('/how-it-works/', 'public/how-it-works.html', 'no-cache', page('public/how-it-works.html'));
  const nf = withCsp(page('public/404.html'));
  site.set('404', { ...site.get('/'), ...packText(nf.body), csp: nf.csp, type: TYPES['.html'], cache: 'no-cache' });
  for (const f of ['robots.txt', 'sitemap.xml', 'llms.txt']) add(`/${f}`, `public/${f}`, 'public, max-age=3600');
  add('/.well-known/security.txt', 'public/.well-known/security.txt', 'public, max-age=86400');
  add('/logo.png', 'public/logo.png', 'public, max-age=86400');
  add('/mmix-logo.png', 'public/mmix-logo.png', 'public, max-age=86400');
  add('/demo.mp4', 'public/demo.mp4', 'public, max-age=86400');
  return site;
}
const SITE = buildSite();
const REDIRECTS = { '/how-it-works': '/how-it-works/', '/index.html': '/', '/security.txt': '/.well-known/security.txt' };
function sendSite(req, res, entry, status = 200) {
  const ae = String(req.headers['accept-encoding'] || '');
  const enc = entry.br && /\bbr\b/.test(ae) ? 'br' : entry.gz && /\bgzip\b/.test(ae) ? 'gzip' : null;
  const body = enc === 'br' ? entry.br : enc === 'gzip' ? entry.gz : entry.raw;
  const h = { ...SITE_HEADERS, 'content-type': entry.type, 'cache-control': entry.cache, 'content-length': body.length };
  if (entry.csp) h['content-security-policy'] = entry.csp;
  if (entry.gz) h.vary = 'Accept-Encoding';
  if (enc) h['content-encoding'] = enc;
  res.writeHead(status, h); return res.end(req.method === 'HEAD' ? undefined : body);
}

async function readBody(req) { let raw = ''; for await (const c of req) { raw += c; if (raw.length > 64 * 1024) break; } return raw; }

async function replay(body, payer) {
  const runId = new Date().toISOString().replace(/[:.]/g, '-') + '-' + Math.random().toString(36).slice(2, 8);
  const outDir = join('reports', 'runs', runId);
  mkdirSync(outDir, { recursive: true });
  const before = receipts.length;
  const results = [];
  for (const t of body.tasks) results.push(await runTask(t, outDir));
  const runReceipts = receipts.slice(before);
  writeReport(outDir, { runId, network: network().slug, agent: agentAccount().address, agentId: process.env.REPLAYCHECK_AGENT_ID || null, attributionCode: ATTRIBUTION_CODE, payer, results, receipts: runReceipts });
  return {
    runId,
    network: network().slug,
    report: `${PUBLIC_BASE}/${outDir}/index.html`,
    reportBase: `${PUBLIC_BASE}/${outDir}`,
    passed: results.filter((r) => r.status === 'pass').length,
    total: results.length,
    results: results.map((r) => ({ id: r.id, name: r.name, status: r.status, error: r.error || null, checks: r.checks, screenshots: r.screenshots, final: r.final })),
    upstreamPaidCalls: runReceipts.map((r) => ({ provider: r.provider, capability: r.capability, usd: r.usd, txHash: r.txHash, explorer: r.explorer })),
  };
}

function validate(body) {
  const tasks = body?.tasks;
  if (!Array.isArray(tasks) || tasks.length === 0 || tasks.length > MAX_TASKS) return `tasks must be an array of 1..${MAX_TASKS}`;
  for (const [i, t] of tasks.entries()) {
    if (typeof t.startUrl !== 'string' || !/^https:\/\//.test(t.startUrl)) return `tasks[${i}].startUrl must be https`;
    if (!Array.isArray(t.steps) || t.steps.length > MAX_STEPS) return `tasks[${i}].steps must be an array of at most ${MAX_STEPS}`;
    if (!Array.isArray(t.expect) || t.expect.length === 0 || t.expect.length > 4) return `tasks[${i}].expect must have 1..4 checks`;
    t.id = String(t.id || `task-${i + 1}`).replace(/[^a-z0-9_-]/gi, '').slice(0, 40) || `task-${i + 1}`;
    t.name = String(t.name || t.id).slice(0, 200);
  }
  return null;
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'GET' && url.pathname === '/v1/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, agent: agentAccount().address, network: network().slug, agentId: process.env.REPLAYCHECK_AGENT_ID || null, attributionCode: ATTRIBUTION_CODE }));
  }
  if (req.method === 'GET' && url.pathname.startsWith('/reports/')) {
    const p = normalize(url.pathname).replace(/^\/+/, '');
    if (!p.startsWith('reports/') || !existsSync(p) || !statSync(p).isFile()) { res.writeHead(404); return res.end(); }
    const type = p.endsWith('.png') ? 'image/png' : p.endsWith('.json') ? 'application/json' : 'text/html; charset=utf-8';
    if (!type.startsWith('text/html')) { res.writeHead(200, { 'content-type': type }); return res.end(readFileSync(p)); }
    const page = withCsp(readFileSync(p, 'utf8'));
    res.writeHead(200, { 'content-type': type, 'content-security-policy': page.csp }); return res.end(page.body);
  }
  if ((req.method === 'GET' || req.method === 'HEAD') && REDIRECTS[url.pathname]) {
    res.writeHead(301, { ...SITE_HEADERS, location: REDIRECTS[url.pathname] + url.search }); return res.end();
  }
  if ((req.method === 'GET' || req.method === 'HEAD') && SITE.has(url.pathname) && url.pathname !== '404') return sendSite(req, res, SITE.get(url.pathname));
  if (req.method === 'POST' && (url.pathname === '/v1/replay' || url.pathname === '/demo/run')) {
    const demo = url.pathname === '/demo/run';
    const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (demo) {
      if (network().slug !== 'celo-sepolia') return send(403, { error: 'free demo runs only on the Celo Sepolia instance; use POST /v1/replay with x402' });
      const now = Date.now(); while (demoTimes.length && now - demoTimes[0] > 3600e3) demoTimes.shift();
      if (demoTimes.length >= DEMO_PER_HOUR) return send(429, { error: 'demo limit reached for this hour, try again later or pay per run over x402' });
      if (demoBusy) return send(429, { error: 'another demo run is in progress, try again in a minute' });
    }
    let body; try { body = JSON.parse(await readBody(req)); } catch { return send(400, { error: 'invalid json' }); }
    const err = validate(body);
    if (err) return send(400, { error: err });
    if (demo) { if (body.tasks.length > 1) return send(400, { error: 'demo runs take one task' }); demoBusy = true; demoTimes.push(Date.now()); }
    try { return send(200, await replay(body, demo ? 'demo' : (req.headers['x-payer'] || null))); }
    catch (e) { return send(500, { error: e.message }); }
    finally { if (demo) demoBusy = false; }
  }
  if ((req.method === 'GET' || req.method === 'HEAD') && !/^\/(v1|demo)\//.test(url.pathname)) return sendSite(req, res, SITE.get('404'), 404);
  res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"not found"}');
});
server.listen(PORT, '127.0.0.1', () => console.error(`[replaycheck] upstream on 127.0.0.1:${PORT} (${network().slug})`));
