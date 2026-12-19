'use strict';
/* 真实实例冒烟测试（mastodon.social，v5.0.4）：
 * 1) 正常加载：脚本零干扰、无报错、不注入兜底层（实例无自定义 CSS）
 * 2) 动态注入跨域自定义字体 link：应被禁用（无 GM 时回退），页面字体不受影响 */
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const DEBUG_PORT = 9225;
const USERSCRIPT = fs.readFileSync(
  path.join(__dirname, '..', 'mastodon-v5-default-font.user.js'),
  'utf8'
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function httpRequest(method, p) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: DEBUG_PORT, path: p, method }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch { resolve(d); } });
    });
    req.on('error', reject);
    req.end();
  });
}

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 0;
    const pending = new Map();
    const listeners = [];
    ws.onopen = () => {
      ws.onmessage = (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.id && pending.has(msg.id)) {
          const p = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) p.rej(new Error(JSON.stringify(msg.error)));
          else p.res(msg.result);
        } else if (!msg.id) {
          for (const fn of listeners) fn(msg);
        }
      };
      resolve({
        send: (method, params = {}) =>
          new Promise((res, rej) => {
            const mid = ++id;
            pending.set(mid, { res, rej });
            ws.send(JSON.stringify({ id: mid, method, params }));
          }),
        onEvent: (fn) => listeners.push(fn),
        close: () => ws.close(),
      });
    };
    ws.onerror = () => reject(new Error('ws error'));
  });
}

// 记录 CSP 违规与控制台错误的预注入脚本（先于油猴脚本执行）
const PRELUDE = `
window.__smoke = { violations: [], consoleErrors: [] };
document.addEventListener('securitypolicyviolation', function (e) {
  window.__smoke.violations.push(e.violatedDirective + ' | ' + (e.blockedURI || ''));
});
`;

async function main() {
  const chrome = spawn(CHROME, [
    '--headless=new', `--remote-debugging-port=${DEBUG_PORT}`,
    '--user-data-dir=' + path.join(__dirname, '.chrome-profile-real'),
    '--no-first-run', '--no-default-browser-check', '--disable-extensions', 'about:blank',
  ], { stdio: 'ignore' });
  try {
    for (let i = 0; i < 60; i++) { await sleep(250); try { await httpRequest('GET', '/json/version'); break; } catch {} }
    const tab = await httpRequest('PUT', '/json/new?about:blank');
    const cdp = await connect(tab.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: PRELUDE });
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: USERSCRIPT });

    const consoleMsgs = [];
    cdp.onEvent((msg) => {
      if (msg.method === 'Runtime.consoleAPICalled') {
        const text = (msg.params.args || []).map((a) => (a.value !== undefined ? a.value : a.description || '')).join(' ');
        consoleMsgs.push(`[${msg.params.type}] ${text}`);
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        consoleMsgs.push('[exception] ' + JSON.stringify((msg.params.exceptionDetails || {}).text));
      }
    });

    console.log('导航到 https://mastodon.social/ ...');
    await cdp.send('Page.navigate', { url: 'https://mastodon.social/' });
    await sleep(14000); // 覆盖 observer 10s 断开窗口

    const r = await cdp.send('Runtime.evaluate', {
      expression: `
        (function () {
          const s = window.__smoke || { violations: [], consoleErrors: [] };
          return {
            title: document.title,
            readyState: document.readyState,
            hasNonceMeta: !!document.querySelector('meta[name="style-nonce"]'),
            customCssLinks: [...document.querySelectorAll('link')].filter(l =>
              /custom\\.css|css\\/custom-/.test(l.getAttribute('href') || '')).map(l => l.href),
            restoreStyles: [...document.querySelectorAll('style')].filter(st =>
              st.textContent.indexOf('--font-body') >= 0).length,
            bodyFont: getComputedStyle(document.body).fontFamily,
            violations: s.violations,
          };
        })()`,
      returnByValue: true,
    });
    const v = r.result.value;
    console.log('页面标题:', v.title);
    console.log('readyState:', v.readyState);
    console.log('meta style-nonce 存在:', v.hasNonceMeta);
    console.log('实例自定义 CSS link:', v.customCssLinks.length ? v.customCssLinks : '无');
    console.log('兜底层注入数量:', v.restoreStyles, '（实例无自定义 CSS，应为 0）');
    console.log('body 字体:', v.bodyFont);
    console.log('CSP 违规:', v.violations.length ? v.violations : '无');

    /* 动态注入跨域自定义字体 link（指向本地 mock，模拟跨域 root_url 场景） */
    console.log('\n-- 动态注入跨域自定义字体 link --');
    await cdp.send('Runtime.evaluate', {
      expression: `
        (function () {
          const l = document.createElement('link');
          l.rel = 'stylesheet';
          l.href = 'http://127.0.0.1:8765/css/custom-deadbeef.css';
          l.id = 'smoke-custom';
          document.head.appendChild(l);
          return 'ok';
        })()`,
      returnByValue: true,
    });
    await sleep(2000);

    const r2 = await cdp.send('Runtime.evaluate', {
      expression: `
        (function () {
          const l = document.getElementById('smoke-custom');
          return {
            linkDisabled: l ? !!l.disabled : 'link missing',
            bodyFont: getComputedStyle(document.body).fontFamily,
            violations: (window.__smoke || { violations: [] }).violations,
          };
        })()`,
      returnByValue: true,
    });
    const v2 = r2.result.value;
    console.log('注入的跨域 link 被禁用:', v2.linkDisabled);
    console.log('页面 body 字体不受影响:', v2.bodyFont);
    console.log('CSP 违规（样式被页面 CSP 拦截属预期）:', v2.violations);

    console.log('\n--- 脚本控制台输出 ---');
    for (const m of consoleMsgs) console.log(m);

    cdp.close();
    await httpRequest('GET', '/json/close/' + tab.id);
  } finally {
    chrome.kill();
    await sleep(300);
  }
}
main().catch((e) => { console.error(e); process.exit(2); });
