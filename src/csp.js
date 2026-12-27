// Content-Security-Policy for the HTML this service sends: inline scripts are allowed by their hash
// (computed from the page as served, so an edited script never gets blocked), plus a Trusted Types
// default policy. No unsafe-inline, no https:.
import { createHash } from 'node:crypto';

const TT = `<script>
/* Trusted Types (CSP require-trusted-types-for): one default policy for the site.
   HTML with scripts or inline handlers is refused; script URLs only from this site, Google tag and Cloudflare. */
(function () {
  var t = window.trustedTypes;
  if (!t || !t.createPolicy) return;
  var bad = /<script\\b|<[a-z][^>]*[\\s"'\\/]on[a-z]+\\s*=|(?:href|src|action)\\s*=\\s*["']?\\s*javascript:/i;
  var ok = [location.origin, 'https://www.googletagmanager.com', 'https://static.cloudflareinsights.com'];
  t.createPolicy('default', {
    createHTML: function (s) { return bad.test(s) ? null : s; },
    createScriptURL: function (s) { return ok.indexOf(new URL(s, location.href).origin) > -1 ? s : null; }
  });
})();
</script>`;

export function withCsp(html) {
  const body = html.replace(/<meta charset=[^>]*>/i, (m) => `${m}\n${TT}`);
  const hashes = new Set();
  for (const [, attrs, code] of body.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (/\ssrc\s*=|application\/(ld\+)?json/i.test(attrs)) continue;
    hashes.add(`'sha256-${createHash('sha256').update(code.replace(/\r\n/g, '\n')).digest('base64')}'`);
  }
  const csp = [
    `script-src 'self' ${[...hashes].join(' ')} https://www.googletagmanager.com https://static.cloudflareinsights.com`,
    "object-src 'none'", "base-uri 'self'", "frame-ancestors 'none'", "require-trusted-types-for 'script'",
  ].join('; ');
  return { body, csp };
}
