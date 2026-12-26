<div align="center">

<img src="assets/agy-monitor-icon.png" alt="AGY Monitor icon" width="128" height="128" />

# AGY Monitor

**Local real-time telemetry & token analytics plugin for Google Antigravity**

Default Liquid Glass & Classic dual themes · Composer / Titlebar capsule & Floating window · 2×2 four-metric live trends · Pure Decode TPS · Zero npm dependencies · Zero credential access

[![Release](https://img.shields.io/github/v/release/infinitex233/AGY-Monitor?style=flat-square&color=007aff&label=release)](https://github.com/infinitex233/AGY-Monitor/releases/latest)
[![CI](https://img.shields.io/github/actions/workflow/status/infinitex233/AGY-Monitor/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/infinitex233/AGY-Monitor/actions/workflows/ci.yml)
[![Downloads](https://img.shields.io/github/downloads/infinitex233/AGY-Monitor/total?style=flat-square&color=0ea5e9)](https://github.com/infinitex233/AGY-Monitor/releases)
[![Stars](https://img.shields.io/github/stars/infinitex233/AGY-Monitor?style=flat-square&color=f59e0b)](https://github.com/infinitex233/AGY-Monitor/stargazers)
[![License](https://img.shields.io/github/license/infinitex233/AGY-Monitor?style=flat-square&color=3b82f6)](LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0%20npm-10b981?style=flat-square)](#local-development)
[![Platforms](https://img.shields.io/badge/platforms-Windows%20%7C%20macOS%20%7C%20Linux-6366f1?style=flat-square)](#client-support)
[![LINUX DO](https://img.shields.io/badge/Community-LINUX%20DO-1f2937?style=flat-square&logo=linux&logoColor=white)](https://linux.do)

[简体中文](README.zh-CN.md) · English

[Why AGY Monitor](#why-agy-monitor) · [Screenshots](#screenshots) · [Features](#features) · [Installation](#installation) · [Local Development](#local-development) · [License](#acknowledgments--license)

<br />

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/hero-live-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="assets/screenshots/hero-live.png" />
  <img src="assets/screenshots/hero-live.png" alt="AGY Monitor Live Popover Preview" width="100%" />
</picture>

<br />

[Latest Release](https://github.com/infinitex233/AGY-Monitor/releases/latest) · [Download `agy-monitor.zip`](https://github.com/infinitex233/AGY-Monitor/releases/latest/download/agy-monitor.zip)

</div>

---

## Why AGY Monitor

When working inside Antigravity, two questions matter most: **how fast is the current turn performing** (throughput, TTFT, live cache hit, context pressure), and **how many tokens and estimated dollars have been spent today and over recent weeks**.

**AGY Monitor** (streamlined from [`yuhuan-dev/antigravity-usage-monitor`](https://github.com/yuhuan-dev/antigravity-usage-monitor)) strips away everything unrelated to pure telemetry:

- **Focused 3-Tab Interface**: Consolidated into **Live Monitor**, **Analytics**, and **Preferences** — removing subscription quota polling, account switching, quota reservation heuristics, cross-client session migration, and host UI translation injection.
- **Zero Account & Credential Surface**: Ships with no OAuth login flows and no PowerShell/DPAPI credential scripts. All metrics are read strictly from local Antigravity telemetry and trajectory caches.
- **Independent Releases & Pricing Sync**: Updates and releases target `infinitex233/AGY-Monitor`, while public API pricing in [`pricing-catalog.json`](pricing-catalog.json) can be synced selectively via a standalone GitHub Actions workflow.

---

## Screenshots

<table>
  <tr>
    <td align="center" width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/capsule-hover-dark.png" />
        <source media="(prefers-color-scheme: light)" srcset="assets/screenshots/capsule-hover.png" />
        <img src="assets/screenshots/capsule-hover.png" alt="Composer Capsule and Hover Preview" width="100%" />
      </picture>
      <br />
      <b>Composer Capsule &amp; Hover Card</b>
      <br />
      <sub>Live speed, TTFT, cache hit, and context ring mounted in the composer toolbar (or titlebar) — hover for 4 KPI cards &amp; 10-channel context bar</sub>
    </td>
    <td align="center" width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/popover-live-dark.png" />
        <source media="(prefers-color-scheme: light)" srcset="assets/screenshots/popover-live.png" />
        <img src="assets/screenshots/popover-live.png" alt="Live Monitor Popover" width="100%" />
      </picture>
      <br />
      <b>Live Monitor Popover</b>
      <br />
      <sub>Unified single-scroll overview with Pure Decode TPS, 10-channel context bar, inline model filter, centered sortable step table, and 2×2 curve / dot-matrix switch</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/popover-analytics-dark.png" />
        <source media="(prefers-color-scheme: light)" srcset="assets/screenshots/popover-analytics.png" />
        <img src="assets/screenshots/popover-analytics.png" alt="Usage Analytics" width="100%" />
      </picture>
      <br />
      <b>Usage Analytics</b>
      <br />
      <sub>Today / 24h / 7d / 14d / 30d / 26-week heatmap / custom windows, token composition bar, smooth trend curve, and sortable model breakdown</sub>
    </td>
    <td align="center" width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/floating-live-dark.png" />
        <source media="(prefers-color-scheme: light)" srcset="assets/screenshots/floating-live.png" />
        <img src="assets/screenshots/floating-live.png" alt="In-Page Floating Window" width="100%" />
      </picture>
      <br />
      <b>In-Page Floating Window</b>
      <br />
      <sub>Compact bottom-right floating panel anchored flush to the viewport edge — supports titlebar drag, edge/corner resizing, lock/reset, and collapsible floating pill</sub>
    </td>
  </tr>
</table>

---

## Features

### 1. Composer / Titlebar Capsule, Quick Hover Card & Floating Window
- **Non-Invasive Mounting**: Injects overlays cleanly in memory over local CDP — **never modifies** the host `app.asar` bundle.
- **Composer-First Capsule & Hover Preview**: Mounts by default in the Antigravity composer toolbar (**Composer Capsule**) or docks to the titlebar (**Titlebar Capsule**), showing live decode speed, TTFT, cache hit rate, and context ring; hover for a 4-card live snapshot and 10-channel context bar, click to toggle the 3-tab popover, or right-click to refresh.
- **In-Page Floating Window & Pill Badge**: Pin the full 3-tab panel directly inside the page — defaulting to a compact bottom-right layout anchored flush to the viewport drag boundary that persists position, size, lock, and collapsed state across Antigravity restarts — with titlebar dragging, edge/corner resizing, lock/reset controls, and one-click collapse into a draggable floating pill showing live status, speed, and context usage.

### 2. Live Monitor: Pure Decode TPS, Context Channels & 2×2 Trend Switch
- **Pure Decode TPS & Median Aggregation**: Excludes native TTFT, ultra-short decodes, buffered bursts, and extreme outliers, aggregating valid steps via **median** alongside TTFT, cache hit rate, and estimated cost.
- **10-Channel Context Window**: Visualizes how context capacity is divided across model replies, tool outputs, user turns, subagent notices, compaction summaries, system prompts, system tools, MCP tools, skills, and user rules — with interactive hover dimming and inline readout pill.
- **Unified Scroll & Call Details (`List / Curve / Dots`)**: Merges session overview and embedded call details into a single scroll container; defaults to a centered, sortable step table (with inline agent-scope & model multi-select filters and `.xlsx` / Markdown export) and switches seamlessly to synchronized 2×2 curve or dot-matrix trends for the latest 24 steps.
- **Effort-Preserving Model Labels**: Switch between **Short** (`neon high`) and **Full** (`gemini-neon high`) model names while consistently preserving thinking-effort tiers across both modes.

### 3. Analytics: Trends, Full-Fit 6-Month Heatmap & Sortable Model Table
- **Preset & Custom Windows**: Inspect **Today**, **24h**, **7d**, **14d**, **30d**, **All**, or custom date spans.
- **Token Composition & Breakdown Bar**: Input, cache read, and output totals paired with color-coded legend dots and a proportional segment bar.
- **Full-Fit 6-Month Calendar Heatmap**: Selecting **All** renders a 26-week daily activity heatmap scaled cleanly to the panel width with zero edge clipping or horizontal scrolling; shorter windows display smooth trend curves with peak callouts.
- **Sortable Model Breakdown & Export**: Compare share, total tokens, estimated USD cost, cache hit %, average speed, TTFT, and call count across models with 3-state click and keyboard sorting (`Tab` / `Enter` / `Space`), plus one-click `.xlsx` and Markdown report export.

### 4. Streamlined Single-Page Preferences
- Configure **Language** (`Follow System` / `简体中文` / `English`), **UI Style** (`Liquid Glass` by default / `Classic`), **Accent Color**, **Font Size** (`Small` / `Default` / `Large` / `XL`), **Model Name** (`Short` / `Full`, both preserving thinking effort), **Display Mode** (`Composer Capsule` by default / `Titlebar Capsule` / `Floating Window` / `Sidebar Only`), **Sync Pricing**, **Check Updates**, **Rebuild Cache**, and **Reset Defaults** on a single clean page.

---

## Client Support

| Client / Environment | Status Bar / Capsule | Monitor Panel | Offline History | Modifies `app.asar` |
| :--- | :---: | :---: | :---: | :---: |
| **Antigravity 2.0 Desktop** | Composer / Titlebar | Hover Popover / Floating Window + Auxiliary Pane | Yes | No |
| **Antigravity IDE** | Composer / Titlebar | Capsule Popover / Floating Window | Yes | No |
| **Antigravity CLI (`agy`) / ACP** | Terminal `statusLine` | Standalone Web (`--port`) | Yes | No |
| **SSH Remote / Headless** | Isolated per endpoint | Popover / `--token` Web UI | Yes | No |

---

## Installation

> [!IMPORTANT]
> Keep the installed directory named **`agy-monitor`**. No `npm install` step is needed.

### Option 1: Download Release Archive (Recommended)

Download [`agy-monitor.zip`](https://github.com/infinitex233/AGY-Monitor/releases/latest/download/agy-monitor.zip) from [Releases](https://github.com/infinitex233/AGY-Monitor/releases/latest) and extract it into `~/.gemini/config/plugins/` so the resulting directory is `~/.gemini/config/plugins/agy-monitor`.

<details>
<summary>Windows PowerShell one-liner</summary>

```powershell
$pluginsDir = "$env:USERPROFILE\.gemini\config\plugins"
New-Item -ItemType Directory -Path $pluginsDir -Force | Out-Null
Invoke-WebRequest -Uri "https://github.com/infinitex233/AGY-Monitor/releases/latest/download/agy-monitor.zip" -OutFile "$env:TEMP\agy-monitor.zip"
Expand-Archive -Path "$env:TEMP\agy-monitor.zip" -DestinationPath $pluginsDir -Force
```

</details>

### Option 2: Git Clone

```powershell
# Windows (PowerShell)
git clone --filter=blob:none --single-branch https://github.com/infinitex233/AGY-Monitor.git "$env:USERPROFILE\.gemini\config\plugins\agy-monitor"
```

```bash
# macOS / Linux
git clone --filter=blob:none --single-branch https://github.com/infinitex233/AGY-Monitor.git ~/.gemini/config/plugins/agy-monitor
```

### Enable & Standalone Web Mode

1. Open **Customizations → Installed** in Antigravity and enable **AGY Monitor** (`agy-monitor`).
2. For **Antigravity IDE**, restart the IDE once after enabling to mount the capsule in the composer toolbar by default (or switch to **Titlebar Capsule** / **Floating Window** in Preferences).
3. For headless/remote environments, launch the built-in standalone server (non-loopback bindings require `--token <secret>` or `USAGE_MONITOR_STANDALONE_TOKEN`):

```bash
node ~/.gemini/config/plugins/agy-monitor/sidecars/panel/standalone.mjs --port 8787
```

Settings and local trajectory caches persist under `~/.gemini/antigravity/sidecar_data/agy-monitor/`.

---

## Local Development

Both backend and frontend use pure Node.js ESM (Node.js 22.5+ recommended for built-in `node:sqlite`) and a lightweight custom reactive UI runtime (`defineComponent` + incremental DOM patching with Shadow DOM isolation) — **zero external npm dependencies**:

```bash
cd sidecars/panel

# Rebuild app.js and styles.css after editing src/
npm run build

# Run full unit & integration test suite
npm test

# Package clean runtime archive (dist/agy-monitor.zip)
npm run pack:release
```

---

## Acknowledgments & License

- **Upstream Attribution**: Forked and streamlined from [yuhuan-dev/antigravity-usage-monitor](https://github.com/yuhuan-dev/antigravity-usage-monitor). Huge thanks to the upstream author for the foundational telemetry collector, protobuf/SQLite readers, and overlay bridge architecture.
- **Community**: Thanks to the [LINUX DO](https://linux.do) community for providing an open and welcoming space for technical discussion and feedback.
- **License**: Distributed under the [GNU General Public License v3.0](LICENSE).
