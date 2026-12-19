'use strict';
/*
 * CDP 测试驱动：用无头 Chrome 以 document-start 注入油猴脚本（等价于
 * Tampermonkey @run-at document-start），然后断言四个场景的行为。
 * 用法：node cdp-test.js
 */
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const DEBUG_PORT = 9223;
const BASE = 'http://127.0.0.1:8765';
const USERSCRIPT = fs.readFileSync(
  path.join(__dirname, '..', 'mastodon-v5-default-font.user.js'),
  'utf8'
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function httpRequest(method, p) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: DEBUG_PORT, path: p, method },
      (res) => {
        let d = '';
        res.on('data', (c) => (d += c));
        res.on('end', () => {
          try { resolve(JSON.parse(d)); } catch { resolve(d); } // /json/close 等端点返回纯文本
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 0;
    const pending = new Map();
    let eventHandler = () => {};
    ws.onopen = () => {
      ws.onmessage = (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.id && pending.has(msg.id)) {
          const p = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) p.rej(new Error(JSON.stringify(msg.error)));
          else p.res(msg.result);
        } else if (!msg.id) {
          eventHandler(msg);
        }
      };
      resolve({
        send: (method, params = {}) =>
          new Promise((res, rej) => {
            const mid = ++id;
            pending.set(mid, { res, rej });
            ws.send(JSON.stringify({ id: mid, method, params }));
          }),
        onEvent: (fn) => (eventHandler = fn),
        close: () => ws.close(),
      });
    };
    ws.onerror = (e) => reject(new Error('ws error'));
  });
}

/* ---------- 页内断言脚本 ---------- */
const ASSERT_JS = `
(function () {
  const out = { violations: (window.__violations || []).slice() };
  const cs = (sel, prop) => {
    const el = document.querySelector(sel);
    return el ? getComputedStyle(el).getPropertyValue(prop) : null;
  };
  out.bodyFont = cs('body', 'font-family');
  out.h1Font = cs('h1', 'font-family');
  out.codeFont = cs('code', 'font-family');
  out.shorthandFont = cs('.font-shorthand', 'font-family');
  out.keepColor = cs('.keep-me', 'color');
  out.importedColor = cs('.imported-rule', 'color');
  function summarize(sheet, depth) {
    depth = depth || 0;
    const res = { href: sheet.href || '(inline)', fontFace: 0, fontDecls: [], imports: [] };
    let rules;
    try { rules = sheet.cssRules; } catch (e) { res.error = String(e); return res; }
    for (const rule of rules) {
      if (rule.type === 5) res.fontFace++;
      else if (rule.type === 1) {
        for (let i = 0; i < rule.style.length; i++) {
          const n = rule.style.item(i).toLowerCase();
          if (n === 'font-family' || n === 'font' || n.indexOf('--font') === 0 ||
              n === 'font-size-adjust' || n === 'font-stretch' || n === 'font-variation-settings') {
            res.fontDecls.push(n);
          }
        }
      } else if (rule.type === 3 && rule.styleSheet && depth < 3) {
        res.imports.push(summarize(rule.styleSheet, depth + 1));
      }
    }
    return res;
  }
  const sheets = Array.from(document.styleSheets);
  out.customSheets = sheets.filter(s => s.href && s.href.indexOf('custom-deadbeef') >= 0).map(s => summarize(s));
  out.inlineSheets = sheets.filter(s => !s.href).map(s => summarize(s));
  const metaNonce = document.querySelector('meta[name="style-nonce"]');
  out.restoreStyles = Array.from(document.querySelectorAll('style'))
    .filter(s => s.textContent.indexOf('--font-body') >= 0)
    .map(s => ({
      hasNonce: !!s.nonce,
      nonceMatchesMeta: metaNonce ? s.nonce === metaNonce.content : null,
      isLast: document.head.lastElementChild === s,
    }));
  const link = document.querySelector('link[href*="custom-deadbeef"]');
  out.customLink = link ? { disabled: !!link.disabled, href: link.href } : null;
  return out;
})()
`;

const DYNAMIC_INJECT_JS = `
(function () {
  const l = document.createElement('link');
  l.rel = 'stylesheet';
  l.href = '/css/custom-deadbeef.css';
  document.head.appendChild(l);
  return 'injected';
})()
`;

