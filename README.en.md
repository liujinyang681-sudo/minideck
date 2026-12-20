<div align="center">

<img src="./assets/banner.svg" alt="MiniDeck Banner" width="820" />

<br />
<br />

**Zero-dependency, open-source dual-thread WeChat Mini Program browser runtime & desktop IDE workbench.**

No heavy DevTools · No QR login · Visual folder picker · Phone/Tablet/Custom viewports · Granular HMR · Headless Playwright E2E

[![License: MIT](https://img.shields.io/badge/License-MIT-07C160.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D18.0-339933.svg)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/Dependencies-Zero-18181B.svg)](#quick-start)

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
- **Desktop IDE Workbench**: Structured 2-level navigation (Activity Bar + Sub-menus) with `AppData`, `Storage`, `Network`, `Console`, `File Source Viewer`, and `Routes`.
- **Visual Directory Picker & Hot Project Switching**: Browse local drives/folders right inside the browser (auto-highlighting folders containing `app.json`) or open the native OS folder picker.
- **Multi-Device & Advanced Custom Viewport**: Switch across Phones, Foldables, Tablets (iPad Mini/Air/Pro), and Desktop viewports, plus **Settings → Advanced** custom screen width/height, DPR, saved presets, and mock GPS.
- **One-Click Static Site Build & Headless Playwright E2E**: Export a self-contained static web bundle for GitHub Pages/Vercel/Nginx, or run headless tests in CI via `@wxa-runner/playwright`.

## Quick Start

Requires **Node.js >= 18**. Zero `npm install` needed:

- **One-Click Launch (Recommended)**:
  - **Windows**: Double-click `start.bat` (or drag & drop any Mini Program folder directly onto `start.bat`!). Double-click `build.bat` to export a standalone static web bundle.
  - **macOS / Linux**: Double-click or run `./start.command`.

```bash
# Or launch via CLI:
node --test tests/*.test.js
node ./packages/cli/bin/wxa-runner.js dev ./examples/demo-miniapp --port 5173 --open
```

## License

[MIT](./LICENSE)
