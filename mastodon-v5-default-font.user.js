// ==UserScript==
// @name         Mastodon V5 恢复默认字体
// @name:en      Mastodon V5 Default Font
// @namespace    dsh/mastodon-v5-default-font
// @version      1.0.0
// @description  屏蔽 Mastodon V5 实例通过「管理后台 → 自定义 CSS」设置的自定义字体，恢复 Mastodon 默认字体（正文 Inter / 标题 Cal Sans UI / 等宽），同时保留实例自定义 CSS 中的其他样式（颜色、布局等）。尊重用户本人的「使用系统字体」偏好。
// @description:en  Override custom fonts set via "Administration → Custom CSS" on Mastodon v5 instances, restoring the default Mastodon fonts (Inter for body text, Cal Sans UI for headings, and a monospaced font), while preserving other styles (such as colors and layout) defined in the instance's custom CSS. This also respects the user's personal preference to "use system fonts."
// @author       DeepSeek Harness
// @license      MIT
// @match        *://*/*
// @run-at       document-start
// @grant        GM_xmlhttpRequest
// @connect      *
// @downloadURL https://update.greasyfork.org/scripts/611827/Mastodon%20V5%20%E6%81%A2%E5%A4%8D%E9%BB%98%E8%AE%A4%E5%AD%97%E4%BD%93.user.js
// @updateURL https://update.greasyfork.org/scripts/611827/Mastodon%20V5%20%E6%81%A2%E5%A4%8D%E9%BB%98%E8%AE%A4%E5%AD%97%E4%BD%93.meta.js
// ==/UserScript==

/*
 * ─────────────────────────────────────────────────────────────────────────────
 * 原理（基于 Mastodon v5.0.4 源码分析，源码经 git 浅克隆核对）
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * 1. Mastodon V5 没有独立的「实例字体」设置项；实例字体定制只能通过管理后台
 *    「外观 → 自定义 CSS (Custom CSS)」实现。该 CSS 由服务端经 /custom.css 或
 *    /css/custom-<摘要前8位>.css 下发（config/routes.rb:57-58、
 *    app/controllers/custom_css_controller.rb），并仅在主布局 <head> 中以
 *    <link rel="stylesheet"> 注入（app/views/layouts/application.html.haml:41、
 *    app/helpers/theme_helper.rb:42-51）。
 *
 * 2. 默认字体定义在 <html> 的 CSS 变量上
 *    （app/javascript/styles/mastodon/basics.scss:11-13）：
 *        --font-body:      Inter, sans-serif;
 *        --font-heading:   Cal Sans UI, sans-serif;
 *        --font-monospace: mastodon-font-monospace, monospace;
 *    body 及各组件均通过 var(--font-*) 取值；用户在偏好设置中开启「使用系统
 *    字体」时，服务端会给 <html> 加 system-font 类
 *    （app/helpers/application_helper.rb:194），变量切换为系统字体栈
 *    （basics.scss:45-62）。
 *
 * 3. 因此本脚本做两件事：
 *    a)【主机制】对实例自定义 CSS 的样式表做 CSSOM 清理：删除 @font-face 规则、
 *       移除 font-family 及 --font-* 声明 —— 其余自定义样式（颜色、布局等）
 *       原样保留，Mastodon 自身的默认字体规则随即生效；@import 导入的子表
 *       同样处理（跨域不可读时整条移除该导入，因其几乎都是字体表）；
 *    b)【兜底层】按 basics.scss 的默认值重申 CSS 变量并加 !important，
 *       防御未预见的注入点。Mastodon 生产环境 CSP 的 style-src 启用 nonce
 *       （config/initializers/content_security_policy.rb:36,58），脚本从
 *       <meta name="style-nonce">（application.html.haml:39）读取 nonce 后注入，
 *       避免样式被 CSP 拦截。
 *
 * 4. 跨域回退：WEB_DOMAIN 与页面域名不同的部署下，自定义 CSS 的 <link> 指向
 *    主域名（root_url），cssRules 无法跨域读取，此时改用 GM_xmlhttpRequest
 *    抓取内容 → 注入 <style>（带 nonce）→ 清理 → 禁用原 <link>。
 * ─────────────────────────────────────────────────────────────────────────────
 */