/* ---------- 断言辅助 ---------- */
let passCount = 0;
let failCount = 0;
function check(name, actual, predicate, expectedDesc) {
  const ok = predicate(actual);
  if (ok) {
    passCount++;
    console.log(`  PASS ${name}${expectedDesc ? ` = ${expectedDesc}` : ''}`);
  } else {
    failCount++;
    console.log(`  FAIL ${name}: got ${JSON.stringify(actual)}${expectedDesc ? `, want ${expectedDesc}` : ''}`);
  }
}
const isFont = (v, want) => typeof v === 'string' && v.replace(/\s+/g, ' ').trim() === want;
const fontBody = (v) => isFont(v, 'Inter, sans-serif');
const fontSystem = (v) =>
  isFont(
    v,
    'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Oxygen, Ubuntu, Cantarell, "Fira Sans", "Droid Sans", "Helvetica Neue", sans-serif'
  );
const fontHeading = (v) => isFont(v, '"Cal Sans UI", sans-serif');
const fontMono = (v) => isFont(v, 'mastodon-font-monospace, monospace');

async function runScenario(cdp, url, { waitForCross = false, dynamic = false } = {}) {
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: USERSCRIPT });

  const loaded = new Promise((resolve) => {
    cdp.onEvent((msg) => {
      if (msg.method === 'Page.loadEventFired') resolve();
    });
  });
  await cdp.send('Page.navigate', { url });
  await Promise.race([loaded, sleep(10000)]);
  await sleep(500);

  if (dynamic) {
    await cdp.send('Runtime.evaluate', { expression: DYNAMIC_INJECT_JS });
    await sleep(1000);
  }
  if (waitForCross) {
    // 等待 GM_xmlhttpRequest 抓取 + 注入完成（原 link 被禁用且出现兜底层）
    for (let i = 0; i < 50; i++) {
      const r = await cdp.send('Runtime.evaluate', {
        expression:
          '(function(){const l=document.querySelector(\'link[href*="custom-deadbeef"]\');' +
          'const s=[...document.querySelectorAll(\'style\')].some(x=>x.textContent.indexOf(\'--font-body\')>=0);' +
          'return !!(l && l.disabled && s);})()',
        returnByValue: true,
      });
      if (r.result && r.result.value === true) break;
      await sleep(200);
    }
  }
  const res = await cdp.send('Runtime.evaluate', {
    expression: ASSERT_JS,
    returnByValue: true,
  });
  return res.result.value;
}

