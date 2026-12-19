'use strict';
/* 调试 @import 子表清理时序：DEBUG=true 注入，捕获控制台日志与子表状态 */
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const DEBUG_PORT = 9224;
const USERSCRIPT = fs
  .readFileSync(path.join(__dirname, '..', 'mastodon-v5-default-font.user.js'), 'utf8')
  .replace('const DEBUG = false;', 'const DEBUG = true;');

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

async function main() {
  const chrome = spawn(CHROME, [
    '--headless=new', `--remote-debugging-port=${DEBUG_PORT}`,
    '--user-data-dir=' + path.join(__dirname, '.chrome-profile-debug'),
    '--no-first-run', '--no-default-browser-check', '--disable-extensions', 'about:blank',
  ], { stdio: 'ignore' });
  try {
    for (let i = 0; i < 60; i++) { await sleep(250); try { await httpRequest('GET', '/json/version'); break; } catch {} }
    const tab = await httpRequest('PUT', '/json/new?about:blank');
    const cdp = await connect(tab.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: USERSCRIPT });

    const t0 = Date.now();
    const logs = [];
    const loadPromise = new Promise((r) => {
      cdp.onEvent((msg) => {
        if (msg.method === 'Page.loadEventFired') r();
        if (msg.method === 'Runtime.consoleAPICalled') {
          const text = (msg.params.args || []).map((a) => (a.value !== undefined ? a.value : a.description || '')).join(' ');
          logs.push(`+${Date.now() - t0}ms ${text}`);
        }
      });
    });
    await cdp.send('Page.navigate', { url: 'http://127.0.0.1:8765/' });
    await Promise.race([loadPromise, sleep(10000)]);
    console.log('window load at +', Date.now() - t0, 'ms');
    await sleep(2500);

    console.log('--- 脚本控制台输出 ---');
    for (const l of logs) console.log(l);

    const r = await cdp.send('Runtime.evaluate', {
      expression: `
        (function () {
          const parent = [...document.styleSheets].find(s => s.href && s.href.includes('custom-deadbeef'));
          if (!parent) return 'parent not found';
          const imp = [...parent.cssRules].find(r => r.type === 3);
          if (!imp) return 'no import rule in parent';
          const child = imp.styleSheet;
          return {
            childHref: child && child.href,
            childRuleTypes: child ? [...child.cssRules].map(r => r.type) : null,
            childFontFace: child ? [...child.cssRules].filter(r => r.type === 5).length : null,
          };
        })()`,
      returnByValue: true,
    });
    console.log('child state:', JSON.stringify(r.result.value));
    cdp.close();
    await httpRequest('GET', '/json/close/' + tab.id);
  } finally {
    chrome.kill();
    await sleep(300);
  }
}
main().catch((e) => { console.error(e); process.exit(2); });
