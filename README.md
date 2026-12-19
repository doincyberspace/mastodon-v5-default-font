# Mastodon V5 恢复默认字体

![Version](https://img.shields.io/badge/version-1.0.0-blue) ![License](https://img.shields.io/badge/license-MIT-green) ![Tested](https://img.shields.io/badge/tested-Mastodon%20v5.0.4-purple)

油猴（Tampermonkey / Violentmonkey）脚本：屏蔽 Mastodon V5 实例通过「管理后台 → 外观 → 自定义 CSS」设置的自定义字体，恢复 Mastodon 默认字体（正文 **Inter** / 标题 **Cal Sans UI** / 等宽），同时**保留实例自定义 CSS 中的其他样式**（颜色、布局、圆角等）。

> 在 Greasy Fork 下载：[https://greasyfork.org/scripts/611827](https://greasyfork.org/scripts/611827)

> English documentation: [README.en.md](README.en.md)

## 目录

- [背景与原理](#背景与原理)
- [安装](#安装)
- [工作细节](#工作细节)
- [配置](#配置)
- [验证情况](#验证情况)
- [常见问题](#常见问题)
- [仓库结构](#仓库结构)
- [许可](#许可)

## 背景与原理

以下结论基于 [git 浅克隆的 Mastodon v5.0.4 源码](https://github.com/mastodon/mastodon/tree/v5.0.4)核对（文件行号以该版本为准）：

1. **实例字体没有独立设置项。** 实例管理员对字体的定制只能通过管理后台「外观 → 自定义 CSS」实现。该 CSS 由服务端经 `/custom.css` 或 `/css/custom-<内容摘要前8位>.css` 下发（`config/routes.rb:57-58`、`app/controllers/custom_css_controller.rb`），并仅在主布局 `<head>` 中以 `<link rel="stylesheet">` 注入（`app/views/layouts/application.html.haml:41`、`app/helpers/theme_helper.rb:42-51`）。
2. **默认字体定义在 `<html>` 的 CSS 变量上**（`app/javascript/styles/mastodon/basics.scss:11-13`）：

   ```scss
   --font-body:      Inter, sans-serif;
   --font-heading:   Cal Sans UI, sans-serif;
   --font-monospace: mastodon-font-monospace, monospace;
   ```

   body 及各组件均通过 `var(--font-*)` 取值。用户在 偏好设置 → 外观 中开启「使用系统字体」时，服务端会给 `<html>` 加 `system-font` 类（`app/helpers/application_helper.rb:194`），变量切换为系统字体栈（`basics.scss` 的 `.system-font` 分支，其中 `--font-monospace: monospace`）。
3. **Mastodon v5 总会输出自定义 CSS link**，即使管理员从未设置过 —— 内容为空时文件名为 `custom-e3b0c442.css`（`e3b0c442` 恰是空字符串 SHA-256 摘要的前 8 位）。

因此脚本采取两层机制：

- **主机制 —— CSSOM 清理**：定位实例自定义 CSS 的样式表，删除其中所有 `@font-face` 规则、移除 `font-family`、`font` 简写（含 `font: 14px CustomFont` 这类无引号写法）、`--font-*` 及 `--system-font-stack` 变量声明。其余声明原样保留，Mastodon 自身的默认字体规则随即自然生效 —— 不需要、也不会破坏任何非字体样式。
- **兜底层 —— 变量重申**：按 `basics.scss` 默认值重申 `--font-*` 三个变量并加 `!important`（镜像 `system-font` 分支），防御未预见的字体注入点。仅在主机制**确实发现字体规则**时才挂载，因此对无字体定制的实例完全零干扰。

## 安装

1. 浏览器安装 [Tampermonkey](https://www.tampermonkey.net/) 或 [Violentmonkey](https://violentmonkey.github.io/) 扩展；
2. 扩展管理面板 → 新建脚本 → 粘贴 [`mastodon-v5-default-font.user.js`](mastodon-v5-default-font.user.js) 全部内容并保存；
3. 打开任意 Mastodon V5 实例即可生效，无需其他配置。

脚本声明 `@match *://*/*`，但内部按 URL 路径白名单（`/custom.css`、`/css/custom-*.css`）识别 Mastodon 的自定义 CSS；非 Mastodon 站点在页面加载 10 秒后自动停止观察，无任何常驻开销。

## 工作细节

- **`document-start` 即介入**：脚本在页面脚本之前运行，用 `MutationObserver` 监听 `<link>` 的插入，配合初始扫描，保证在自定义 CSS 生效前完成拦截（样式表加载完成前规则本就不生效，在 `load` 回调里同步清理，不产生可见闪烁）。
- **同源自定义 CSS**：直接操作其 CSSOM（`link.sheet`），删除 `@font-face`、剥离字体声明。
- **跨域自定义 CSS**：当 `WEB_DOMAIN` 与页面域名不同（如 `mastodon.online` 这类配置）时，自定义 CSS 指向主域名，`cssRules` 受同源策略限制无法读取。此时改用 `GM_xmlhttpRequest` 抓取内容 → 将相对 `url()` / `@import` 改写为绝对地址 → 注入带 nonce 的 `<style>` → 清理 → 禁用原 `<link>`。若脚本管理器未提供 `GM_xmlhttpRequest`，则直接禁用该样式表并在控制台提示（自定义字体同样不会生效）。
- **`@import` 子表**：父表清理时导入的子表往往尚未就绪，脚本对父表做有界轮询（250ms × 240 次，上限 60 秒），子表规则一出现立即清理；子表跨域不可读时整条移除该 `@import`（实例跨域导入的几乎都是 Google Fonts 之类的字体表）。
- **CSP 兼容**：Mastodon 生产环境的 CSP `style-src` 启用 nonce（`config/initializers/content_security_policy.rb:36,58`）。脚本从 `<meta name="style-nonce">`（`application.html.haml:39`）读取 nonce 后注入，避免兜底层/回退样式被 CSP 拦截。
- **`font` 简写**：`font` 简写会隐式设置 `font-family`。脚本解析其 family 部分（最后一个「尺寸/行高」记号之后的内容）并逐族校验：全部属于 CSS 通用族或 Mastodon 系统字体栈成员才保留，含任何具体字体（`Arial`、`Roboto`、`'Comic Sans'` 等）即整条移除。
- **尊重用户偏好**：若用户本人在 Mastodon 偏好设置中开启了「使用系统字体」，兜底层镜像 `system-font` 分支，不会强推 Inter。
- **SPA 重导航**：Mastodon 前端为单页应用，动态插入的自定义 CSS link 同样会被 MutationObserver 捕获并处理。

## 配置

脚本顶部配置区：

| 常量 | 默认值 | 说明 |
| --- | --- | --- |
| `RESTORE_DEFAULTS` | `true` | 兜底层开关。改为 `false` 则只清理实例自定义 CSS 中的字体规则，完全跟随 Mastodon 自身默认值（Mastodon 未来调整默认字体时无需同步脚本）。 |
| `DEFAULT_FONTS` | `Inter` / `Cal Sans UI` / `mastodon-font-monospace` | 兜底层重申的默认字体栈，来源 `basics.scss:11-13`。若未来 Mastodon 更改默认字体，按新版 `basics.scss` 更新此处即可。 |
| `CUSTOM_CSS_PATH_RE` | `/^\/(?:custom\.css\|css\/custom-[^/]+(?:\.css)?)$/` | 自定义 CSS 的 URL 路径白名单。 |
| `DEBUG` | `false` | 排查问题时改为 `true`，控制台输出调试日志。 |

## 验证情况

- **模拟实例测试**：本地 mock 站点（同源主路径 / `system-font` 偏好 / 无自定义 CSS / 跨域 + GM 回退 / `load` 后动态插入，共 5 个场景），通过 CDP 以等价 Tampermonkey `document-start` 的方式注入脚本，**31/31 断言通过**，全程无 CSP 违规。测试代码见 [`mock-test/cdp-test.js`](mock-test/cdp-test.js)。
- **真实实例冒烟**（mastodon.social，v5.0.4）：页面字体保持 `Inter`，无脚本报错；空自定义 CSS 不触发兜底层（零干扰）；动态注入跨域自定义字体 link 被正确拦截，页面字体不受影响。测试代码见 [`mock-test/smoke-real.js`](mock-test/smoke-real.js)。

## 常见问题

**Q: 会影响实例的其他自定义样式吗？**
不会。只删除字体相关规则（`@font-face`、`font-family`、`font` 简写、`--font-*` 变量），颜色、布局、间距等全部保留。

**Q: 我想跟随 Mastodon 未来版本的默认字体，不想硬编码？**
把脚本顶部的 `RESTORE_DEFAULTS` 改为 `false`。此时仅做 CSSOM 清理，字体完全由 Mastodon 自身的样式表决定。

**Q: 管理员把字体写在别处（内联 style、主题包）怎么办？**
Mastodon V5 的主题包与内联样式均不提供字体注入点（源码核对）；自定义 CSS 是唯一入口，且兜底层可防御未知注入点修改变量。若发现漏网场景欢迎提 issue。

**Q: 为什么脚本要 `@connect *`？**
跨域回退需要 `GM_xmlhttpRequest` 抓取主域名的自定义 CSS。介意的话可把 `@connect *` 改为你实际使用的实例域名。

**Q: 支持其他 Mastodon 版本 / glitch-soc / 长毛象中文站吗？**
机制针对 V5（v5.0.x 源码核对通过）；v4 及更早版本的字体注入方式不同，未做适配。glitch-soc 基于 V5 分支，理论兼容，未实测。

## 仓库结构

```
├── mastodon-v5-default-font.user.js   # 油猴脚本（交付物）
├── README.md                          # 中文说明（本文件）
├── README.en.md                       # English documentation
└── mock-test/                         # 测试环境
    ├── server.js                      # mock Mastodon 实例（同源 :8765 / 跨域 :8766）
    ├── cdp-test.js                    # 5 场景 31 断言回归测试（无头 Chrome + CDP）
    ├── smoke-real.js                  # 真实实例冒烟测试
    └── debug-import.js                # @import 清理调试工具
```

## 许可

MIT
