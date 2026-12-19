'use strict';
/*
 * 复刻 Mastodon V5 页面结构与 CSP 行为的本地测试服务器
 * 用法：node server.js
 *   http://127.0.0.1:8765/              主测试页（同源自定义 CSS）
 *   http://127.0.0.1:8765/system-font.html  「使用系统字体」偏好场景
 *   http://127.0.0.1:8765/plain.html    无自定义 CSS 场景（应零操作）
 *   http://127.0.0.1:8765/cross.html    跨域自定义 CSS 场景（8766 端口模拟 root_url）
 */
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const MAIN_PORT = 8765;
const ORIGIN_B_PORT = 8766;
const USERSCRIPT = fs.readFileSync(
  path.join(__dirname, '..', 'mastodon-v5-default-font.user.js'),
  'utf8'
);

const nonce = () => crypto.randomBytes(16).toString('base64');

/* ---------- 模拟 Mastodon 主题 CSS（app/javascript/styles/mastodon/basics.scss 关键规则） ---------- */
const THEME_CSS = `
html {
  --font-body: Inter, sans-serif;
  --font-heading: Cal Sans UI, sans-serif;
  --font-monospace: mastodon-font-monospace, monospace;
}
html.system-font {
  --font-body: system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
  --font-heading: system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
  --font-monospace: monospace;
}
body { font-family: var(--font-body); }
h1 { font-family: var(--font-heading); }
code { font-family: var(--font-monospace); }
`;

/* ---------- 模拟实例管理员设置的「自定义 CSS」 ---------- */
const CUSTOM_CSS = `
@import url('/css/import-more.css');
@font-face {
  font-family: 'InstanceFont';
  src: local('Comic Sans MS');
  font-display: swap;
}
:root {
  --font-body: 'InstanceFont', cursive !important;
  --font-heading: 'InstanceFont', cursive;
}
body { font-family: 'InstanceFont', cursive !important; }
h1 { font-family: 'InstanceFont', cursive; }
code { font-family: 'InstanceFont', cursive; }
.font-shorthand { font: 16px/1.4 'InstanceFont', cursive; }
.keep-me { color: red; }
`;
// 跨域源不提供 @import（真实 CSP style-src 'self' 也不允许跨域样式导入）
const CUSTOM_CSS_NO_IMPORT = CUSTOM_CSS.replace(/@import[^;]+;/, '');

const IMPORT_MORE_CSS = `
@font-face {
  font-family: 'ImportedFont';
  src: local('Comic Sans MS');
}
.imported-rule { font-family: 'ImportedFont', cursive; color: blue; }
`;

const violationHook =
  '<script>window.__violations=[];document.addEventListener("securitypolicyviolation",function(e){window.__violations.push(e.violatedDirective+" | "+(e.blockedURI||""));});</script>';

// 模拟 Tampermonkey 提供的 GM_xmlhttpRequest（页面内 fetch 实现，服务器已开 CORS）
const gmShim =
  '<script>window.GM_xmlhttpRequest=function(opts){fetch(opts.url).then(function(r){return r.text().then(function(t){opts.onload({status:r.status,responseText:t});});}).catch(function(e){if(opts.onerror)opts.onerror(e);});};</script>';

function page(opts = {}) {
  const htmlClass = opts.htmlClass || '';
  const withCustom = opts.withCustom !== false;
  const customHref = opts.customHref || '/css/custom-deadbeef.css';
  return `<!DOCTYPE html>
<html lang="en"${htmlClass ? ` class="${htmlClass}"` : ''}>
<head>
<meta charset="utf-8">
<title>Mastodon V5 默认字体脚本测试</title>
${violationHook}
${opts.gmShim ? gmShim : ''}
<script src="/userscript.js"></script>
<meta name="theme-color" content="#6364FF">
<meta name="style-nonce" content="{{NONCE}}">
<link rel="stylesheet" href="/theme.css">
<link rel="manifest" href="/manifest.json">
${withCustom ? `<link rel="stylesheet" href="${customHref}">` : ''}
</head>
<body class="app-body layout-single-column">
<div id="mastodon">
  <h1>标题 Heading Test</h1>
  <p>正文 Body Test</p>
  <code>code mono Test</code>
  <div class="font-shorthand">font 简写 Test</div>
  <p><span class="keep-me">keep-me（非字体样式应保留）</span>
     <span class="imported-rule">imported-rule（@import 内规则）</span></p>
</div>
</body>
</html>`;
}

const PAGES = {
  '/': () => page(),
  '/system-font.html': () => page({ htmlClass: 'system-font' }),
  '/plain.html': () => page({ withCustom: false }),
  '/cross.html': () =>
    page({
      gmShim: true,
      customHref: `http://127.0.0.1:${ORIGIN_B_PORT}/css/custom-deadbeef.css`,
    }),
};

function send(res, body, type, extra = {}) {
  res.writeHead(200, { 'Content-Type': type, ...extra });
  res.end(body);
}

function handler(originB) {
  return (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    const cors = originB ? { 'Access-Control-Allow-Origin': '*' } : {};

    if (PAGES[p]) {
      const n = nonce();
      // 模拟生产 CSP：style-src 'self' + assets_host（跨域页把 8766 当作 assets_host）
      const sources = p === '/cross.html' ? "'self' http://127.0.0.1:8766" : "'self'";
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': `style-src ${sources} 'nonce-${n}'`,
        ...cors,
      });
      res.end(PAGES[p]().replace(/{{NONCE}}/g, n));
      return;
    }
    switch (p) {
      case '/theme.css':
        send(res, THEME_CSS, 'text/css; charset=utf-8', cors);
        break;
      case '/css/custom-deadbeef.css':
        send(res, originB ? CUSTOM_CSS_NO_IMPORT : CUSTOM_CSS, 'text/css; charset=utf-8', cors);
        break;
      case '/css/import-more.css':
        send(res, IMPORT_MORE_CSS, 'text/css; charset=utf-8', cors);
        break;
      case '/userscript.js':
        send(res, USERSCRIPT, 'text/javascript; charset=utf-8', cors);
        break;
      case '/manifest.json':
        send(res, '{"name":"Mastodon","start_url":"/"}', 'application/manifest+json', cors);
        break;
      default:
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('not found');
    }
  };
}

http.createServer(handler(false)).listen(MAIN_PORT, () =>
  console.log(`[mock] 页面实例  : http://127.0.0.1:${MAIN_PORT}/`)
);
http.createServer(handler(true)).listen(ORIGIN_B_PORT, () =>
  console.log(`[mock] 跨域源  : http://127.0.0.1:${ORIGIN_B_PORT}/`)
);