async function main() {
  const chrome = spawn(
    CHROME,
    [
      '--headless=new',
      `--remote-debugging-port=${DEBUG_PORT}`,
      '--user-data-dir=' + path.join(__dirname, '.chrome-profile'),
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      'about:blank',
    ],
    { stdio: 'ignore' }
  );

  try {
    let version = null;
    for (let i = 0; i < 60 && !version; i++) {
      await sleep(250);
      try { version = await httpRequest('GET', '/json/version'); } catch {}
    }
    if (!version) throw new Error('CDP 未就绪');
    console.log('CDP ready:', version.Browser);

    /* 场景 1：同源自定义 CSS（主路径） */
    console.log('\n== 场景 1: /（同源自定义 CSS）==');
    {
      const tab = await httpRequest('PUT', '/json/new?about:blank');
      const cdp = await connect(tab.webSocketDebuggerUrl);
      const r = await runScenario(cdp, BASE + '/');
      check('body 字体恢复 Inter', r.bodyFont, fontBody);
      check('h1 字体恢复 Cal Sans UI', r.h1Font, fontHeading);
      check('code 字体恢复 mastodon-font-monospace', r.codeFont, fontMono);
      check('font 简写规则被移除（继承 body）', r.shorthandFont, fontBody);
      check('非字体规则 .keep-me 保留红色', r.keepColor, (v) => v === 'rgb(255, 0, 0)', 'rgb(255, 0, 0)');
      check('@import 内 .imported-rule 非字体部分保留', r.importedColor, (v) => v === 'rgb(0, 0, 255)', 'rgb(0, 0, 255)');
      check(
        '自定义样式表已清理（无 @font-face / 字体声明）',
        r.customSheets,
        (v) =>
          v.length === 1 &&
          v[0].fontFace === 0 &&
          v[0].fontDecls.length === 0 &&
          v[0].imports.length === 1 &&
          v[0].imports[0].fontFace === 0 &&
          v[0].imports[0].fontDecls.length === 0
      );
      check('兜底层已注入且带正确 nonce、位于 head 末尾', r.restoreStyles,
        (v) => v.length === 1 && v[0].hasNonce && v[0].nonceMatchesMeta && v[0].isLast);
      check('原 link 未被禁用（同源走 CSSOM 清理）', r.customLink, (v) => v && v.disabled === false);
      check('无 CSP 违规', r.violations, (v) => v.length === 0);
      cdp.close();
      await httpRequest('GET', '/json/close/' + tab.id);
    }

    /* 场景 2：用户偏好 system-font */
    console.log('\n== 场景 2: /system-font.html（html.system-font）==');
    {
      const tab = await httpRequest('PUT', '/json/new?about:blank');
      const cdp = await connect(tab.webSocketDebuggerUrl);
      const r = await runScenario(cdp, BASE + '/system-font.html');
      check('body 使用系统字体栈', r.bodyFont, fontSystem);
      check('h1 使用系统字体栈', r.h1Font, fontSystem);
      check('code 使用 monospace', r.codeFont, (v) => v === 'monospace', 'monospace');
      check('自定义样式表已清理', r.customSheets,
        (v) => v.length === 1 && v[0].fontFace === 0 && v[0].fontDecls.length === 0);
      check('兜底层镜像 system-font 分支且带 nonce', r.restoreStyles,
        (v) => v.length === 1 && v[0].hasNonce && v[0].isLast);
      check('无 CSP 违规', r.violations, (v) => v.length === 0);
      cdp.close();
      await httpRequest('GET', '/json/close/' + tab.id);
    }

    /* 场景 3：无自定义 CSS（零操作） */
    console.log('\n== 场景 3: /plain.html（无自定义 CSS）==');
    {
      const tab = await httpRequest('PUT', '/json/new?about:blank');
      const cdp = await connect(tab.webSocketDebuggerUrl);
      const r = await runScenario(cdp, BASE + '/plain.html');
      check('主题字体正常（Inter）', r.bodyFont, fontBody);
      check('未注入兜底层', r.restoreStyles, (v) => v.length === 0);
      check('无自定义 link', r.customLink, (v) => v === null);
      check('无 CSP 违规', r.violations, (v) => v.length === 0);
      cdp.close();
      await httpRequest('GET', '/json/close/' + tab.id);
    }

    /* 场景 4：跨域自定义 CSS（GM_xmlhttpRequest 回退） */
    console.log('\n== 场景 4: /cross.html（跨域 + GM 回退）==');
    {
      const tab = await httpRequest('PUT', '/json/new?about:blank');
      const cdp = await connect(tab.webSocketDebuggerUrl);
      const r = await runScenario(cdp, BASE + '/cross.html', { waitForCross: true });
      check('body 字体恢复 Inter', r.bodyFont, fontBody);
      check('h1 字体恢复 Cal Sans UI', r.h1Font, fontHeading);
      check('非字体规则经注入保留红色', r.keepColor, (v) => v === 'rgb(255, 0, 0)', 'rgb(255, 0, 0)');
      check('原跨域 link 被禁用', r.customLink, (v) => v && v.disabled === true);
      check('注入的清理版样式存在且无字体声明', r.inlineSheets,
        (v) => v.some(s => s.href === '(inline)' && s.fontFace === 0 && s.fontDecls.length === 0));
      check('兜底层存在且带 nonce', r.restoreStyles,
        (v) => v.length >= 1 && v.every(s => s.hasNonce));
      check('无 CSP 违规', r.violations, (v) => v.length === 0);
      cdp.close();
      await httpRequest('GET', '/json/close/' + tab.id);
    }

    /* 场景 5：load 后动态插入 link（SPA 场景） */
    console.log('\n== 场景 5: load 后动态插入（SPA 重导航）==');
    {
      const tab = await httpRequest('PUT', '/json/new?about:blank');
      const cdp = await connect(tab.webSocketDebuggerUrl);
      const r = await runScenario(cdp, BASE + '/plain.html', { dynamic: true });
      check('动态插入后 body 字体仍为 Inter', r.bodyFont, fontBody);
      check('动态插入的样式表已清理', r.customSheets,
        (v) => v.length === 1 && v[0].fontFace === 0 && v[0].fontDecls.length === 0);
      check('兜底层已补挂', r.restoreStyles, (v) => v.length === 1 && v[0].hasNonce);
      check('无 CSP 违规', r.violations, (v) => v.length === 0);
      cdp.close();
      await httpRequest('GET', '/json/close/' + tab.id);
    }

    console.log(`\n===== 结果: ${passCount} 通过, ${failCount} 失败 =====`);
    process.exitCode = failCount === 0 ? 0 : 1;
  } finally {
    chrome.kill();
    await sleep(300);
  }
}

main().catch((e) => {
  console.error('测试失败:', e);
  process.exit(2);
});
