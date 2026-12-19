# Mastodon V5 Restore Default Fonts

![Version](https://img.shields.io/badge/version-1.0.0-blue) ![License](https://img.shields.io/badge/license-MIT-green) ![Tested](https://img.shields.io/badge/tested-Mastodon%20v5.0.4-purple)

A userscript for Tampermonkey / Violentmonkey that blocks custom fonts set by a Mastodon V5 instance admin via **Administration → Appearance → Custom CSS**, restoring the Mastodon default fonts (body: **Inter**, headings: **Cal Sans UI**, monospace), while **keeping every other style** in the instance's custom CSS (colors, layout, radii, etc.).

> Download from Greasy Fork: [https://greasyfork.org/scripts/611827](https://greasyfork.org/scripts/611827)

> 中文文档：[README.md](README.md)

## Table of Contents

- [Background & How It Works](#background--how-it-works)
- [Installation](#installation)
- [Implementation Details](#implementation-details)
- [Configuration](#configuration)
- [Verification](#verification)
- [FAQ](#faq)
- [Repository Layout](#repository-layout)
- [License](#license)

## Background & How It Works

The following was verified against a [shallow git clone of the Mastodon v5.0.4 source](https://github.com/mastodon/mastodon/tree/v5.0.4) (file/line references refer to that release):

1. **There is no dedicated instance font setting.** The only way for an admin to customize fonts is the "Custom CSS" field under Administration → Appearance. That CSS is served from `/custom.css` or `/css/custom-<first 8 hex of digest>.css` (`config/routes.rb:57-58`, `app/controllers/custom_css_controller.rb`) and injected as a `<link rel="stylesheet">` in the main layout's `<head>` (`app/views/layouts/application.html.haml:41`, `app/helpers/theme_helper.rb:42-51`).
2. **Default fonts are defined as CSS variables on `<html>`** (`app/javascript/styles/mastodon/basics.scss:11-13`):

   ```scss
   --font-body:      Inter, sans-serif;
   --font-heading:   Cal Sans UI, sans-serif;
   --font-monospace: mastodon-font-monospace, monospace;
   ```

   `body` and all components resolve their fonts through `var(--font-*)`. When a user enables "Use system fonts" in Preferences → Appearance, the server adds a `system-font` class to `<html>` (`app/helpers/application_helper.rb:194`) and the variables switch to a system font stack (the `.system-font` branch in `basics.scss`, where `--font-monospace: monospace`).
3. **Mastodon v5 always emits the custom CSS link**, even when the admin never configured one — with empty content the file is named `custom-e3b0c442.css` (`e3b0c442` is exactly the first 8 hex digits of the SHA-256 digest of an empty string).

The script therefore uses two layers:

- **Primary mechanism — CSSOM cleaning**: locate the instance's custom CSS stylesheet, delete every `@font-face` rule, and strip `font-family`, the `font` shorthand (including unquoted forms such as `font: 14px CustomFont`), and `--font-*` / `--system-font-stack` variable declarations. All other declarations are kept untouched, so Mastodon's own default font rules simply take effect again — no non-font styling is affected.
- **Safety net — variable reassertion**: re-declare the three `--font-*` variables with `!important` using the defaults from `basics.scss` (mirroring the `system-font` branch), defending against unforeseen font-injection vectors. It is mounted **only when the primary mechanism actually finds font rules**, so instances without font customization remain completely untouched.

## Installation

1. Install the [Tampermonkey](https://www.tampermonkey.net/) or [Violentmonkey](https://violentmonkey.github.io/) browser extension;
2. Open the extension's dashboard → Create a new script → paste the full contents of [`mastodon-v5-default-font.user.js`](mastodon-v5-default-font.user.js) and save;
3. Visit any Mastodon V5 instance — it works out of the box.

The script declares `@match *://*/*`, but identifies Mastodon's custom CSS by a URL path whitelist (`/custom.css`, `/css/custom-*.css`); on non-Mastodon sites it stops observing 10 seconds after page load, leaving no standing overhead.

## Implementation Details

- **Runs at `document-start`**: the script executes before page scripts and uses a `MutationObserver` to catch injected `<link>` elements, combined with an initial scan, so interception happens before the custom CSS takes effect (stylesheet rules do not apply before the sheet finishes loading; cleaning synchronously in the `load` callback produces no visible flicker).
- **Same-origin custom CSS**: cleaned directly through its CSSOM (`link.sheet`) — `@font-face` rules deleted, font declarations stripped.
- **Cross-origin custom CSS**: when `WEB_DOMAIN` differs from the page's domain (e.g. `mastodon.online`-style deployments), the custom CSS points at the main domain and `cssRules` cannot be read cross-origin. The script then fetches the content with `GM_xmlhttpRequest` → rewrites relative `url()` / `@import` references to absolute ones → injects a nonce'd `<style>` → cleans it → disables the original `<link>`. If the script manager does not provide `GM_xmlhttpRequest`, the stylesheet is disabled outright with a console notice (custom fonts still never apply).
- **`@import` child sheets**: when the parent sheet is cleaned, imported child sheets are often not ready yet. The script polls the parent sheet with a bounded loop (250ms × 240, 60s cap) and cleans each child as soon as its rules appear; if a child sheet is cross-origin and unreadable, the whole `@import` rule is removed (cross-origin imports in instance CSS are almost always font sheets such as Google Fonts).
- **CSP compatibility**: Mastodon's production CSP enables nonces for `style-src` (`config/initializers/content_security_policy.rb:36,58`). The script reads the nonce from `<meta name="style-nonce">` (`application.html.haml:39`) before injecting, so the safety net and fallback styles are not blocked by CSP.
- **The `font` shorthand**: it implicitly sets `font-family`. The script parses its family part (everything after the last size/line-height token) and checks each family: the declaration is kept only if every family is a CSS generic family or a member of Mastodon's system font stack; any concrete font (`Arial`, `Roboto`, `'Comic Sans'`, …) removes the whole declaration.
- **Respects user preference**: if the user has enabled "Use system fonts" in their own Mastodon preferences, the safety net mirrors the `system-font` branch instead of forcing Inter.
- **SPA re-navigation**: the Mastodon frontend is a single-page app; dynamically inserted custom CSS links are captured by the same `MutationObserver` and handled identically.

## Configuration

Constants at the top of the script:

| Constant | Default | Description |
| --- | --- | --- |
| `RESTORE_DEFAULTS` | `true` | Safety-net switch. Set to `false` to only strip font rules from the instance's custom CSS and follow Mastodon's own defaults exactly (no script update needed if Mastodon changes its default fonts). |
| `DEFAULT_FONTS` | `Inter` / `Cal Sans UI` / `mastodon-font-monospace` | Font stacks reasserted by the safety net, from `basics.scss:11-13`. If a future Mastodon release changes its defaults, update this from the new `basics.scss`. |
| `CUSTOM_CSS_PATH_RE` | `/^\/(?:custom\.css\|css\/custom-[^/]+(?:\.css)?)$/` | URL path whitelist for custom CSS. |
| `DEBUG` | `false` | Set to `true` to emit debug logs to the console while troubleshooting. |

## Verification

- **Mock instance tests**: a local mock site covering five scenarios (same-origin / `system-font` preference / no custom CSS / cross-origin + GM fallback / dynamically inserted after `load`). The script was injected via CDP, equivalent to Tampermonkey's `document-start`: **31/31 assertions passed**, no CSP violations throughout. Test code: [`mock-test/cdp-test.js`](mock-test/cdp-test.js).
- **Real-instance smoke test** (mastodon.social, v5.0.4): page fonts remain `Inter`, no script errors; the empty custom CSS does not trigger the safety net (zero interference); a dynamically injected cross-origin custom-font link is correctly neutralized without affecting page fonts. Test code: [`mock-test/smoke-real.js`](mock-test/smoke-real.js).

## FAQ

**Q: Does it affect other custom styles from my instance?**
No. Only font-related rules are removed (`@font-face`, `font-family`, the `font` shorthand, `--font-*` variables); colors, layout, spacing, and everything else are preserved.

**Q: I want to follow Mastodon's default fonts in future releases instead of hardcoding them.**
Set `RESTORE_DEFAULTS` at the top of the script to `false`. The script then only performs CSSOM cleaning, and fonts are decided entirely by Mastodon's own stylesheets.

**Q: What if an admin puts fonts somewhere else (inline styles, theme packs)?**
Neither theme packs nor inline styles offer a font injection point in Mastodon V5 (verified in source); Custom CSS is the only entry point, and the safety net defends the variables against unknown injection vectors. If you find a gap, please open an issue.

**Q: Why does the script declare `@connect *`?**
The cross-origin fallback needs `GM_xmlhttpRequest` to fetch the custom CSS from the main domain. If you prefer, replace `@connect *` with the actual domain of your instance.

**Q: Does it support other Mastodon versions / glitch-soc?**
The mechanism targets V5 (verified against the v5.0.x source); V4 and earlier used a different font-injection approach and are not supported. glitch-soc is based on the V5 branch and should work in theory, but is untested.

## Repository Layout

```
├── mastodon-v5-default-font.user.js   # The userscript (deliverable)
├── README.md                          # 中文文档
├── README.en.md                       # English documentation (this file)
└── mock-test/                         # Test environment
    ├── server.js                      # Mock Mastodon instance (same-origin :8765 / cross-origin :8766)
    ├── cdp-test.js                    # 5-scenario, 31-assertion regression test (headless Chrome + CDP)
    ├── smoke-real.js                  # Real-instance smoke test
    └── debug-import.js                # Debug tool for @import cleaning
```

## License

MIT
