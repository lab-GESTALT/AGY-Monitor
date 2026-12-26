<div align="center">

<img src="assets/agy-monitor-icon.png" alt="AGY Monitor 图标" width="128" height="128" />

# AGY Monitor

**Google Antigravity 本地实时性能监控与 Token 分析插件**

默认液态玻璃 / 经典双主题热切换 · 输入框 / 顶栏胶囊与页内悬浮窗 · 2×2 四维曲线/点阵趋势 · 纯吐字 TPS · 零外部依赖 · 零账号凭证触碰

[![Release](https://img.shields.io/github/v/release/infinitex233/AGY-Monitor?style=flat-square&color=007aff&label=release)](https://github.com/infinitex233/AGY-Monitor/releases/latest)
[![CI](https://img.shields.io/github/actions/workflow/status/infinitex233/AGY-Monitor/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/infinitex233/AGY-Monitor/actions/workflows/ci.yml)
[![Downloads](https://img.shields.io/github/downloads/infinitex233/AGY-Monitor/total?style=flat-square&color=0ea5e9)](https://github.com/infinitex233/AGY-Monitor/releases)
[![Stars](https://img.shields.io/github/stars/infinitex233/AGY-Monitor?style=flat-square&color=f59e0b)](https://github.com/infinitex233/AGY-Monitor/stargazers)
[![License](https://img.shields.io/github/license/infinitex233/AGY-Monitor?style=flat-square&color=3b82f6)](LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0%20npm-10b981?style=flat-square)](#本地开发)
[![Platforms](https://img.shields.io/badge/platforms-Windows%20%7C%20macOS%20%7C%20Linux-6366f1?style=flat-square)](#多端支持)
[![LINUX DO](https://img.shields.io/badge/Community-LINUX%20DO-1f2937?style=flat-square&logo=linux&logoColor=white)](https://linux.do)

简体中文 · [English](README.md)

[设计理念](#设计理念) · [界面预览](#界面预览) · [核心能力](#核心能力) · [安装与启用](#安装与启用) · [本地开发](#本地开发) · [致谢与许可](#致谢与许可)

<br />

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/hero-live-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="assets/screenshots/hero-live.png" />
  <img src="assets/screenshots/hero-live.png" alt="AGY Monitor 实时监控浮窗" width="100%" />
</picture>

<br />

[下载最新版本](https://github.com/infinitex233/AGY-Monitor/releases/latest) · [直接下载 `agy-monitor.zip`](https://github.com/infinitex233/AGY-Monitor/releases/latest/download/agy-monitor.zip)

</div>

---

## 设计理念

日常使用 Antigravity 时，我们真正高频关注的其实就两件事：**这一步生成有多快（速度、首字、缓存、上下文还剩多少）**，以及**今天和近期到底烧了多少 Token 与费用**。

**AGY Monitor**（基于 [`yuhuan-dev/antigravity-usage-monitor`](https://github.com/yuhuan-dev/antigravity-usage-monitor) 精简重组）秉持「克制、直觉、纯本地」的原则：

- **只保留核心监控**：去掉账号登录/切号、订阅额度轮询、配额预占估算、跨端会话迁移和宿主文案注入，界面回归干净的三栏结构（`实时监控` / `用量统计` / `偏好设置`）。
- **零账号风险面**：彻底移除 Google OAuth 流程与 PowerShell/DPAPI 本地凭证脚本，不读取、不存储任何账号令牌，所有数据严格来自本机 Antigravity 遥测与本地轨迹缓存。
- **独立发布与可选价格同步**：版本与更新完全托管在 `infinitex233/AGY-Monitor`，公开模型定价（[`pricing-catalog.json`](pricing-catalog.json)）可通过独立 GitHub Actions 工作流按需同步。

---

## 界面预览

<table>
  <tr>
    <td align="center" width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/capsule-hover-dark.png" />
        <source media="(prefers-color-scheme: light)" srcset="assets/screenshots/capsule-hover.png" />
        <img src="assets/screenshots/capsule-hover.png" alt="输入框胶囊与悬浮速览" width="100%" />
      </picture>
      <br />
      <b>输入框胶囊与悬浮速览</b>
      <br />
      <sub>默认挂载于输入框工具栏（亦支持切换至顶栏），常显实时速度、首字延迟、缓存命中率与上下文环，悬停即见 4 格速览与 10 通道上下文条</sub>
    </td>
    <td align="center" width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/popover-live-dark.png" />
        <source media="(prefers-color-scheme: light)" srcset="assets/screenshots/popover-live.png" />
        <img src="assets/screenshots/popover-live.png" alt="实时监控浮窗" width="100%" />
      </picture>
      <br />
      <b>实时监控浮窗</b>
      <br />
      <sub>单层滚动概览，整合纯吐字 TPS、10 通道上下文条、内联模型筛选、全列居中可排序明细表与 2×2 曲线 / 点阵三态切换</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/popover-analytics-dark.png" />
        <source media="(prefers-color-scheme: light)" srcset="assets/screenshots/popover-analytics.png" />
        <img src="assets/screenshots/popover-analytics.png" alt="用量统计面板" width="100%" />
      </picture>
      <br />
      <b>用量统计</b>
      <br />
      <sub>支持今天 / 24 小时 / 7 天 / 14 天 / 30 天 / 半年热力图与自定义周期，提供 Token 构成条、平滑趋势曲线与可排序模型用量表</sub>
    </td>
    <td align="center" width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/floating-live-dark.png" />
        <source media="(prefers-color-scheme: light)" srcset="assets/screenshots/floating-live.png" />
        <img src="assets/screenshots/floating-live.png" alt="页内悬浮窗" width="100%" />
      </picture>
      <br />
      <b>页内悬浮窗</b>
      <br />
      <sub>紧凑贴紧右下角边界的页内悬浮监控面板，支持拖拽定位、边缘缩放、锁定/还原与收起为迷你浮标</sub>
    </td>
  </tr>
</table>

---

## 核心能力

### 1. 输入框 / 顶栏状态胶囊、悬浮速览与页内悬浮窗
- **无侵入轻量挂载**：通过本地 CDP 在内存层渲染，**绝不修改**宿主 `app.asar` 安装包。
- **输入框优先胶囊与悬浮速览**：默认采用**输入框胶囊**（亦可在偏好设置切换为**顶部栏胶囊**停靠至顶栏），紧凑展示实时吐字速度、首字延迟、缓存命中率与上下文环；鼠标悬停展开 4 格实时速览与 10 通道上下文分布，点击开启完整三栏面板，右键快速刷新。
- **页内悬浮窗与迷你浮标**：支持将完整三栏面板固定为**页内悬浮窗**，默认以紧凑尺寸贴紧右下角边界并自动跨重启记忆位置、尺寸、锁定与收起状态；支持拖拽移动、边缘缩放、位置尺寸锁定/还原，以及一键收起为可拖拽迷你浮标（持续显示状态、实时速度与上下文占比）。

### 2. 「实时监控」：纯吐字 TPS + 上下文拆解 + 2×2 四维趋势
- **纯吐字速度与中位数聚合**：扣除原生首字等待并过滤极短解码、缓冲突发与异常高值，以有效单步速率的**中位数**真实反映纯吐字吞吐，同时汇总首字延迟、缓存命中率与预估费用。
- **10 类上下文窗口构成**：清晰拆分模型回复、工具结果、用户消息、子代理通知、压缩摘要、系统提示词、系统工具、MCP 工具、Skill 与用户规则，悬停任意分段即时高亮读数，支持主代理与子代理/蜂群切换查看。
- **单层滚动与调用明细三态切换（列表 / 曲线 / 点阵）**：会话总览与调用明细整合为统一单层滚动；默认展示全列居中、可排序的调用明细表（支持代理范围与模型多选内联筛选及 `.xlsx` / Markdown 导出），并可一键切换至最近 24 步的 2×2 平滑曲线或同步点阵趋势。
- **保留思考强度的模型名称**：提供**简洁**（如 `neon high`）与**完整**（如 `gemini-neon high`）两档模型名称显示，两种模式下均统一保留思考强度尾标。

### 3. 「用量统计」：时间趋势 + 半年热力图 + 可排序模型明细表
- **灵活周期切换**：内置 **今天、24 小时、7 天、14 天、30 天、全部、自定义** 时间窗口。
- **总 Token 构成条与三色图例**：输入、缓存读取与输出拆分一目了然，搭配百分比进度条与费用折算参考。
- **半年（26 周）自适应热力图**：`全部` 周期下自动渲染近半年每日热力图，自适应容器宽度完整呈现、无边缘裁切、无横向滚动；短周期下提供平滑趋势曲线与峰值标注。
- **可排序模型用量表与报表导出**：横向对比各模型的占比、Token 总量、预估费用、缓存命中率、平均速度、首字与调用次数，全部 8 列支持点击及键盘（`Tab / Enter / Space`）三态排序，并支持一键导出 `.xlsx` 与 Markdown 报告。

### 4. 「偏好设置」：单页轻量控制
- **外观与显示**：一键切换**语言**（跟随系统 / 简体中文 / English）、**界面风格**（默认液态玻璃 / 经典）、**主题色**（跟随宿主或 6 款预设色）、**字体大小**（小 / 标准 / 大 / 特大）、**模型名称**（简洁 / 完整，均保留思考强度）与**显示方式**（默认输入框胶囊 / 顶部栏胶囊 / 页内悬浮窗 / 仅侧边栏）。
- **数据与维护**：支持从 GitHub 检查插件更新、同步 [`pricing-catalog.json`](pricing-catalog.json) 公开定价目录，或按需重建缓存、恢复默认配置。

---

## 多端支持

| 运行环境 | 状态展示 | 监控面板 | 离线历史读取 | 修改 `app.asar` |
| :--- | :---: | :---: | :---: | :---: |
| **Antigravity 2.0 桌面端** | 输入框 / 顶栏胶囊 | 悬浮窗 / 页内悬浮窗 + 右侧辅助栏 | 支持 | 否 |
| **Antigravity IDE** | 输入框 / 顶栏胶囊 | 胶囊浮窗 / 页内悬浮窗 | 支持 | 否 |
| **Antigravity CLI (`agy`) / ACP** | 终端 `statusLine` | 独立 Web（`--port`） | 支持 | 否 |
| **SSH 远程 / 无头服务器** | 按远端窗口独立隔离 | 悬浮窗 / 带鉴权独立 Web | 支持 | 否 |

---

## 安装与启用

> [!IMPORTANT]
> 插件目录名**必须保持为 `agy-monitor`**，无需运行 `npm install`。

### 方式一：下载 Release 压缩包（推荐）

从 [Releases](https://github.com/infinitex233/AGY-Monitor/releases/latest) 下载 [`agy-monitor.zip`](https://github.com/infinitex233/AGY-Monitor/releases/latest/download/agy-monitor.zip)，解压到 `~/.gemini/config/plugins/` 下，使目录路径为 `~/.gemini/config/plugins/agy-monitor`。

<details>
<summary>Windows PowerShell 一键安装命令</summary>

```powershell
$pluginsDir = "$env:USERPROFILE\.gemini\config\plugins"
New-Item -ItemType Directory -Path $pluginsDir -Force | Out-Null
Invoke-WebRequest -Uri "https://github.com/infinitex233/AGY-Monitor/releases/latest/download/agy-monitor.zip" -OutFile "$env:TEMP\agy-monitor.zip"
Expand-Archive -Path "$env:TEMP\agy-monitor.zip" -DestinationPath $pluginsDir -Force
```

</details>

### 方式二：Git 克隆

```powershell
# Windows (PowerShell)
git clone --filter=blob:none --single-branch https://github.com/infinitex233/AGY-Monitor.git "$env:USERPROFILE\.gemini\config\plugins\agy-monitor"
```

```bash
# macOS / Linux
git clone --filter=blob:none --single-branch https://github.com/infinitex233/AGY-Monitor.git ~/.gemini/config/plugins/agy-monitor
```

### 启用与进阶用法

1. 在 Antigravity 左侧边栏进入 **Customizations → Installed**，找到 **AGY Monitor**（`agy-monitor`）并启用。
2. 若使用 **Antigravity IDE**，首次启用后重启一次 IDE，保持默认「输入框胶囊」即可在输入框工具栏看到胶囊（也可在偏好设置中切换为「顶部栏胶囊」停靠至顶栏，或切换为「页内悬浮窗」固定在页内）。
3. 如需在纯终端或服务器环境下访问面板，可运行独立 Web 服务（绑定非回环地址时强制要求 `--token` 或环境变量 `USAGE_MONITOR_STANDALONE_TOKEN`）：

```bash
node ~/.gemini/config/plugins/agy-monitor/sidecars/panel/standalone.mjs --port 8787
```

所有设置与解析缓存保存在 `~/.gemini/antigravity/sidecar_data/agy-monitor/`，升级版本不会丢失既有统计记录。

---

## 本地开发

前后端完全使用纯 Node.js ESM（推荐 Node.js 22.5+ 以使用内置 `node:sqlite`）及自研轻量响应式组件引擎（`defineComponent` + 增量 DOM 修补，宿主注入层使用 Shadow DOM 样式隔离），**零外部 npm 依赖**：

```bash
cd sidecars/panel

# 修改 src/ 后构建产物（生成 app.js 与 styles.css）
npm run build

# 运行全套单元测试与集成测试
npm test

# 打包仅含运行时必需文件的纯净发行包（dist/agy-monitor.zip）
npm run pack:release
```

---

## 致谢与许可

- **上游项目**：本项目基于 [yuhuan-dev/antigravity-usage-monitor](https://github.com/yuhuan-dev/antigravity-usage-monitor) 二次开发与深度精简，衷心感谢原作者优秀的底层采集、协议解析与基础架构设计。
- **社区支持**：认可并感谢 [LINUX DO](https://linux.do) 社区提供开放、友善的技术交流平台，欢迎交流与反馈。
- **开源协议**：遵循 [GNU General Public License v3.0](LICENSE) 发布。
