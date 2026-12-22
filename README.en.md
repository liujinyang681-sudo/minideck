<div align="center">

<img src="./assets/banner.svg" alt="MiniDeck Banner" width="820" />

<br />
<br />

**Zero-dependency, open-source dual-thread WeChat Mini Program browser runtime & desktop IDE workbench.**

No heavy DevTools · No QR login · Visual folder picker · Phone/Tablet/Custom viewports · Granular HMR · Headless Playwright E2E

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D18.0-339933.svg)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/Dependencies-Zero-18181B.svg)](#quick-start)
[![CI](https://github.com/liujinyang681-sudo/minideck/actions/workflows/ci.yml/badge.svg)](https://github.com/liujinyang681-sudo/minideck/actions/workflows/ci.yml)

[简体中文](./README.md) | **English** | [Architecture Deep Dive](./docs/architecture.md)

</div>

---

## Live Workbench Preview

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./assets/screenshot-workbench.png" alt="MiniDeck WXML Element Inspector & WXS/Swiper/Picker" />
      <br /><sub>Interactive WXML Element Inspector · WXS / Swiper / Picker · Offline LAN QR Preview</sub>
    </td>
    <td width="50%" align="center">
      <img src="./assets/screenshot-devices.png" alt="MiniDeck 32 Calibrated Devices" />
      <br /><sub>32 Calibrated Devices (Inches + CSS Viewport + Physical Pixels) · Search & Filter</sub>
    </td>
  </tr>
</table>

---

## Inspiration & Credits

**MiniDeck** is inspired by the architectural concept pioneered by **`open-wxa/wxa-runner`** (created by `dbaazz`, now archived/taken down): running WeChat Mini Programs directly inside standard browsers by emulating the native dual-thread host layer rather than rewriting apps into H5.

Building upon that insight, **MiniDeck** is a **100% clean-room, zero-dependency open-source reimplementation and expansion**:
- **Clean-room & Legally Safe**: Contains zero proprietary Tencent runtime libraries or official compiler binaries (`wcc`/`wcsc`). Everything is built from scratch with Node.js and standard Web APIs.
- **Incremental Keyed DOM Diff & Full Component Engine (v1.5.0)**: Patches DOM nodes in place (preserving scroll offset, input focus, and CSS transitions), supports default & named `<slot>`, `Behavior` mixins, `created`/`attached`/`ready`/`detached` lifetimes, `observers`, cross-file `<import>`/`<include>`, `wx.createSelectorQuery()`, `miniprogram_npm` resolution, and zero-dependency ESM (`import`/`export`) transpilation.
- **Visual Directory Picker & Hot Project Switching**: Browse local drives/folders right inside the browser (auto-highlighting folders containing `app.json`) or open the native OS folder picker.
- **Multi-Device & Advanced Custom Viewport**: Switch across Phones, Foldables, Tablets (iPad Mini/Air/Pro), and Desktop viewports, plus **Settings → Advanced** custom screen width/height, DPR, saved presets, and mock GPS.
- **One-Click Static Site Build & Headless Playwright E2E**: Export a self-contained static web bundle for GitHub Pages/Vercel/Nginx, or run headless tests in CI via `@wxa-runner/playwright`.

## Dual Editions: Preview vs Studio (Single Kernel, Always in Sync)

Both editions share **100% of the exact same compiler, dual-thread runtime, 32 calibrated devices, Element Inspector, and security layer**, built simultaneously from a single codebase so every future feature and bug fix stays permanently synchronized:

| Feature | **MiniDeck Preview** (Read-Only) | **MiniDeck Studio** (Built-in Editor) |
| :--- | :--- | :--- |
| Positioning | Matches original `wxa-runner` read-only preview workflow — ideal alongside VS Code / Cursor or for safe stakeholder demos | All-in-one browser workbench for live editing + instant HMR |
| Runtime, HMR, WXS, 32 Devices, Inspector, QR | Full (Always in sync) | Full (Always in sync) |
| Built-in Code Editor & Auto-Save to Disk | **Kernel-enforced Read-Only** (`403` on write/create APIs, editor controls hidden) | **Full** (`Ctrl+S`, 1.5s debounce / 1·3·5 min interval auto-save, revert, new file) |
| Launch Script / CLI | `start-preview.bat` / `--edition preview` | `start.bat` / `--edition studio` |

## Quick Start

Requires **Node.js >= 18** (or download standalone Windows `.exe` packages for **Studio** or **Preview** from [Releases](https://github.com/liujinyang681-sudo/minideck/releases/latest)). Zero `npm install` needed:

- **One-Click Launch**:
  - **Studio (Editable)**: `start.bat` (Windows) / `./start.command` (macOS) / `./start.sh` (Linux)
  - **Preview (Read-Only)**: `start-preview.bat` (Windows) / `./start-preview.command` (macOS) / `./start-preview.sh` (Linux)

```bash
# Run all 29 automated, DOM diff, npm/ESM & security tests:
npm test

# Launch Studio (editable) or Preview (read-only):
node ./packages/cli/bin/wxa-runner.js dev ./examples/demo-miniapp --edition studio --port 5173 --open
node ./packages/cli/bin/wxa-runner.js dev ./examples/demo-miniapp --edition preview --port 5173 --open
```

## License

[MIT + NO CLAUDE License (MITNC-1.0)](./LICENSE) (`LicenseRef-MITNC-1.0`, source-available)