(function () {
  'use strict';

  /* ============================ 配置区 ============================ */

  // 兜底层开关：重申 Mastodon 默认字体变量（含 system-font 分支）。
  // 关闭后仅清理实例自定义 CSS 中的字体规则（完全跟随 Mastodon 自身默认值）。
  const RESTORE_DEFAULTS = true;

  // Mastodon v5.0.x 默认字体栈（来源 basics.scss:11-13；
  // 若未来 Mastodon 更改默认字体，按新版 basics.scss 更新此处即可）
  const DEFAULT_FONTS = {
    body: 'Inter, sans-serif',
    heading: 'Cal Sans UI, sans-serif',
    monospace: 'mastodon-font-monospace, monospace',
  };

  // 系统字体栈（来源 basics.scss:56-58，对应偏好设置中的「使用系统字体」）
  const SYSTEM_FONT_STACK =
    "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Oxygen, Ubuntu, " +
    "Cantarell, 'Fira Sans', 'Droid Sans', 'Helvetica Neue', sans-serif";

  // 实例自定义 CSS 的 URL 路径特征（config/routes.rb:57-58：
  //   get 'custom.css' 与 resources :custom_css, path: :css）
  const CUSTOM_CSS_PATH_RE = /^\/(?:custom\.css|css\/custom-[^/]+(?:\.css)?)$/;

  // 排查用：true 时向控制台输出调试日志
  const DEBUG = false;

  /* ============================ 工具 ============================ */

  const log = (...args) => {
    if (DEBUG) console.debug('[mastodon-default-font]', ...args);
  };

  function isCustomCssLink(node) {
    if (!node || node.nodeType !== Node.ELEMENT_NODE || node.tagName !== 'LINK') return false;
    const rel = (node.getAttribute('rel') || '').toLowerCase().split(/\s+/);
    if (!rel.includes('stylesheet')) return false;
    const href = node.getAttribute('href') || '';
    try {
      return CUSTOM_CSS_PATH_RE.test(new URL(href, location.href).pathname);
    } catch {
      return false;
    }
  }

  function getStyleNonce() {
    const meta = document.querySelector('meta[name="style-nonce"]');
    return meta && meta.content ? meta.content : null;
  }

  function injectStyle(cssText) {
    const style = document.createElement('style');
    const nonce = getStyleNonce();
    if (nonce) style.nonce = nonce; // 生产环境 CSP style-src 要求带 nonce
    style.textContent = cssText;
    (document.head || document.documentElement).appendChild(style);
    log('injected <style>:', cssText.slice(0, 100));
    return style;
  }

  function onLoad(fn) {
    if (document.readyState === 'complete') fn();
    else window.addEventListener('load', fn, { once: true });
  }

  /* ==================== 主机制：CSSOM 清理 ==================== */

  // CSSRule 类型常量（各浏览器一致）：1 = STYLE_RULE，3 = IMPORT_RULE，5 = FONT_FACE_RULE
  const STYLE_RULE = 1;
  const IMPORT_RULE = 3;
  const FONT_FACE_RULE = 5;

  // 清理过程中是否真的遇到了字体规则（决定是否挂兜底层，
  // 让无字体定制的实例 —— 如 Mastodon 官方默认部署 —— 完全零干扰）
  let fontRulesFound = false;

  function cleanSheet(sheet) {
    if (!sheet || !sheet.cssRules) return;
    try {
      cleanRuleList(sheet, sheet.cssRules);
      log('sheet cleaned:', sheet.href || '(inline)');
      if (fontRulesFound) mountRestoreStyle();
      watchImports(sheet, 0);
    } catch (e) {
      log('cleanSheet failed (跨域样式表不可读?)', e);
    }
  }

  function cleanRuleList(container, rules) {
    // 从后往前遍历：删除/调整不会影响尚未处理项的索引
    for (let i = rules.length - 1; i >= 0; i--) {
      const rule = rules[i];
      if (rule.type === FONT_FACE_RULE) {
        fontRulesFound = true;
        container.deleteRule(i); // 删除自定义 @font-face
      } else if (rule.type === STYLE_RULE) {
        stripFontDeclarations(rule.style);
      } else if (rule.type === IMPORT_RULE) {
        // @import 本身保留（导入表里可能有非字体样式）；
        // 其子表由 watchImports 在就绪后清理
      } else if (rule.cssRules && typeof rule.deleteRule === 'function') {
        cleanRuleList(rule, rule.cssRules); // @media / @supports / @layer / @keyframes 等
      }
    }
  }

  // @import 子表在父表清理时往往尚未就绪（rule.styleSheet 为 null 或其
  // cssRules 为空，实测 Chrome 如此）。有界轮询父表：子表规则一出现立即清理；
  // 子表跨域不可读时整条移除该 @import（实例自定义 CSS 跨域导入的几乎都是
  // 字体表，如 Google Fonts）。250ms × 240 = 60s 后放弃
  function watchImports(sheet, tries) {
    if (tries >= 240) return;
    setTimeout(() => {
      let rules;
      try {
        rules = Array.from(sheet.cssRules);
      } catch {
        return; // 父表已不可读或被移除
      }
      let pending = false;
      for (const rule of rules) {
        if (rule.type !== IMPORT_RULE) continue;
        const child = rule.styleSheet;
        if (!child) {
          pending = true; // 导入表尚未开始/完成加载
          continue;
        }
        try {
          if (child.cssRules && child.cssRules.length > 0) {
            if (!child.__mdfCleaned) {
              child.__mdfCleaned = true;
              cleanSheet(child);
            }
          } else {
            pending = true; // 同源子表尚未加载完
          }
        } catch {
          // 子表跨域且无 CORS、不可读：整条移除该 @import
          const idx = rules.indexOf(rule);
          if (idx >= 0) {
            try { sheet.deleteRule(idx); } catch { /* 忽略 */ }
          }
        }
      }
      if (pending) watchImports(sheet, tries + 1);
    }, 250);
  }

  // font 简写里视为「安全」（非实例自定义）的族：CSS 通用族 +
  // Mastodon 系统字体栈成员（basics.scss:56-58）。Arial/Roboto 等具体字体
  // 不在安全名单 —— 实例用它们覆盖默认字体时同样按目标处理
  const SAFE_FONT_FAMILIES = new Set([
    'serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'math',
    'system-ui', 'ui-serif', 'ui-sans-serif', 'ui-monospace', 'ui-rounded',
    '-apple-system', 'blinkmacsystemfont', 'segoe ui', 'oxygen', 'ubuntu',
    'cantarell', 'fira sans', 'droid sans', 'helvetica neue', 'emoji', 'fangsong',
  ]);

  // font 简写（font: [style] [weight] size/line-height <family>）会隐式设置
  // font-family：解析末尾的 family 部分，逐族检查，含任何非安全族即视为
  // 自定义字体，整条移除（例如 font: 14px 'X', sans-serif / font: 14px X）
  function fontShorthandLooksCustom(value) {
    const v = value.trim();
    if (/^(?:inherit|initial|unset|revert|caption|icon|menu|message-box|small-caption|status-bar)$/i.test(v)) {
      return false; // CSS-wide 关键字与系统字体关键字，不含自定义族
    }
    // 找最后一个「数字尺寸（可带 /行高）」记号，其后即 family 部分
    const sizeRe = /\d+(?:\.\d+)?[a-zA-Z%]*(?:\s*\/\s*(?:\d+(?:\.\d+)?[a-zA-Z%]*|normal|auto))?/g;
    let last = null;
    let m;
    while ((m = sizeRe.exec(v)) !== null) last = m;
    const familyPart = last ? v.slice(last.index + last[0].length) : v;
    const families = familyPart.replace(/["']/g, '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (families.length === 0) return false; // 无法解析时保守处理：不删
    return families.some((f) => !SAFE_FONT_FAMILIES.has(f));
  }

  function stripFontDeclarations(style) {
    const names = [];
    for (let i = 0; i < style.length; i++) names.push(style.item(i));
    for (const name of names) {
      const lower = name.toLowerCase();
      if (lower === 'font-family' || lower === 'font-size-adjust' ||
          lower === 'font-stretch' || lower === 'font-variation-settings' ||
          lower === '--system-font-stack' || lower.startsWith('--font')) {
        fontRulesFound = true;
        style.removeProperty(name);
      } else if (lower === 'font') {
        const value = style.getPropertyValue('font') || '';
        if (fontShorthandLooksCustom(value)) {
          fontRulesFound = true;
          style.removeProperty('font');
        }
      }
    }
  }

  /* ============================ 兜底层 ============================ */

  let restoreMounted = false;

  function mountRestoreStyle() {
    if (!RESTORE_DEFAULTS || restoreMounted) return;
    restoreMounted = true;

    const css =
      'html {\n' +
      `  --font-body: ${DEFAULT_FONTS.body} !important;\n` +
      `  --font-heading: ${DEFAULT_FONTS.heading} !important;\n` +
      `  --font-monospace: ${DEFAULT_FONTS.monospace} !important;\n` +
      '}\n' +
      'html.system-font {\n' +
      `  --font-body: ${SYSTEM_FONT_STACK} !important;\n` +
      `  --font-heading: ${SYSTEM_FONT_STACK} !important;\n` +
      '  --font-monospace: monospace !important;\n' +
      '}\n';

    const style = injectStyle(css);

    // load 后把兜底样式重挂到 <head> 末尾：实例自定义 CSS 的 <link> 在 head 中
    // 位置更靠后，当双方都对同一属性使用 !important 时，级联并列按 DOM 顺序
    // 取胜，重挂可确保兜底层胜出
    onLoad(() => {
      const nonce = getStyleNonce();
      if (nonce) style.nonce = nonce;
      if (document.head && style.parentNode === document.head) {
        document.head.appendChild(style); // 重新 append 即移动到末尾
      }
    });
  }

  /* ==================== 处理自定义 CSS <link> ==================== */

  function handleCustomLink(link) {
    if (link.__mdfHandled) return;
    link.__mdfHandled = true;
    log('found custom css link:', link.href);

    let crossOrigin = false;
    try {
      crossOrigin = new URL(link.href, location.href).origin !== location.origin;
    } catch { crossOrigin = true; }

    if (!crossOrigin) {
      // 同源：直接清理其 CSSOM。样式表加载完成前规则不生效，在 load 回调里
      // 同步清理，先于下一次绘制，不会产生可见的字体闪烁
      if (link.sheet) {
        cleanSheet(link.sheet);
      } else {
        link.addEventListener('load', () => cleanSheet(link.sheet), { once: true });
      }
    } else {
      fetchAndReinject(link);
    }
  }

  function fetchAndReinject(link) {
    if (typeof GM_xmlhttpRequest !== 'function') {
      console.warn('[mastodon-default-font] 处理跨域自定义 CSS 需要 GM_xmlhttpRequest，已直接禁用该样式表');
      link.disabled = true;
      return;
    }
    link.disabled = true; // 先阻断，避免自定义字体先生效；抓取失败时恢复原状
    GM_xmlhttpRequest({
      method: 'GET',
      url: link.href,
      timeout: 15000,
      onload: (res) => {
        if (res.status !== 200 || !res.responseText) {
          link.disabled = false;
          return;
        }
        // <link> 中的相对 url() 以 CSS 自身地址为基准解析，注入 <style> 后改为
        // 以页面为基准，需先改写为绝对地址
        const style = injectStyle(absolutizeCssUrls(res.responseText, link.href));
        if (style.sheet) cleanSheet(style.sheet);
      },
      onerror: () => { link.disabled = false; },
      ontimeout: () => { link.disabled = false; },
    });
  }

  function absolutizeCssUrls(css, baseUrl) {
    const abs = (u) => {
      if (/^(?:data:|https?:|\/\/)/i.test(u)) return u;
      try { return new URL(u, baseUrl).href; } catch { return u; }
    };
    return css
      .replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (m, q, u) => `url("${abs(u.trim())}")`)
      .replace(/@import\s+(['"])([^'"]+)\1/gi, (m, q, u) => `@import "${abs(u.trim())}"`);
  }

  /* ============================ 启动 ============================ */

  let found = false;

  function scanExisting() {
    const links = document.querySelectorAll('link[rel~="stylesheet"]');
    for (const link of links) {
      if (isCustomCssLink(link)) {
        found = true;
        handleCustomLink(link);
      }
    }
  }

  const observer = new MutationObserver((mutations) => {
    for (const mut of mutations) {
      for (const node of mut.addedNodes) {
        if (isCustomCssLink(node)) {
          found = true;
          handleCustomLink(node);
        }
      }
    }
  });

  observer.observe(document, { childList: true, subtree: true });
  scanExisting();

  // 非 Mastodon 站点：load 后 10 秒仍未发现自定义 CSS 则停止观察，零残留
  onLoad(() => {
    setTimeout(() => {
      if (!found) observer.disconnect();
    }, 10000);
  });
})();
