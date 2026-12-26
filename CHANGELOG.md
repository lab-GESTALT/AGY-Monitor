# Changelog

All notable changes to **AGY Monitor** are documented in this file.

## [1.3.10] - 2026-12

### 更新内容

- 适配新版 Gemini 模型命名并补齐定价目录：为 `Gemini Neon / Carbon / Argon / Hydrogen / Helium / Helix` 补全无 `4` 键名（含 `gemini-carbon-*`、`gemini-argon-*` 及其历史费率阶段与部署别名），统一前后端模型标签、短名、编排器标注与历史用量归并，并在运行时加载与上游价格同步工作流中自动保持新旧键双向对齐。
- 优化思考强度展示格式：简洁模式下保留模型本体连字符，思考强度改用空格分隔（如 `neon high`、`3.8-flash high`、`opus-5.5 xhigh`）；完整模式下原始上游 ID 已含档位时原样保留，未含档位时以空格补显（如 `gemini-neon high`、`gemini-3.8-flash-n high`），悬停提示保留原始上游 ID，同时统一新旧及空格/连字符格式的颜色映射。
- 修复编排器与多档位解析边界：修复不透明 `gemini-pro-orchestrator` 与历史占位符的计价优先级，支持空格分隔的模型与档位名称（如 `Gemini Neon Extra High`、`Orchestrator Gemini Neon High`），CLI `statusLine` 避免重复展示思考强度，步骤表模型筛选与列宽测算同步统一。
- 完善文档视觉展示：为中英文 README 补充深色模式预览图与透明背景图标，并同步更新设置页及文档中的模型名称示例。

### What's Changed

- Adopt updated Gemini model naming and expand pricing catalog coverage: add non-`4` catalog entries for `Gemini Neon / Carbon / Argon / Hydrogen / Helium / Helix` (including `gemini-carbon-*` and `gemini-argon-*` with historical rate phases and deployment aliases), unify model labels, short names, orchestrator annotations, and historical usage aggregation across frontend and backend, and maintain bidirectional alias parity in runtime catalog loading and upstream pricing sync.
- Refine thinking-effort display formatting: keep hyphens inside model names while separating trailing thinking effort with a space in short mode (e.g. `neon high`, `3.8-flash high`, `opus-5.5 xhigh`); in full mode, preserve raw upstream IDs that already include a tier verbatim and append space-separated effort only when absent (e.g. `gemini-neon high`, `gemini-3.8-flash-n high`) with raw IDs in tooltips, keeping deterministic model colors consistent across formats.
- Fix orchestrator pricing and effort-parsing edge cases: resolve pricing priority for opaque `gemini-pro-orchestrator` routes and legacy placeholders, parse space-separated model and effort labels (e.g. `Gemini Neon Extra High`, `Orchestrator Gemini Neon High`), prevent duplicate effort display in CLI `statusLine`, and align step-table model filtering and width measurement.
- Polish documentation assets: add dark-mode preview screenshots and a transparent icon to the English and Chinese READMEs, and update model name examples across settings and documentation.

[Full Changelog](https://github.com/infinitex233/AGY-Monitor/compare/v1.3.9...v1.3.10)

## [1.3.9] - 2026-12

### 更新内容

- 全面兼容 Antigravity 2.40+ / 2.42.0 Remote-SSH 窗口识别与跨端口 Sidecar 请求（#7，感谢 @YuanLearned）：支持 `(SSH: <host>)` 与 `[SSH: <host>]` 锚定标题识别、`window.__APP_CONFIG__` 缺失场景的双信号宿主校验，以及内置 Sidecar 对跨端口回环与同主机内网地址的访问校验（保持严格同主机限制与写接口 `Content-Type: application/json` 校验，独立 Web 面板 `standalone.mjs` 维持原回环约束）。
- 增强远端 SSH RPC 回退、多目标故障转移与双控制器租约稳定性：在远端窗口 RPC 中为 `/connect-websocket` 预留动态预算并缓存已验证的 WS 传输通道，按剩余目标均分多窗口故障转移超时；延长桥接租约 TTL 至 30 秒，新增活跃 Leader 守卫、控制器级引用计数续租心跳与停止前优先释放租约机制，并支持同轮多窗口并发同步与未注册端点事件唤醒。
- 提升 Remote-SSH 遥测性能与重连数据一致性：不再阻塞等待云端定价目录同步，在无法直连 Tier-1 时并行获取模型与轨迹数据，为 503 重启态请求增加可取消退避与跨通道端点校验；按连接代次与冻结签名隔离重连后的轨迹缓存写入、去重请求与 Tier-2 熔断状态，并将多窗口 `(baseUrl, csrfToken)` 作为原子连接对同步（大小写标题切换不再误触发缓存失效）。
- 升级提示：若通过应用内热更新从 `v1.3.8` 及更早版本升级，因 Sidecar 父进程（`main.mjs`）常驻宿主网关，请重启一次 Antigravity 以使跨端口请求校验立即生效。

### What's Changed

- Support Antigravity 2.40+ / 2.42.0 Remote-SSH windows and cross-port Sidecar requests (#7, thanks @YuanLearned): recognize anchored `(SSH: <host>)` and `[SSH: <host>]` titles, add dual-signal host verification when `window.__APP_CONFIG__` is absent, and allow same-host cross-port loopback and RFC1918 requests in the embedded Sidecar (enforcing same-host isolation and `application/json` checks on mutating POST routes while keeping `standalone.mjs` strictly loopback-only).
- Improve remote SSH RPC fallback, multi-target failover, and dual-controller lease resilience: reserve dynamic `/connect-websocket` fallback budgets with cached WS transport selection, distribute failover timeouts across all remaining CDP targets, extend the bridge lease TTL to 30s with live-leader guards, ref-counted controller heartbeats, early lease release on stop, within-poll concurrent window sync, and event-driven wakeups for newly registering remote endpoints.
- Optimize Remote-SSH telemetry throughput and reconnect isolation: stop blocking remote telemetry on cloud pricing catalog sync, parallelize model and session fetches when Tier-1 direct RPC is unavailable, add abortable backoff retries and endpoint-switch guards on transient 503 responses, isolate stale reconnect trajectory cache writes, in-flight dedup keys, and Tier-2 circuit-breaker state by connection generation, and keep multi-window `(baseUrl, csrfToken)` pairs atomic with case-insensitive host label checks.
- Upgrade note: when upgrading via in-app hot update from `v1.3.8` or earlier, restart Antigravity once so the resident Sidecar parent process (`main.mjs`) loads the updated cross-port origin check.

[Full Changelog](https://github.com/infinitex233/AGY-Monitor/compare/v1.3.8...v1.3.9)

## [1.3.8] - 2026-12

### 更新内容

- 优化「页内悬浮窗」默认尺寸与贴边锚点：默认尺寸调整为 `418×618` 并直接贴紧右下角 `12px` 拖动边界（空闲态完整展示 3 条调用明细，运行中任务态收紧任务卡片垂直间距以完整显示首行模型与下伸部），默认状态下无法继续向右下方向拖动。
- 改进紧凑悬浮窗明细表的跨字体列宽适配：在 `>= 5` 列的紧凑布局下自动对齐前 5 列至「缓存命中率」（右侧「费用」列横向滚动可见），并在开启子代理徽章（`has-agent-badge`）或轮次导轨（`has-turn-rail`）时自动从模型列回收宽度、少于 5 列或拉宽窗口时恢复无截断自动列宽。
- 修复悬浮窗手势持久化与缩放边界问题：贴边阻断拖动/缩放或拖离后拖回原位不再误写入存储或固化动态默认锚点，同时允许期间到达的外部状态更新正常补放；修复缩小视口下拖动边角单轴缩放覆盖未变动轴尺寸及极窄侧栏默认宽拖回跳变的问题。
- 更新中英文 README 全部 5 张预览图，并将原右侧辅助栏预览卡片替换为新的「页内悬浮窗」视图。

### What's Changed

- Refine the default in-page floating panel geometry to `418×618` anchored flush against the bottom-right `12px` drag boundary (fitting 3 detail rows cleanly when idle and tightening the single running-task card's vertical spacing so Row 1 clears descenders across 100%–200% DPI), eliminating outward down-right drift from the default position.
- Stabilize compact floating step-table column sizing across host fonts and long model names: tables with 5+ columns cleanly fit the first 5 columns through Cache while keeping Cost accessible via horizontal scroll, reclaim width when subagent badges (`has-agent-badge`) or turn rails (`has-turn-rail`) widen column 1, and preserve unconstrained auto-sizing for fewer-column layouts or widened panels.
- Fix floating gesture persistence and resize edge cases: blocked outward drags/resizes and return-to-origin gestures no longer write storage or freeze dynamic bottom-right reanchoring (and still flush deferred external state), shrunken-viewport corner resizes preserve unchanged preferred axes independently, and sub-min-width sidebar defaults no longer snap on return-to-origin drags.
- Refresh all 5 preview screenshots in the English and Chinese READMEs and update the fourth preview card to showcase the In-Page Floating Window view.

[Full Changelog](https://github.com/infinitex233/AGY-Monitor/compare/v1.3.7...v1.3.8)

## [1.3.7] - 2026-12

### 更新内容

- 新增 **Gemini Helium** 全思考档位（含 `Extra` / `xhigh` 与 `Minimal`）及 Orchestrator Worker 别名（`orchestrator-worker-helium`、`gemini-(4-)?helium-worker-agy`）定价与识别（输入 `$1.50` / 缓存 `$0.075` / 输出 `$7.50`），同步补齐 Hydrogen Worker 别名（`orchestrator-worker-hydrogen`、`gemini-(4-)?hydrogen-worker-agy`）在完整模式下的真实上游 ID 展示。
- 新增 **Gemini Nano Banana 3**（及 `nano-banana-2.1`）定价与计费支持，覆盖 8K 输出档位（`11,340` tokens / `$0.3402`）与直接超分（`task: "upscale"`，输入每图 `1,120` tokens、输出按实际解码档位且受请求档位封顶），并升级图片计费缓存版本（`imageGenTelemetry: 2`）以自动重算受影响的历史会话。
- 新增 **GPT-6.3 Astra**、**GPT-6.3 Astra Healthcare**、**GPT-6.1 Terra Healthcare** 与 **GPT-6 Luna Healthcare** 定价；核对 Anthropic Claude 官方目录确认主力模型基础费率无变动。
- 全面支持官方长上下文阶梯费率（`longContext`）：覆盖 OpenAI GPT `>272K`（含 `gpt-5.6` 促销阶段与 `gpt-5.6-cyber`）、Google Gemini 3.1 Pro `>200K` 与 Anthropic Claude Haiku 5.5 `>100K`，并确保旧版剥离过 `longContext` 的云端缓存在升级合并时不会覆盖随包长上下文费率。
- 隔离显式 Orchestrator Worker（`orchestrator-worker-*`、`*-worker-agy`）的身份、定价与上游回退映射，避免冲突占位符或动态目录借用编排器/其他模型单价或互相污染上游展示；统一后端、CLI `statusLine` 与前端的 `Extra` / `Minimal` 档位归一化。

### What's Changed

- Add pricing and model recognition for **Gemini Helium** across all thinking tiers (including `Extra` / `xhigh` and `Minimal`) and Orchestrator Worker aliases (`orchestrator-worker-helium`, `gemini-(4-)?helium-worker-agy`) at `$1.50` input / `$0.075` cache / `$7.50` output, and preserve true upstream IDs for Hydrogen Worker aliases (`orchestrator-worker-hydrogen`, `gemini-(4-)?hydrogen-worker-agy`) in full display mode.
- Add **Gemini Nano Banana 3** (and `nano-banana-2.1`) pricing and usage estimation, including the 8K output tier (`11,340` tokens / `$0.3402`), direct upsampling (`task: "upscale"` at `1,120` input tokens/image with actual-resolution output billing capped at the requested tier), and an `imageGenTelemetry: 2` cache bump to automatically recompute legacy cached sessions.
- Add **GPT-6.3 Astra**, **GPT-6.3 Astra Healthcare**, **GPT-6.1 Terra Healthcare**, and **GPT-6 Luna Healthcare** pricing, and verify no base rate changes or new flagship releases in Anthropic Claude's active catalog.
- Support official long-context tiered pricing (`longContext`) across OpenAI GPT (`>272K`, including `gpt-5.6` promotional phases and `gpt-5.6-cyber`), Google Gemini 3.1 Pro (`>200K`), and Anthropic Claude Haiku 5.5 (`>100K`), preserving bundled `longContext` rates when merging legacy cloud caches stripped by older plugin versions.
- Isolate explicit Orchestrator Worker (`orchestrator-worker-*`, `*-worker-agy`) identity, pricing, and upstream fallback mappings so workers never inherit conflicting planner/model rates or pollute subsequent non-worker steps, and unify `Extra` / `Minimal` effort normalization across backend, CLI `statusLine`, and frontend formatters.

[Full Changelog](https://github.com/infinitex233/AGY-Monitor/compare/v1.3.6...v1.3.7)

## [1.3.6] - 2026-12

### 更新内容

- 修复本地 SQLite 摘要中已处于 `CASCADE_RUN_STATUS_CANCELING` 且保留 `notFullyIdle` 的中止会话被误提升为 `RUNNING` 并长期计入实时运行会话的问题（#6，感谢 @thierrymorel266-ops），同步补充 `raw_summary` Protobuf 与 `runningConversations` 回归覆盖。
- 修复 `killed=true` 且残留 `RUNNING` 状态的本地 SQLite 摘要未归位为 `IDLE` 的问题，并在摘要索引条目中补齐 `killed` 字段。
- 修复 CLI `statusLine` 在父会话为 `IDLE`/`CANCELING`（含多层嵌套子代理及根会话缺少本地 `.db/.pb` 文件）而子代理仍在运行时漏算活跃会话数的问题，与面板会话族统计口径对齐。
- CLI `statusLine` 新增识别官方 `stdin` 审批等待字段 `tool_confirmation_pending`，并收紧 `subagents` 状态解析（支持官方 `running` / `waiting` 状态白名单并忽略异常或终态条目）。
- 修复 Linux 桌面环境下 Language Server 发现逻辑的 `/proc` 测试隔离，使进程与监听端口探测在注入虚拟 `procFs` 或 mock 命令时不再穿透宿主机 `/proc`。

### What's Changed

- Exclude SQLite session summaries explicitly marked `CASCADE_RUN_STATUS_CANCELING` with `notFullyIdle=true` from being promoted to `RUNNING` in the live running session count (#6, thanks @thierrymorel266-ops), and add isolated `raw_summary` Protobuf and `runningConversations` regression tests.
- Normalize `killed=true` SQLite summaries with stale `RUNNING` status to `CASCADE_RUN_STATUS_IDLE` and expose `killed` on local summary index entries.
- Count active session families consistently in the CLI `statusLine` when a parent session is `IDLE` or `CANCELING` while subagents are still running, including multi-level nested subagent chains and missing root `.db`/`.pb` files.
- Detect the official CLI `stdin` `tool_confirmation_pending` approval flag in `statusLine`, and tighten `stdin` `subagents` active filtering with an allowlist for official `status` values (`running` / `waiting`) while rejecting malformed or terminal entries.
- Isolate Linux `/proc` process and listening-port discovery in `ls-discovery.mjs` when tests inject `procFs` or mocked command runners so host `/proc` processes do not leak into unit tests.

[Full Changelog](https://github.com/infinitex233/AGY-Monitor/compare/v1.3.5...v1.3.6)

## [1.3.5] - 2026-12

### 更新内容

- 加快桌面胶囊挂载，收起时只传输摘要，展开时立即请求完整数据。减少重复的模型查询和后台文件检查。
- 切回窗口时，如果当前会话已变化，展开的面板会用一次请求同步新会话和用量数据。
- 修复现代界面下胶囊数字滚动时高低不齐的问题，数值或单位变化后数字保持对齐。
- 长会话的步骤列表支持增量更新，修订号不匹配时自动回退到完整数据。减少图表、隐藏视图和未变化元素的重复渲染，并缩小前端资源体积。
- 修复普通子代理或 Swarm 工蜂刚启动、尚未生成正式记录时可能导致遥测失败的问题。

### What's Changed

- Speed up desktop capsule mounting, send summaries while collapsed, and request full data immediately on expansion. Reduce repeated model lookups and background file checks.
- Refresh the new conversation and usage data in one request when returning to an open panel after a conversation change.
- Fix uneven digit alignment in the Modern UI capsule during transitions and after value or unit changes.
- Update long step lists incrementally with a full refresh on revision mismatch. Reduce redundant chart, hidden-view and DOM work and shrink bundled assets.
- Fix telemetry failures when newly spawned subagents or Swarm workers have no session record yet.

[Full Changelog](https://github.com/infinitex233/AGY-Monitor/compare/v1.3.4...v1.3.5)

## [1.3.4] - 2026-12

### 更新内容

- **Antigravity Desktop 2.40.0 HTTP 主窗口挂载修复与安全加固**（修复 #5，感谢 @icexxl 反馈）：
  - 兼容 Antigravity Desktop `2.40.0`（`Electron 44.9.1`）将主窗口目标地址由 `https://127.0.0.1:<port>` 切换为 `http://127.0.0.1:<port>` 的变化，`isAntigravityMainPageTarget()` 同时支持 HTTP/HTTPS 本地回环有效端口并排除 IDE 扩展聊天参数（`extensionView`/`extensionVariant`），同时优先保留显式挂载在 IDE `workbench.html` 祖先链下的子页面。
  - 新增第二阶段桌面与无祖先 IDE 聊天目标身份核验（`isConfirmedDesktopTarget` / `isConfirmedIdeChatTarget`），在注册端点、授予动态 Origin 权限、预取首帧遥测与注入脚本前完成同源与宿主交叉印证，防止本地开发服务（如 `localhost:3000`）或伪造页面被误注入或污染 IDE 路由。
  - 保持静态 `isAllowedBridgeOrigin()` 严格不变，按 CDP 端口归属动态管理已验证 HTTP 回环源（含单端口不可达宽限与请求期过期校验、关窗/禁用即时吊销、热重启本机 Hub 预置与单飞快速恢复）；同步加固 `stop()`、`notifySettingChanged()`、实时页面导航守卫及多隧道 SSH Tier-2 远端 RPC 按目标 Origin 校验，并按协议扩展 HTTP-only Hub 的 SSH 分类判断。
- **2.40.0 宿主界面适配与设置页轻量诊断**：
  - 顶栏宽度计算优先读取右侧容器实际 `paddingRight`（不再依赖已移除的 `div.h-screen.w-screen`），固定定位备用锚点兼容移除 `top-0` 的 `div.absolute.right-0` 祖先并校验视口交集；输入框挂载新增 `[data-testid="permissions-selector-trigger"]` Tier-1 精确匹配，与新版原生上下文指示器和谐共存。
  - 保持全局横幅静默，在「偏好设置 → 显示方式」下方新增 12 秒防抖诊断提示（区分等待可挂载窗口与检测到窗口但挂载未成功），并在跨标签页切换时持续跟踪恢复状态。

### What's Changed

- **Antigravity Desktop 2.40.0 HTTP Main-Window Mounting Fix & Security Hardening** (fixes #5, thanks @icexxl):
  - Restored overlay mounting on Antigravity Desktop `2.40.0` (`Electron 44.9.1`), where main window CDP targets moved from `https://127.0.0.1:<port>` to `http://127.0.0.1:<port>`: updated `isAntigravityMainPageTarget()` to accept validated HTTP/HTTPS loopback targets while excluding `extensionView`/`extensionVariant` query parameters, and preserved parent-linked IDE `workbench.html` child pages.
  - Added Stage-2 identity verification (`isConfirmedDesktopTarget` / `isConfirmedIdeChatTarget`) before remote endpoint registration, dynamic Origin authorization, telemetry prefetch, and script injection so unrelated local HTTP dev servers (e.g. `localhost:3000`) or spoofed unanchored pages never receive tokens, telemetry, or IDE route association.
  - Kept static `isAllowedBridgeOrigin()` strict and replaced the dynamic allowlist with per-CDP-port managed HTTP Origin entries featuring request-time grace expiry, immediate revocation on close/disable, and hot-restart recovery via live Hub seeding plus bounded single-flight discovery; hardened `stop()`, `notifySettingChanged()`, live navigation guards across all sensitive CDP operations, per-target SSH failover Origin binding, and protocol-aware HTTP-only Hub classification.
- **2.40.0 Host DOM Hardening & Settings Mount Diagnostics**:
  - Updated titlebar width measurement to prioritize computed `rightGroup` `paddingRight` (no longer relying on the removed `div.h-screen.w-screen`), extended `findNativeTopRightAnchor()` for `div.absolute.right-0` wrappers without `top-0` with viewport-intersection checks, and added an exact Tier-1 `[data-testid="permissions-selector-trigger"]` composer anchor coexisting cleanly with the new native context indicator.
  - Kept the global banner quiet for `no_targets` and added a 12-second debounced diagnostic hint under Preferences → Display Mode distinguishing waiting-for-window vs. mount-failed states, tracking bridge recovery across tab switches.

[Full Changelog](https://github.com/infinitex233/AGY-Monitor/compare/v1.3.3...v1.3.4)

## [1.3.3] - 2026-12

### 更新内容

- **运行期大库 SQLite 分级节流与本地扫描 I/O 优化**（感谢 @TurnX-alt 贡献）：
  - 依据会话 `.db` + `.db-wal` 总字节数对运行中大库的全表重扫实施分级冷却节流（1–16 MiB 未变签名 10s、16–48 MiB 8s、≥ 48 MiB 15s），大幅降低长会话持续轮询时的本地磁盘读 I/O。
  - 节流期间通过 `readLocalSqliteLiveTail` 的 `O(1)` 尾部读取保持实时活动摘要更新，并在手动强制刷新（`forceRefresh`）、`RUNNING -> IDLE` 切换或检测到 `swarm_wait` 时立即绕过冷却完成终态全量刷新。
  - 新增 `computeSqliteWalSigWithStats` 复用已获取的 `.db` / `.db-wal` 文件 `stat` 句柄，缓存未变更的注释目录列表与负向 Swarm 清单查询，并合并多遍缓存对账扫描以减少重复文件系统调用。
- **节流与实时活动边界加固**：
  - 未变签名节流期间保持独立 `transcript.jsonl` 活跃状态更新，同时按步骤序号与同一步 `CHECKPOINT` 完成态仲裁（`pickPreferredSameStepActivity`），防止旧 transcript 覆盖更新的 SQLite 活动或误停运行中会话。
  - 为运行期 SQLite 节流与负向 Swarm 清单缓存统一补齐系统时钟回拨保护，并确保嵌套 `transcript.jsonl` 轮转至 `transcript_full.jsonl` 或删除时可即时感知。
- 将 `agy-monitor.zip` 解压至 `~/.gemini/config/plugins/` 以得到 `agy-monitor/` 目录，或在应用内点击「更新」一键升级，然后重启宿主。构建、自动化测试（325 项）和发布包打包均已通过。

### What's Changed

- **Tiered Throttling for Large Running SQLite Scans & Local Scanner I/O Reduction** (thanks @TurnX-alt):
  - Added size-tiered cooldown throttling for full-table rescans of large running `.db` + `.db-wal` conversation databases (10s for unchanged 1–16 MiB DBs, 8s for 16–48 MiB, 15s for ≥ 48 MiB), cutting sustained disk read I/O during long sessions.
  - Preserved real-time activity freshness during cooldowns via `O(1)` `readLocalSqliteLiveTail` reads, while immediately bypassing throttling on `forceRefresh`, `RUNNING -> IDLE` transitions, or `swarm_wait` detection to flush final steps and parked state.
  - Introduced `computeSqliteWalSigWithStats` to reuse `.db`/`.db-wal` `stat` handles across header readiness checks, memoized unchanged annotation directory listings and negative swarm manifest probes, and merged redundant cache reconciliation passes.
- **Throttling & Live-Activity Hardening**:
  - Kept independent transcript-only live activity updates responsive while SQLite signatures remain unchanged, using step-index tracking and shared same-step `CHECKPOINT` completion precedence (`pickPreferredSameStepActivity`) so stale transcripts never override newer SQLite activity or falsely park running sessions.
  - Guarded both SQLite scan throttling and negative swarm-manifest caching against backward wall-clock adjustments, and ensured nested `transcript.jsonl` rotation (`transcript_full.jsonl`) and deletion are detected immediately.
- Extract `agy-monitor.zip` into `~/.gemini/config/plugins/` to create the `agy-monitor/` directory, or click **Update** in the app, then restart the host. The build, automated tests (325 passing), and release packaging passed.

[Full Changelog](https://github.com/infinitex233/AGY-Monitor/compare/v1.3.2...v1.3.3)

## [1.3.2] - 2026-12

### 更新内容

- **液态玻璃光学质感与悬浮窗交互升级**：
  - 升级悬浮窗与浮层的液态玻璃光学材质：浅色模式采用高通透半透明玻璃背板、斜向 Fresnel 亮边与轻柔文字对比护晕；暗色模式优化克制单层细边框、移除左侧接缝伪影，并拆分独立热力图月界线令牌（`--lg-hm-month-edge`）确保暗色浮层下月界线清晰可见。
  - 悬浮窗挂载模式默认改为右下角紧凑尺寸（`420×620`），新增 `top` / `left` / `top-left` / `bottom-left` 向内缩放手柄，支持跨重启持久化保存位置、尺寸、折叠与锁定状态至后端 `settings.json`（含离线本地兜底、恢复后空闲轮询自动补写、切模式保活队列、重置全部设置同步清理本地缓存）。
  - 悬浮窗顶栏与折叠胶囊改用清晰静态数字渲染，消除滚动数字轮在紧凑标题栏中的发虚与字距偏宽问题。
- **明细视图与偏好设置精简统一**：
  - 「按步明细」切换顺序调整为 **列表 / 曲线 / 点阵**，与默认使用习惯保持一致。
  - 「模型名称格式」收口为二选一：**简洁（如 `4-neon-high`）** 与 **完整（如 `gemini-4-neon-high`）**；完整模式自动保留思考强度后缀（`-xhigh` / `-high` / `-medium` / `-low` 等）同时在悬停提示中保留原始上游响应 ID，历史 `upstream_compact` 配置自动平滑迁移至完整模式。
  - 精炼中英文「偏好设置」文案并同步更新双语 README 术语。
- **全仓审计修复与底层稳定性加固**：
  - **后端与数据持久化**：修复延迟恢复旧版 JSON 迁移时覆盖 SQLite 新数据的风险并支持归档重命名失败后启动重试；为旧版 JSON 缓存复用校验增加 SHA-256 摘要，消除 Windows NTFS 粗粒度时间戳同 tick 覆盖误复用；加固端点切换与远程 SSH/LS 路由、原子写入与跨平台快捷方式/启动器配置。
  - **前端与桥接一致性**：修复端点切换期间排队的 CDP 动作误发往新端点、重复触发宿主重启、用量范围切换与导出/强制刷新错位、图表/热力图下钻时间边界多含下一分钟、切端点后实时总览残留旧会话读数、关闭最后一个 IDE 聊天窗后跟随当前窗口卡死等审计问题。
- 将 `agy-monitor.zip` 解压至 `~/.gemini/config/plugins/` 以得到 `agy-monitor/` 目录，或在应用内点击「更新」一键升级，然后重启宿主。构建、自动化测试（321 项）和发布包打包均已通过。

### What's Changed

- **Liquid Glass Optics & Floating Window Upgrades**:
  - Refined Liquid Glass overlay optics across light and dark polarities: crisp translucent frosted glass with diagonal Fresnel specular rims and subtle text legibility halos in light mode, restrained single-stroke borders without left-edge seams in dark mode, and a dedicated `--lg-hm-month-edge` token so Consumption heatmap month boundaries remain clearly visible in dark overlays.
  - Updated Floating mount mode to anchor compactly at the bottom-right (`420×620`), added inward `top` / `left` / `top-left` / `bottom-left` resize handles, and persisted floating geometry, collapsed, and lock state across host restarts via `settings.json` (with offline `localStorage` fallback, idle-poll retry on recovery, mode-switch write queue preservation, gesture-safe external sync, and `localStorage` cleanup on Reset All Settings).
  - Switched floating titlebar and collapsed pill summary slots to crisp static numerals, eliminating odometer reel blur and uneven spacing in compact headers.
- **Step Details Order, Model Display & Preferences Polish**:
  - Reordered the embedded Step Details view switcher to **Table / Curve / Dots**.
  - Consolidated **Model Name Format** to two clear options — **Short (e.g. `4-neon-high`)** and **Full (e.g. `gemini-4-neon-high`)** — preserving thinking-effort suffixes in Full mode while keeping raw upstream response IDs in hover tooltips and seamlessly normalizing legacy `upstream_compact` configs to `upstream`.
  - Refined bilingual Preferences copy and synced `README.md` / `README.zh-CN.md` terminology.
- **Full-Repo Audit Fixes & Storage Hardening**:
  - **Backend & Storage**: Prevented delayed legacy JSON migrations from overwriting newer SQLite rows and added retryable legacy archival (`legacy_json_archive_pending`); added SHA-256 verification to `trajectory-cache-file.mjs` to eliminate coarse-tick NTFS same-length overwrite collisions; hardened endpoint routing, atomic writes, and Windows/desktop launcher provisioning.
  - **Frontend & Bridge Consistency**: Fixed cross-endpoint CDP action bleed on endpoint switch, duplicate host relaunch fallback triggers, Consumption range/export races, exclusive-end drill-down off-by-one boundaries, stale Live Overview widgets during endpoint resets, and pinned closed-chat routes in IDE follow mode.
- Extract `agy-monitor.zip` into `~/.gemini/config/plugins/` to create the `agy-monitor/` directory, or click **Update** in the app, then restart the host. The build, automated tests (321 passing), and release packaging passed.

[Full Changelog](https://github.com/infinitex233/AGY-Monitor/compare/v1.3.1...v1.3.2)

## [1.3.1] - 2026-12

### 更新内容

- **老用户一次性升级体验优化**：
  - 引入持久化配置版本号（`settingsSchemaVersion: 2`）：`loadSettings()` 在纯只读模式下为缺失新版本戳的旧版配置一次性启用全新 **液态玻璃（`liquid_glass`）** 主题；用户后续任意保存（含切回经典主题）都会自动写入版本戳并永久继承用户本地选择，同时在统一保存路径（`saveSettingsObject`）中前向保留未来更高版本 Schema 的未知字段。
- **用量统计模型表排序与键盘无障碍**：
  - 为「用量统计」视图的模型用量明细表（`.cons-models-table`）补齐全部 8 列三态排序（降序 / 升序 / 恢复默认，支持按模型、占比、Token、费用、缓存、速度、首字、次数排序，缺失与未计价项自动沉底），表头内置原生 `<button>` 控件并同步 `aria-sort` 状态，支持 `Tab / Enter / Space` 键盘操作与多语言热切换。
- **字体缩放与文档视觉统一**：
  - 将 [overlay.css](sidecars/panel/src/styles/overlay.css) 中最后 4 处固定像素字号统一替换为 `var(--fs-md)` / `var(--fs-xs)` 字体缩放变量（顶栏/输入框宿主仍保持紧凑防溢出，浮窗缩放态同步放大）。
  - 全面刷新 README 中的 4 张界面预览截图（悬停预览、输入框实时浮窗、用量统计浮窗与右侧辅助栏视图）至新版液态玻璃与全列居中表格风格。
- 将 `agy-monitor.zip` 解压至 `~/.gemini/config/plugins/` 以得到 `agy-monitor/` 目录，或在应用内更新，然后重启宿主。构建、自动化测试（302 项）和发布包打包均已通过。

### What's Changed

- **One-Time Liquid Glass Adoption for Existing Users**:
  - Introduced a monotonic `settingsSchemaVersion: 2` schema marker: `loadSettings()` applies a strictly read-only one-time upgrade to the redesigned **Liquid Glass (`liquid_glass`)** theme for legacy configs lacking `settingsSchemaVersion >= 2`, while any subsequent save (including switching back to Classic) persists the version marker via a unified `saveSettingsObject` helper so user choices are permanently preserved alongside forward-compatible retention of unknown future-schema keys.
- **Sortable & Keyboard-Accessible Consumption Model Table**:
  - Added 3-state column sorting (`desc → asc → reset`, sinking missing/unpriced values to the bottom) across all 8 columns of the Consumption view model breakdown table (`.cons-models-table`), using native `<button>` sort triggers with `aria-sort`, `:focus-visible` outlines, and locale-safe header updates.
- **Scalable Overlay Font Tokens & Refreshed Screenshots**:
  - Replaced the remaining 4 hardcoded pixel font sizes in `overlay.css` with scalable `var(--fs-md)` / `var(--fs-xs)` tokens while preserving compact titlebar/composer chrome.
  - Refreshed the remaining 4 README preview screenshots (`capsule-hover.png`, `popover-live.png`, `popover-analytics.png`, `sidebar-live.png`) to match the Liquid Glass theme and centered table layout.
- Extract `agy-monitor.zip` into `~/.gemini/config/plugins/` to create the `agy-monitor/` directory, or update in the app, then restart the host. The build, automated tests (302 passing), and release packaging passed.

[Full Changelog](https://github.com/infinitex233/AGY-Monitor/compare/v1.3.0...v1.3.1)

## [1.3.0] - 2026-12

### 更新内容

- **默认外观与挂载体验升级**：
  - 默认界面风格切换为 **液态玻璃（`liquid_glass`）**、默认挂载方式切换为 **输入框挂载（`composer`）**，仍可在「偏好设置」中一键切换为经典主题与双栖挂载 / 悬浮窗挂载 / 仅侧边栏。
  - 优化液态玻璃在浅色/暗色宿主与浮窗场景下的背板对比度、防重影背景及随光标移动的边缘高光效；对齐 `StepsDetailView` 内联筛选菜单的同心圆角、无衬线等宽计数与表格排版，并将明细表及用量模型表的全部列标题与单元格统一居中对齐。
- **单层实时概览、精简明细诊断与死代码清理**：
  - 将实时概览与嵌入的「按步查看」整合为统一单层滚动容器（`LiveOverviewView` + `StepsDetailView`），并通过 `ResizeObserver` 同步虚拟表格视口高度。
  - 优化明细表头代理范围与模型多选内联筛选菜单的样式、滚动定位与越界自动收起；彻底移除已下线的旧版步骤搜索/异常筛选条（`showStepFilterToolbar` 与 `.steps-anomaly-filterbar`）及未使用的历史辅助组件（`ToggleSwitch`、`resolveModelAnomalySummary`、`formatAnomalyTagText`、`computeStepTimingWaterfall`）；精简自动压缩与首字/耗时拆解悬浮提示内容。
- **悬浮窗、缩放与窄屏自适应全面加固**：
  - 修复虚拟化步骤表（`> 80` 步）在自动宽度模式下因列宽锁定（`.is-cols-locked` / `th.style.width`）与测宽逻辑形成正反馈导致浮窗随轮询持续变宽的问题；补偿胶囊按钮按压回弹缩放过渡避免浮窗初开右跳，统一外层浮层、悬浮窗及拖拽/缩放手柄在 CSS `zoom` 下的局部坐标换算与视口防越界夹紧，并支持输入框挂载向上展开面板在内容高度变化时即时贴边重定位。
  - 修复受视口夹紧后拖动悬浮窗右侧/底边手柄时对侧边发生跳变的问题，并解除窄屏/宽侧栏下长宽比连带压缩另一轴可用空间的问题；放宽左侧栏避让阈值，避免窄桌面窗口下浮窗被过分挤压。
  - 修复悬浮顶栏与折叠胶囊摘要在大字号（`lg`/`xl`）下沿用固定像素宽度导致截断的问题，并为指标矩阵补全基于面板宽度的 `@container` 2 列断点（避免宽屏桌面下窄浮窗强行 4 列溢出）。
  - 统一 CSS `zoom` / `transform: scale` 局部坐标换算（`readElementAxisScale`）与 Shadow DOM 内嵌滚动/缩放重定位监听：覆盖下拉菜单、可翻折滚动的导出 `ActionMenu`、自适应窄列与保留滚动位置的日期时间选择器、自定义滚动条拖拽、趋势图及 `StepTrendChart` 的 `Ctrl +/-` DPR 重绘。
  - 修复虚拟化步骤表在字体缩放（含 `sm ↔ md`、`md ↔ xl`）、表头上方卡片高度变化以及 `Ctrl +/-` 缩放重校准时丢失当前可见步骤滚动位置的问题，并支持浅面板中长诊断悬浮窗独立滚轮滚动与 18px 对话导轨缩放命中。
- **工程化与自动化验证**：
  - 补充 GitHub CI 工作流、贡献与安全规范、版本无关的 Issue 模板及浮窗/缩放专题回归测试。
- 将 `agy-monitor.zip` 解压至 `~/.gemini/config/plugins/` 以得到 `agy-monitor/` 目录，或在应用内更新，然后重启宿主。构建、自动化测试（299 项）和发布包打包均已通过。

### What's Changed

- **Default Theme & Overlay Mount Refinement**:
  - Updated the default UI theme to **Liquid Glass (`liquid_glass`)** and default window mount mode to **Composer (`composer`)**, while preserving instant switching to Classic UI and Dual / Floating / Sidebar mount modes in Preferences.
  - Tuned Liquid Glass light/dark polarity surface contrast, anti-ghosting overlay backdrops, and cursor-tracking specular edge sheen; unified concentric radii and tabular counters in the inline steps filter dropdowns, and centered all column headers and cells across the step details and model consumption tables.
- **Unified Overview Scroll, Streamlined Step Diagnostics & Cleanup**:
  - Merged Live Overview and embedded Step Details into a single shared scroll viewport with `ResizeObserver`-synchronized virtualization.
  - Refined inline Agent Scope + Model multi-select dropdown styling, scroll positioning, and out-of-bounds auto-closing; removed dead remnants of the legacy step filter toolbar (`showStepFilterToolbar` / `.steps-anomaly-filterbar`) and unused legacy helpers (`ToggleSwitch`, `resolveModelAnomalySummary`, `formatAnomalyTagText`, `computeStepTimingWaterfall`); simplified compaction & timing hover diagnostic cards.
- **Floating Overlay, Viewport Clamping & Scaling Resilience**:
  - Fixed a feedback loop where virtualized step tables (`> 80` rows) with locked column widths (`.is-cols-locked` / inline `th.style.width`) caused auto-width popovers to steadily grow wider on every telemetry poll; compensated for capsule press-scale transitions to eliminate initial open shift, unified CSS `zoom` coordinate conversion across outer anchored overlays, floating viewport bounds, and pointer drag/resize gestures, and immediately re-anchored upward-opening Composer popovers on height changes.
  - Anchored floating panel resize gestures to the rendered opposite edge when viewport-clamped, decoupled single-axis shrinking under cramped sidebars or short windows, and relaxed the left-sidebar overlap threshold for narrow desktop windows.
  - Scaled floating bar and collapsed pill summary slots via `--ui-font-scale` and added panel-width `@container` breakpoints so KPI grids cleanly switch to 2 columns inside narrow floating panels on wide displays.
  - Unified CSS `zoom` and transform-scale coordinate mapping (`readElementAxisScale`) plus Shadow-DOM scroll and `ResizeObserver` repositioning across `CustomSelect`, flip/scroll-aware `ActionMenu`, narrow responsive `CustomDateTimePicker` (preserving `scrollTop`), `CustomScrollbar`, `TrendAreaChart` / `chartMotion`, Liquid Glass sheen, and `StepTrendChart` (`devicePixelRatio` zoom redraws).
  - Preserved the visible step scroll anchor in virtualized `StepTableWidget` across font-scale changes (including `sm ↔ md` and `md ↔ xl`), sibling card height changes above the table, and `Ctrl +/-` zoom recalibration; scaled 18 px turn-rail hover hit-testing and made constrained step diagnostic tooltips independently scrollable.
- **CI & Verification**:
  - Added GitHub CI workflow, contributor/security docs, version-agnostic issue template placeholders, and targeted scaling/overlay regression tests.
- Extract `agy-monitor.zip` into `~/.gemini/config/plugins/` to create the `agy-monitor/` directory, or update in the app, then restart the host. The build, automated tests (299 passing), and release packaging passed.

[Full Changelog](https://github.com/infinitex233/AGY-Monitor/compare/v1.2.10...v1.3.0)

## [1.2.10] - 2026-12

### 更新内容

- 同步 2026 年 12 月最新官方模型定价目录（`pricing-catalog.json`）：
  - **OpenAI / GPT**：新增 `gpt-6.2-astra`（`$8 / $0.40 / $40`）、`gpt-6.2-sol`（`$2 / $0.10 / $10`）及其 Law / Healthcare 配置，补齐 `gpt-6-cyber`、`gpt-5.6-cyber`、`gpt-5.5-cyber-preview`、Rosalind 系列以及无缓存折扣的 Pro 系列（`gpt-5.5-pro` / `gpt-5.4-pro` / `gpt-5.2-pro` / `gpt-5-pro` / `o3-pro`，`cache = input`）；将 `gpt-5.6` / `gpt-5.6-sol` 校准为现行标准价 `$5 / $0.50 / $30` 并保留 `2026-08-21` 至 `2026-11-30` 的 `$4 / $0.40 / $20` 优惠分段。
  - **Anthropic / Claude**：新增 `claude-mythos-5-2` / `5-1` / `5` 及其 effort 档位，补齐 `claude-fable-5-2`、`claude-opus-5-5`、`claude-sonnet-5-5`、`claude-haiku-5-5` 与 `5-1` 系列缺失的 `xhigh` 等 effort 档位，并为 `claude-sonnet-5-5*` 补齐 `2026-10-07` 缓存读取降价分段（`$0.20` → `$0.10`）。
  - **Google / Gemini**：为弃用自动重定向模型 `gemini-2.5-pro`（`2026-12-01` 起路由至 `gemini-3.8-flash`）与 `gemini-3.5-flash*`（`2026-10-08` 起路由至 `gemini-3.6-flash`）补齐三段式历史与未来计费边界；新增 `gemini-nano-banana-2.1` 与 `gemini-3.1-flash-lite-image`（图像输出 `$30/M`），并将所有官方不支持 Context Caching 的 Gemini 图像模型统一设为 `cache = input` 以避免虚增缓存节省额。
- 优化图像生成计费与模型家族识别：
  - `trajectory-metrics.mjs` 优先读取显式 `imageSize` 并按总像素面积归类分辨率档位，修复 Nano Banana 2.1 `1:8` 超宽全景图（如 `3072×384` `1K`）被误判为 `4K` 档的问题，同时补齐 `gemini-nano-banana-2.1`（4K = 3,780 tokens）与 `gemini-3.1-flash-lite-image`（1K = 1,120 tokens）输出估算规则。
  - `model-pricing.mjs`、`formatters.js` 与 `overlayHostAnchors.js` 补充 `gemini-nano-banana-2.1` 展示名格式化及 `mythos` / `fable` 家族识别与 Orchestrator 保护。
- 将 `agy-monitor.zip` 解压至 `~/.gemini/config/plugins/` 以得到 `agy-monitor/` 目录，或在应用内更新，然后重启宿主。构建、自动化测试（285 项）和发布包打包均已通过。

### What's Changed

- Synced `pricing-catalog.json` with December 2026 official API pricing:
  - **OpenAI / GPT**: Added `gpt-6.2-astra` (`$8 / $0.40 / $40`), `gpt-6.2-sol` (`$2 / $0.10 / $10`) and their Law/Healthcare configurations, `gpt-6-cyber`, `gpt-5.6-cyber`, `gpt-5.5-cyber-preview`, Rosalind models, and no-cache-discount Pro models (`gpt-5.5-pro`, `gpt-5.4-pro`, `gpt-5.2-pro`, `gpt-5-pro`, `o3-pro` with `cache = input`); updated `gpt-5.6` / `gpt-5.6-sol` to standard `$5 / $0.50 / $30` with phased `$4 / $0.40 / $20` promotional pricing from `2026-08-21` until `2026-11-30`.
  - **Anthropic / Claude**: Added `claude-mythos-5-2` / `5-1` / `5` and effort variants, completed missing `xhigh` and full effort variants for `claude-fable-5-2`, `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5`, and `5-1` tiers, and added the `2026-10-07` cache-read reduction (`$0.20` → `$0.10`) phase for `claude-sonnet-5-5*`.
  - **Google / Gemini**: Added three-phase redirect pricing for `gemini-2.5-pro` (auto-routed to `gemini-3.8-flash` on `2026-12-01`) and `gemini-3.5-flash*` (auto-routed to `gemini-3.6-flash` on `2026-10-08`); added `gemini-nano-banana-2.1` and `gemini-3.1-flash-lite-image` (`$30/M` image output), and set `cache = input` across Gemini image models where context caching is unsupported.
- Refined image-generation token estimation and model identity helpers:
  - Updated `trajectory-metrics.mjs` to prioritize explicit `imageSize` and classify dimension fallbacks by pixel area, fixing panoramic `1K` outputs (e.g., `3072×384`) from being misbilled as `4K`, and added output token tables for `gemini-nano-banana-2.1` (4K = 3,780) and `gemini-3.1-flash-lite-image` (1K = 1,120).
  - Updated `model-pricing.mjs`, `formatters.js`, and `overlayHostAnchors.js` to format `gemini-nano-banana-2.1` labels and recognize `mythos` / `fable` family identifiers safely.
- Extract `agy-monitor.zip` into `~/.gemini/config/plugins/` to create the `agy-monitor/` directory, or update in the app, then restart the host. The build, automated tests (285 passing), and release packaging passed.

[Full Changelog](https://github.com/infinitex233/AGY-Monitor/compare/v1.2.9...v1.2.10)

## [1.2.9] - 2026-12

### 更新内容

- 过滤下拉列表与「跟随最新会话」中无意义的 0 步空闲会话（含 T3 Code 临时探测 `t3-antigravity-setup-*`、未发起首轮调用的 `antigravity-acp` / `antigravity-cli` / 桌面端空会话及不可读空壳 `.pb`），同时保留正在运行中的 0 步会话、子代理已有步骤或运行中的会话族，以及用户显式打开的空会话。
- 为仅在摘要中存在的 `t3-antigravity-setup-*` 临时探测会话跳过无效的后台轨迹 RPC，并在离开临时打开的空会话或空旁路提问时自动刷新下拉列表与会话计数。
- 对齐 CLI 状态栏（`cli-statusline.mjs`）逻辑：自动匹配工作区与本地最新文件时跳过 0 步空闲会话，显式 stdin 会话 ID（`session_id` / `conversation_id` / `cascade_id`）保持隔离不串用其他会话，继承外部 `ANTIGRAVITY_CONVERSATION_ID` 在本地缺失时正常回退工作区；同时为已确认读空的本地 `.db` 增加带上限的签名缓存以避免重复打开 SQLite。
- 将 `agy-monitor.zip` 解压至 `~/.gemini/config/plugins/` 以得到 `agy-monitor/` 目录，或在应用内更新，然后重启宿主。构建、自动化测试（284 项）和发布包打包均已通过。

### What's Changed

- Filtered idle 0-step root conversations (including temporary `t3-antigravity-setup-*` probe sessions, unused `antigravity-acp` / `antigravity-cli` / Desktop draft sessions, and unreadable empty `.pb` shells) from the session dropdown and Follow Latest, while retaining running 0-step sessions, families with running or non-empty subagents, and explicitly requested empty sessions.
- Skipped unnecessary background trajectory RPCs for summary-only `t3-antigravity-setup-*` probes, and refreshed the dropdown automatically when switching away from an explicitly opened empty session or empty side question.
- Updated the CLI statusline (`cli-statusline.mjs`) to skip idle 0-step sessions during automatic workspace and latest-file selection, keep explicit stdin IDs (`session_id` / `conversation_id` / `cascade_id`) scoped without leaking another session, fall back cleanly when an inherited `ANTIGRAVITY_CONVERSATION_ID` is absent locally, and cache confirmed-empty SQLite signatures to avoid repeated DB opens.
- Extract `agy-monitor.zip` into `~/.gemini/config/plugins/` to create the `agy-monitor/` directory, or update in the app, then restart the host. The build, automated tests (284 passing), and release packaging passed.

[Full Changelog](https://github.com/infinitex233/AGY-Monitor/compare/v1.2.8...v1.2.9)

## [1.2.8] - 2026-12

### 更新内容

- 为默认 Modern UI 的顶层卡片、实时概览任务卡和浮窗外壳添加细边框，并将会话标题的字重和字距与液态玻璃对齐。嵌套面板和多会话浮窗内的任务卡保持无边框。
- 为明细表添加行分隔线和不占高度的粘性表头底线，并为三态视图切换器添加细边框。在默认 620px 高的浮窗中使用默认字号（`md`）时，两种主题均可完整显示约 6 条明细。
- 对齐用量页日期徽标、四项关键指标、趋势峰值标签和模型名称的字重，收紧关键指标的字距，并统一模型表的分隔线。
- 为用量和设置等页面的次级按钮、圆形图标按钮、菜单、通知、日期选择浮层及悬浮提示添加细边框。默认主题的日历月份切换箭头保持无边框。
- 将 `agy-monitor.zip` 解压至 `~/.gemini/config/plugins/` 以得到 `agy-monitor/` 目录，或在应用内更新，然后重启宿主。构建、自动化测试和发布包打包均已通过。

### What's Changed

- Added hairline borders to Default Modern UI top-level cards, Live Overview task cards, and popover shells. Matched the session title's weight and letter spacing to Liquid Glass. Nested panels and task cards inside the multi-session popover remain borderless.
- Added Steps Detail row dividers, an inset sticky-header divider, and a thin outline for the three-mode view switch. Both themes fit about six complete detail rows at the default 620px popover height and default font scale (`md`).
- Matched the font weights of the Consumption date badge, four KPI values, trend peak pill, and model names. Tightened KPI letter spacing and aligned the model-table dividers.
- Added hairline borders to secondary buttons, circular icon buttons, menus, toasts, date picker popovers, and floating tooltips across Consumption, Settings, and other views. Calendar month arrows remain borderless in Default Modern UI.
- Extract `agy-monitor.zip` into `~/.gemini/config/plugins/` to create the `agy-monitor/` directory, or update in the app, then restart the host. The build, automated tests, and release packaging passed.

[Full Changelog](https://github.com/infinitex233/AGY-Monitor/compare/v1.2.7...v1.2.8)

## [1.2.7] - 2026-12

### 更新内容
- **安全边界、桥接传输与更新可靠性加固**：
  - 桥接令牌校验（`window-bridge.mjs`）改为先比对 UTF-8 字节长度再调用 `timingSafeEqual`，并为 HTTP 请求入口增加异常兜底（返回 HTTP 500），避免畸形输入触发未捕获崩溃。
  - 收紧非幂等写接口（导出、定位文件、重启宿主、插件更新）在网络层歧义失败时的 HTTP ↔ CDP 跨通道重放，导出/定位仅在 `404`/`405` 时回退；同时保留普通设置保存/重置、价格同步与缓存重建的无缝跨通道降级。
  - Git 更新流程（`plugin-updater.mjs`）固定已校验的 `fetchedSha` 执行 `merge --ff-only`，语法检查失败时改用 `git reset --merge` 安全回滚，更新期间暂停漂移重启；直接启动 `standalone.mjs` 时改为提示手动重启，Worker 与守护进程继续走受监督热重载。
  - 独立 Web 模式（`standalone-server.mjs` / `http-helpers.mjs`）仅在登录页接受查询参数令牌并立即重定向剥离，为 HTTPS / 反代场景设置 `Secure` Cookie（兼容多跳 `X-Forwarded-Proto`），统一回环地址校验并拒绝缺值的 `--port` 参数。
- **数据一致性、CLI 状态栏与运行时健壮性**：
  - SQLite 多进程账本（`trajectory-sqlite-ledger.mjs` / `trajectory-cache-store.mjs`）在本地写入时保留未读同行更新与已追加步骤，事务提交后再更新内存摘要，并在进程退出/端点清理判断待写状态时避免触发未加载库的冷启动全量读取。
  - 用量聚合（`usage-aggregator.mjs`）优先采信已拉取的权威实时轨迹，避免 Undo 截断的步骤被旧缓存复活，同时保持不完整离线转录对更完整快照的兼容及外部独立会话统计。
  - CLI 状态栏（`cli-statusline.mjs`）复用同会话匹配结果回退上下文占比，修复多会话并行时串用其他会话占比的问题。
  - Sidecar Worker 监督器（`main.mjs`）为连续快速崩溃引入上限 10 秒的共用指数退避（冷却期返回可重试 `503`），正常响应/稳定运行自动重置，主动热更新保持即时切换；云端价格表同步在本地写盘失败时正确上报错误而非误报成功。
- **价格表与代码库精简**：
  - 同步 Carbon / Argon 12 月 1 日后默认计费标准（`pricing-catalog.json`）。
  - 清理已移除历史功能（跨端迁移、订阅配额倒计时/胶囊、旧版选项选择器）残留的死代码、未用导出/翻译键/图标与废弃 CSS，合并设置保存与重置的重复副作用分发。

### What's Changed
- **Security Boundaries, Bridge Transport & Updater Reliability**:
  - Updated bridge token verification (`window-bridge.mjs`) to compare UTF-8 byte lengths before `timingSafeEqual` and wrapped the bridge HTTP request handler in an exception boundary returning HTTP 500.
  - Prevented ambiguous HTTP ↔ CDP replay on non-idempotent write endpoints (file export, file reveal, host relaunch, plugin update) and narrowed export/reveal fallback to `404`/`405`, while preserving seamless fallback for idempotent settings, cloud-sync, and cache-rebuild calls.
  - Hardened Git updates (`plugin-updater.mjs`) to fast-forward the verified `fetchedSha`, roll back via `git reset --merge` if syntax verification fails, and pause drift restarts while updating; direct `standalone.mjs` launches now instruct manual restart while supervised workers and daemons continue hot-reloading.
  - Scoped standalone query-token login (`standalone-server.mjs`) strictly to login pages with immediate redirect stripping, added `Secure` cookies for HTTPS / reverse-proxy requests (including multi-hop `X-Forwarded-Proto`), unified loopback checks (`http-helpers.mjs`), and rejected empty `--port` flags.
- **Data Consistency, CLI Statusline & Runtime Robustness**:
  - Updated the SQLite ledger (`trajectory-sqlite-ledger.mjs` / `trajectory-cache-store.mjs`) to preserve unread peer step edits and appended steps across local flushes, commit memory digests only after `COMMIT`, and avoid cold-loading SQLite during exit/cleanup pending-save checks.
  - Updated usage aggregation (`usage-aggregator.mjs`) to treat fetched live trajectories as authoritative after Undo while still allowing partial offline transcript fallbacks to defer to fuller deep-stats snapshots and keeping external-only sessions counted.
  - Fixed CLI statusline context percentage fallback (`cli-statusline.mjs`) to match the active target session before reading desktop snapshot percentages.
  - Added shared exponential crash-loop backoff (120 ms up to 10 s, returning retryable `503` during cooldown) to `main.mjs` while keeping intentional hot-reloads immediate, and made cloud pricing sync surface local cache write failures instead of reporting false success.
- **Pricing & Codebase Cleanup**:
  - Updated default Carbon/Argon rates in `pricing-catalog.json` to post-December-1 pricing.
  - Removed dead code, unused exports/i18n keys/icons, and obsolete CSS left over from removed legacy features, and deduplicated post-save/reset settings side effects.

## [1.2.6] - 2026-11

### 更新内容
- **移除「明细」图表标题栏悬停小条（消除窄栏换行抖动）**：
  - 删除 `StepsDetailView` 与 `StepTrendChart` 标题右侧动态显隐的 `.steps-header-scrub-pill`（时间 · 模型 · 输出 Token 小条）及 `onHoverChange` 回调、关联样式与未用导入，避免窄侧栏悬浮点阵/曲线图时顶部控件在 1/2 行之间来回跳动。
  - 完整保留四宫格图内实时数值读数、活动圆点、虚线十字标线及点阵列高亮交互。
- **非独立 Webview / Shadow DOM 深色模式回退与宿主主题检测修复**：
  - 为 `tokens.css` 与 `overlay.css` 补充亮/暗 `--fallback-*` 回退变量并扩展 `@media (prefers-color-scheme: dark)` 至 `:root:not([data-color-scheme="light"])` / `:host(:not([data-color-scheme="light"]))`，同时保持宿主 CSS 变量最高优先级。
  - 收敛 `base.css` 回退背景仅作用在 `html`（`body` 保持透明），并在 `appearance.js` 的 `detectHostColorScheme` 中支持解析 `var(...)` 内联背景计算色值、精确通道比对 `--fallback-fg` / `--lg-ink-1` 与识别样式表浅色前景色，防止插件自身回退色、暗色系统下的固定亮色宿主 `body` 或透明宿主浅色文字引发误判与主题振荡。
  - 为主面板与 `WindowOverlayShell` 补全 `data-color-mode` 属性监听及 `prefers-color-scheme` 变更事件监听并在卸载时规范清理。
- **用量趋势 / 热力图 Tooltip 可视边界裁剪与动态尺寸失效**：
  - 在 `domPatch.js` 导出 `resolvePopupBoundaryRect` 与 `collectPopupClipAncestors`，由 `chartMotion.js` 按滚动容器（`.custom-scroll-content` 等）、浮层面板（`.wm-popover-panel` / `.app-shell` / `.view-pane`）与视口的可视交集裁剪位置；交集为空或可用宽高不足时自动隐藏浮层，滚动时即刻清理悬停。
  - 在 `TrendAreaChart.js` 中为可见 `chartWrap` 及其裁剪祖先节点注册 `ResizeObserver` 监听，并无条件挂载 `window` `resize` 监听，同时将当前语言环境、本地化调用数、格式化 Token/费用与模型分项纳入 `sizeKey` 签名，确保视口/浮窗缩放或同槽指标与语言变化后即时重算坐标并重新测量尺寸。

### What's Changed
- **Removed Steps Header Scrub Pill (Eliminates Narrow-Sidebar Wrapping Flicker)**:
  - Removed the dynamic `.steps-header-scrub-pill` (timestamp, model, output tokens) next to the Steps header, `onHoverChange` callback, unused imports, and associated styles in `StepsDetailView` and `StepTrendChart`, preventing header controls from wrapping/flickering between 1 and 2 lines when hovering dots/curve charts in narrow sidebars.
  - Preserved all in-chart 2×2 quad readouts, active point markers, dashed crosshairs, and dot-column highlights.
- **Non-Standalone Dark Mode Fallback & Host Theme Detection Fixes**:
  - Added light/dark `--fallback-*` tokens in `tokens.css` and `overlay.css` and extended `@media (prefers-color-scheme: dark)` to `:root:not([data-color-scheme="light"])` and `:host(:not([data-color-scheme="light"]))`, keeping host CSS variables authoritative.
  - Scoped `base.css` `--surface-bg` paint to `html` only (leaving unstyled `body` transparent), updated `detectHostColorScheme` in `appearance.js` to resolve CSS-variable inline backgrounds via computed style, ignore browser-default black while recognizing stylesheet-defined light foregrounds, and compare plugin dark inks by per-channel RGBA proximity so fixed host surfaces do not oscillate with plugin fallbacks.
  - Added `data-color-mode` attribute observation and `prefers-color-scheme` media-query listeners (with cleanup on `dispose()`) to both the panel entry and `WindowOverlayShell`.
- **Usage Trend & Heatmap Tooltip Boundary Clipping & Resize/Size Invalidation**:
  - Exported `resolvePopupBoundaryRect` and `collectPopupClipAncestors` in `domPatch.js` so `chartMotion.js` clamps floating tooltips strictly inside the intersecting scroll/panel/viewport bounds and hides automatically when empty or smaller than tooltip dimensions, clearing hover cleanly on container scroll.
  - Updated `TrendAreaChart.js` to observe the visible `chartWrap` and clipping ancestors via `ResizeObserver` alongside an unconditional `window` `resize` listener for immediate tooltip repositioning without waiting for mouse movement, and expanded `sizeKey` to cover active locale, localized call count, formatted tokens/cost, and model breakdown changes.

## [1.2.5] - 2026-11

### 更新内容
- **彻底清除宿主反代与请求拦截残留**：
  - 删除无 UI 入口的 `cloudcode-proxy.mjs`（本地 `SetCloudCodeURL` 透明反代）与 `context-windows.mjs`（通过 CDP 劫持宿主 `window.fetch` / `WebSocket.prototype.send` 改写对话请求参数），移除 `/api/context-window` 路由、废弃上下文覆写设置项（旧 `settings.json` 自动忽略兼容）及未用 `GetAvailableModels` RPC 与缓存。
  - 将本地与 SSH 远端 Language Server RPC 统一锁定至 3 个只读方法白名单（`GetUserStatus`、`GetAllCascadeTrajectories`、`GetCascadeTrajectory`），并在 Node 与窗口 `fetch` 传输层禁用 HTTP 重定向（`redirect: 'error'`），防止 307/308 重定向逃逸。
  - 移除废弃的 `/api/accounts` 路由处理、扫描器遗留的 `accountName` 归属追踪与残留配额样式，并在遥测步骤序列化中显式剥离旧版 SQLite/缓存可能携带的 `accountName` 字段（同时保留 SQLite v1 元组槽位兼容）。
- **移除后台静默自更新路径**：
  - 删除 `syncCloudCatalog` 自动触发后台下载更新的 `auto` 静默路径（历史 `auto` 配置统一收敛为 `manual`），确保插件仅在用户主动点击升级按钮时拉包覆盖，现有手动 Git / Release ZIP 一键热重载体验保持不变。
- **防回流静态审计与打包守卫**：
  - 扩展运行时与发布包测试，覆盖全部打包产物与 `src/` JS/CSS，禁止反代、请求劫持、账号与配额残留重新进入代码或 `agy-monitor.zip`。

### English
- **Removed Residual Host Proxy & Request Interception Code**:
  - Deleted the UI-less `cloudcode-proxy.mjs` (local `SetCloudCodeURL` MITM proxy) and `context-windows.mjs` (CDP `window.fetch` / `WebSocket.prototype.send` monkey-patching), along with `/api/context-window`, obsolete context-window override settings (legacy keys in existing `settings.json` are ignored cleanly), and the unused `GetAvailableModels` RPC & cache.
  - Enforced a shared 3-method read-only Language Server RPC allowlist (`GetUserStatus`, `GetAllCascadeTrajectories`, `GetCascadeTrajectory`) across both local and SSH remote transports, and disabled HTTP redirects (`redirect: 'error'`) on Node and window `fetch` paths to block 307/308 allowlist escapes.
  - Cleaned up obsolete `/api/accounts` handlers, scanner `accountName` attribution, and legacy quota CSS/slot classes, and explicitly stripped legacy `accountName` fields during step serialization while preserving SQLite v1 tuple compatibility.
- **Removed Background Auto-Update Path**:
  - Removed the dead `auto` silent self-update trigger from `syncCloudCatalog` (normalizing legacy `auto` / `autoUpdatePlugin` settings to `manual`), ensuring updates only download and apply when explicitly clicked by the user while preserving the existing one-click Git / Release ZIP hot-reload flow.
- **Static Audit & Release Packager Guards**:
  - Expanded runtime, CSS, and release-ZIP regression tests and packager blocklists so proxy, request-interception, quota, and account remnants cannot re-enter the repository or `agy-monitor.zip`.

## [1.2.4] - 2026-11

### 更新内容
- **液态玻璃主题表头与全界面表面穿透修复**：
  - 修复深色与浅色液态玻璃（Liquid Glass）下「明细」表格粘性表头（`时间 / 模型 / 速度 / 首字 / 缓存命中率 / 费用`）因高不透明度 `--lg-sticky-th-bg` 产生尖角硬色块的问题：静止态完全透明融入玻璃卡片并保留底部分割线，垂直滚动时切换为圆角半透底色，并通过 `tbody` 的 `clip-path: inset(var(--step-scroll-top, 0px) 0 0)` 防止滚动行文字透底；同时在滚动、视口刷新、行高重校准及数据重渲染后实时同步裁剪状态，避免缩表或切换会话后残留误裁剪。
  - 修复液态玻璃下展开态下拉框、搜索框、日期时间控件与表格预览混入不透明现代主题色值的问题；补齐根/Shadow Host 主题选择器与文字墨色变量，并为填充型芯片/幽灵按钮/主题色卡提供更清晰的悬停提亮（`--lg-control-hover`），统一调用明细与模型用量双表头字色（`--lg-ink-2`）。
  - 修复对话轮次导轨空心起点圆点遮盖底色（改为 `mask-image` 透出玻璃卡片）、异常筛选条与桥接提示条背景、用量热力图色阶/月界线及「其他」分段（`--cons-other-seg`）混入不透明 `--surface-panel` 的问题。
  - 优化多会话实时看板浮层（`.wm-multi-panel`）：移除内部任务行双层模糊与 hover 矩形高光残留，强化磨砂底色与次级文字对比度。
- **文档与预览图**：精简中英 README 预览图说明并修正实时预览截图中异常 TPS 示例值。

### English
- **Liquid Glass Table Header & Surface Bleed Fixes**:
  - Fixed the dark/light Liquid Glass Steps Detail sticky header (`Time / Model / Speed / TTFT / Cache Hit / Cost`) rendering as a stark opaque rectangle (`--lg-sticky-th-bg`): removed the opaque header fill token so the header blends seamlessly into glass cards at rest with a hairline divider, switches to a clean rounded frosted bar on vertical scroll, and clips `tbody` via `clip-path: inset(var(--step-scroll-top, 0px) 0 0)` to prevent scrolled rows from showing through; synchronized scroll/clip state across scroll events, viewport refresh, height calibration, and row re-renders.
  - Fixed opaque Modern UI fills leaking into open Liquid Glass dropdowns, search inputs, date/time controls, and table previews; expanded root/Shadow Host token selectors, added stronger hover elevation (`--lg-control-hover`) for filled chips and ghost buttons while preserving subtle row hover, and unified table header ink (`--lg-ink-2`) with accent ink on sorted columns.
  - Fixed remaining `--surface-panel` leaks in the hollow turn-rail origin dot (now masked so the card shows through), anomaly filter bar, bridge notices, usage heatmap levels/month edges, and the `"Other"` consumption breakdown segment (`--cons-other-seg`).
  - Refined the multi-session overlay (`.wm-multi-panel`) to eliminate nested blur and stray hover sheen on flat task rows while improving frosted contrast for muted text.
- **Documentation**: Simplified bilingual README preview captions and corrected outlier TPS values in preview screenshots.

## [1.2.3] - 2026-11

### 更新内容
- **实时 TPS 120s 同模型短期沿用（`lastKnownTokPerSec`）**：
  - 新增 `findRecentStepTokPerSec`，当最新一步因缓冲突发或解码窗口过短（`held_burst` / `short_decode`）无法测出纯解码速度时，仅在 **同会话、同代理、同模型（同时校验 `responseModel` 与 `modelKey`）且时间间隔 ≤ 120s** 内沿用最近一次有效纯解码速率；切模型、缺时间戳或超时即清零。
  - `latestTokPerSec` 语义保持严格绑定最新一步，独立透出 `lastKnownTokPerSec` 供顶栏胶囊（悬浮标注「沿用最近有效」）、实时概览卡片、运行中任务列表与 CLI 状态栏使用，解决短工具调用后实时速度频繁闪成 `--` 的问题；明细表继续忠实显示 `—` 与排除原因，v7 纯解码中位数聚合口径不变。
  - 修正 CLI 状态栏在本地未解析到 `cascadeId` 时未校验 stdin 会话 ID 导致可能串读其他会话快照 TPS 的问题。
- **文档同步**：更新双语 README 副标题与 v1.2.2 特性说明，并在 `AGENTS.md` 中规范发行标题（严格使用 `vX.Y.Z`）与双语更新说明格式。

### English
- **120s Same-Model Live TPS Carry-Over (`lastKnownTokPerSec`)**:
  - Added `findRecentStepTokPerSec` to hold the most recent valid pure-decode rate when the newest step is unmeasurable (`held_burst` / `short_decode`), strictly scoped to the same conversation, agent, and model (checking both `responseModel` and `modelKey`) within a 120-second timestamp window; clears immediately on model change, missing timestamps, or timeout.
  - Kept `latestTokPerSec` strictly tied to the newest step and exposed `lastKnownTokPerSec` separately for the topbar capsule (with a `"Recent"` hover tooltip), Live Overview speed tile, running-sessions list, and CLI statusline — eliminating `--` flicker after short tool calls while leaving step-table `—` rows and v7 median aggregation untouched.
  - Fixed CLI statusline snapshot matching to validate stdin session IDs when local lookup has no `cascadeId`, preventing cross-session TPS bleed.
- **Documentation**: Synced bilingual README tagline & v1.2.2 features and documented release title (`vX.Y.Z`) and bilingual release-note conventions in `AGENTS.md`.

## [1.2.2] - 2026-11

### 更新内容
- **自适应相对缓冲突发过滤（Measurement v7）**：
  - 将 `MEASUREMENT_VERSION` 升至 `7` 并新增 `filterRelativeHeldBursts`，补筛解码窗口 `>= 1.0s` 但等待远大于解码（`ttft > 4 * decode`）且速率超过同会话同模型中位数 `3×`（至少 3 个基线样本）的漏网缓冲突发（如长等待纯工具调用），统一标记为 `held_burst` 排除，避免 1000+ `tok/s` 假高值污染均速。
- **用量趋势与首字耗时悬浮提示精简**：
  - 精简「用量趋势」（折线面积图与 >90 天热力图）悬浮卡片：移除冗余的每模型 4 段进度条与底部 4 通道网格，仅保留「时间区间 + 调用次数」「总 Token + 预估费用」及轻量单行「前 3 模型名 + 占比」明细；修复热力图 `周 / 月 / 全部` 聚合模式签名遗漏长尾模型变化的问题。
  - 移除明细表首字耗时拆解浮层中冗余的 `原生思考计时可能重叠首字或流式阶段，不可直接相加` 提示文案。
- **遗留冗余代码清理与轮询性能优化**：
  - 清理上游残留的 320 个死 CSS 类、321 对孤儿 i18n 词条（中英保持 514/514 对齐）、废弃的 30s 配额倒计时与 `minuteTick` 轮询重绘、旧版图表动画控制器、胶囊预览组件及未用 SVG 图标；修正偏好设置中残留的 `v1.4.4` 硬编码占位版本。编译产物 `styles.css` 缩小 27%（`282 KB → 206 KB`），`app.js` 缩小约 `60 KB`。
  - 移除后端年度 12 月桶聚合（`monthlySeries` / `monthlyYear`）、裁剪 `sourcesBreakdown` / `topConversations` / `topWorkspaces` 的未用嵌套 `models` 子数组（保留行级汇总供 XLSX / Markdown 导出）、停止预计算多余的 `5h` / `week` 预设并移除无效 `pool` 去重与空 `accountName` memo 传递。
  - 为常规轮询中的 CLI 状态探测与模型目录刷新增加缓存复用（含瞬时失败保留上一份有效模型目录、2s 短重试冷却、时钟回拨保护），并补齐 `consumption.revision` 比对以防历史回填后预取缓存陈旧。

### English
- **Adaptive Relative Held-Burst Filtering (Measurement v7)**:
  - Upgraded `MEASUREMENT_VERSION` to `7` with `filterRelativeHeldBursts` to catch long-wait buffered bursts whose decode window exceeds `1.0s` when `ttft > 4 * decode` and step TPS exceeds `3×` the same-model session median (with `>= 3` baseline samples), classifying them as `held_burst` so 1000+ `tok/s` tool-call spikes do not skew session speeds.
- **Streamlined Usage Trend & TTFT Tooltips**:
  - Simplified the Usage Trend hover tooltip (shared by curve and >90d heatmap views) by removing per-model 4-segment bars and the 4-channel micro-grid while retaining time + calls, hero tokens + cost, and concise single-line top-3 model share rows; fixed aggregate heatmap (`week`/`month`/`all`) render signatures to track full tail-model changes.
  - Removed the redundant `timingOverlapHint` disclaimer from the step TTFT timing breakdown popover.
- **Legacy Cleanup & Polling Hot-Path Optimization**:
  - Removed 320 obsolete CSS classes, 321 orphan i18n keys per locale (514/514 parity), the unused 30s quota countdown timer & `minuteTick` plumbing, dead chart controllers, capsule preview, 7 unused SVG icons, and hardcoded upstream `v1.4.4` version fallbacks in Preferences — shrinking `styles.css` by 27% (`282 KB → 206 KB`) and `app.js` by ~`60 KB`.
  - Removed the unused annual `monthlySeries` / `monthlyYear` accumulator, trimmed unused nested `models` arrays from `sourcesBreakdown` / `topConversations` / `topWorkspaces` (preserving row totals for XLSX / Markdown exports), stopped eagerly computing extra `5h` / `week` presets, and removed dead `pool` dedupe and empty `accountName` memo inputs.
  - Added 30s cached CLI status probing (with backward-clock expiration) and stale-while-revalidate model catalog caching (preserving the last good catalog across transient RPC failures with a 2s strict-caller retry cooldown), plus `consumption.revision` comparison in `isEquivalentTelemetry` so historical backfills invalidate prefetched ranges cleanly.

## [1.2.1] - 2026-11

### 更新内容
- **Magpie 口径实时 TPS 算法与中位数聚合（Measurement v6）**：
  - 参照 `yetone/magpie` 的解码测速规则将 `MEASUREMENT_VERSION` 升至 `6`：移除旧版 `50ms` 下限强行 clamp 及缺失 TTFT 时的总耗时回退，改为原生 TTFT 必需、最小解码窗口 `0.1s`、缓冲突发过滤（`decode < 1.0s && ttft > 4 * decode`）与 `10,000 tok/s` 物理上限过滤，消除服务端思考/工具调用攒包突发带来的数千 `tok/s` 假高值；采用整数纳秒比较消除浮点边界误判。
  - 会话均速、模型排行均速及导出报告由加权算术平均改为有效单步速度的**中位数**，并附带 2% 对数分桶 `rateBins` 支持前端多模型/多代理合并精确求中位数；补齐 `missing_ttft` / `short_decode` / `held_burst` / `speed_outlier` 双语排除标签。
  - 升级后选中会话家族立即按 v6 重算，非选中历史会话按批限流刷新，避免首屏卡顿。
- **Antigravity CLI / ACP（含 T3 Code）调用数据自动发现**：
  - 自动发现 `~/.gemini/antigravity-acp` 与 `~/.t3/userdata/providers/antigravity/*/{antigravity-acp,antigravity-cli}`（支持 `T3_USERDATA_DIR` 环境变量），动态刷新会话 SQLite、脑图日志、注释标题与 `daemon/` 端点目录。
  - 按会话 ID 合并多端 `conversation_summaries.db`（优先保留原生记录），将 ACP 路径正确归类为 CLI 来源，并修复部分库未就绪时的不完整快照误缓存问题。

### English
- **Magpie-Aligned Decode TPS & Median Aggregation (Measurement v6)**:
  - Upgraded `MEASUREMENT_VERSION` to `6` following `yetone/magpie`'s `DecodeWindow` / `DecodeOf` rules: removed the `50ms` floor clamp and missing-TTFT total-duration fallback, enforcing native TTFT presence, `>= 0.1s` decode window, held-burst rejection (`decode < 1.0s && ttft > 4 * decode`), and a `10,000 tok/s` cap using exact nanosecond integer comparisons to eliminate buffered-burst TPS spikes.
  - Switched session, model, and exported average speeds from weighted mean to **median** with compact 2% logarithmic histograms (`rateBins`) for accurate frontend multi-model/multi-agent merging, and added bilingual exclusion labels (`missing_ttft`, `short_decode`, `held_burst`, `speed_outlier`).
  - Refreshes the selected conversation family to v6 immediately on upgrade while throttling non-selected historical refreshes across polls.
- **Antigravity CLI / ACP (including T3 Code) Telemetry Discovery**:
  - Dynamically discovers `~/.gemini/antigravity-acp` and `~/.t3/userdata/providers/antigravity/*/{antigravity-acp,antigravity-cli}` (with `T3_USERDATA_DIR` override) for conversations, brain transcripts, annotations, and `daemon/` endpoints with a 5s TTL refresh.
  - Merges multi-root `conversation_summaries.db` snapshots by conversation ID (preferring native rows), classifies ACP sessions under CLI, and avoids memoizing partial summary snapshots when a database is temporarily unavailable.

## [1.2.0] - 2026-11

### English
- **Floating Window Mount Mode (`floating`: In-Page Floating Window + Sidebar)**:
  - Added a 4th panel mount mode (**Floating Window**) in Preferences alongside Dual, Composer, and Sidebar Only, allowing the full 3-tab monitor panel (including live recent-step cache & speed diagnostics) to stay pinned inside the page without repeated manual toggling.
  - Built an interactive floating window controller (`floatingPanelController.js`) with smooth titlebar dragging, zero-layout-shift edge/corner resizing (right, bottom, bottom-right), position & size lock/unlock, one-click reset to default geometry, and viewport-aware clamping with automatic sidebar clearance.
  - Added a collapsible **Floating Badge** mode (`.wm-floating-pill`): minimize the window into a compact draggable in-page pill showing live status dot, generation speed (`tok/s`), and context percentage, and click to expand back in place.
  - Persists floating window bounds, lock state, and minimized state across reloads (`agy-monitor.floating-panel.v1`), supports hot-switching between all 4 mount modes without restart, and adapts cleanly to both **Default** and **Liquid Glass** themes.
- **Vector Brand Logo & 5-Surface Identity Integration**:
  - Created a transparent-background vector brand logo ([`assets/logo.svg`](assets/logo.svg)) faithfully matching the original AGY Monitor icon geometry and gradient spectrum, sharp in both light and dark modes with zero PNG bloat in the runtime archive.
  - Registered `"logo": "assets/logo.svg"` in `plugin.json` and the release whitelist (`pack-release-zip.mjs`) so Antigravity's Plugins sidebar and manager display the custom icon automatically.
  - Integrated the vector logo (`createBrandIcon` with per-instance unique SVG gradient/mask IDs) across the floating window header bar, minimized floating badge, Standalone Web browser tab favicon (`index.html`), and Preferences version badge.

### 简体中文
- **新增「悬浮窗挂载」模式（`floating`：页内悬浮 + 侧边栏）**：
  - 在偏好设置挂载方式中新增第 4 项 **悬浮窗挂载 (页内悬浮 + 侧边栏)**，可将完整监控面板（含近期请求实时缓存、速度与调用明细）常驻钉在页面内，运行中无需反复手动点开查看。
  - 新增悬浮窗交互控制器（`floatingPanelController.js`）：支持顶栏拖拽移动、右侧/底部/右下角无占位缩放热区（切换锁定/解锁时内容零位移、左右留白对称）、一键锁定/解锁位置与尺寸、一键还原初始位置与尺寸，以及视口边界防溢出与侧边栏自动避让。
  - 支持 **一键收起为浮标**（`.wm-floating-pill`）：收起后化为可拖拽的页内迷你浮标，持续显示运行状态点、实时速度（`tok/s`）与上下文占比，点击即可原位展开；支持位置、尺寸、锁定与收起状态持久化，以及 4 种挂载模式热切换，完美适配 **默认** 与 **液态玻璃** 双主题。
- **透明矢量品牌图标（`assets/logo.svg`）与 5 处全界面接入**：
  - 按原版图标几何比例与色阶 1:1 矢量化制作透明背景 [`assets/logo.svg`](assets/logo.svg)，浅/深色主题下边缘锐利无白底，同时遵守运行时零 PNG 打包规范。
  - 在 `plugin.json` 注册 `"logo": "assets/logo.svg"` 并加入发布白名单，自动替换 Antigravity 侧边栏插件菜单与插件管理页的默认拼图图标。
  - 封装支持独立渐变/遮罩 ID 的 `createBrandIcon()`，同步接入悬浮窗顶栏标题前、最小化悬浮浮标、独立 Web 面板浏览器标签页 Favicon（`index.html`）以及偏好设置版本号前。

## [1.1.1] - 2026-11

### English
- **Theme Unification & Defaults**:
  - Set `default` (Modern UI) as the default UI style and `table` (`List`) as the default step-details view (`List / Dots / Curve`), with Preferences ordered `Default` then `Liquid Glass`.
  - Unified structural geometry across **Default** and **Liquid Glass** (card/header spacing, border radii, scrollbar gutter, Settings dividers & top padding, capsule segmented controls & secondary buttons, and context bar styling).
  - Synced **Live Session Summary** across both themes: restored the outer `Session Summary` card and header in Liquid Glass with 4 nested glass tiles (no double `backdrop-filter`), and aligned Default Modern UI to the same 4-tile layout with centered labels, hidden per-cell icons, centered values, subtle low-contrast tile fill, and `<= 420px` 2×2 folding.
  - Unified all 4 **Usage Analytics** hero KPIs (`Total Tokens`, `Est. Cost`, `Cache Hit Rate`, `Output Speed`) to primary monochrome ink and removed the dot swatch next to the `Cache Hit Rate` header (keeping the 3 legend dots below the bar).
  - Strengthened Liquid Glass secondary/tertiary ink tokens (`--lg-ink-2` & `--lg-ink-3`) across light and dark modes for clearer contrast on the left time column and table headers.
- **Step Clock Time & Trend Chart Fixes**:
  - Replaced default `#step` first column (`step`) with wall-clock `time` (`HH:MM:SS`, full timestamp/UTC offset/`#step` in tooltip, turn-rail anchoring, legacy default column migration, and out-of-range timestamp fallback).
  - Updated the Dot-Matrix / Curve scrub pill in `StepsDetailView` to display `HH:MM:SS` clock time and aligned pointer hit-testing with chart horizontal padding (`1px` dots / `4px` curve).
  - Extended `StepTrendChart` color parsing (`parseColorWithAlpha` / `resolveCanvasColor`) to handle `hsl()`/`hsla()` (`grad`/`rad`/`turn`), CSS4 `rgb()`/`color(srgb ...)`, Canvas `fillStyle` probing, and invalid-color gradient guards — fixing solid color blocks on Default-theme curves and dot-matrix hover highlights.
- **Updater & Release Packaging**:
  - Prioritized SemVer comparison ahead of cross-timezone ZIP mtime (`compareBundleVersions`) to prevent reload deadlocks, with Info-ZIP `0x5455` UTC timestamps in `pack-release-zip.mjs`.

### 简体中文
- **主题风格统一与默认体验优化**：
  - 将默认界面风格设为 `默认`（Modern UI），调用明细默认视图设为 `列表`（`列表 / 点阵 / 曲线`），偏好设置顺序调整为 `默认`、`液态玻璃`。
  - 统一 **默认主题** 与 **液态玻璃主题** 的结构与几何规范（卡片与头部间距、圆角弧度、滚动条预留槽、设置项分隔线与首行留白、胶囊分段控件与次级按钮、上下文进度条与悬停读数样式）。
  - 同步 **「会话总览」** 结构：液态玻璃恢复外层卡片与 `会话总览` 标题，内部保留 4 个独立玻璃分块（禁用双层模糊）；默认主题同步为同款 4 分块居中标签/无格内角标/居中数值样式（`<= 420px` 自动折为 2×2），并采用柔和低对比度分块底色。
  - 统一 **「用量概览」** 4 项核心指标数值为主文本单色（浅色为黑色，深色自适应），并移除“缓存命中率”标题前的圆点（保留底部分布条三色图例）。
  - 调深液态玻璃浅色与深色模式下的 `--lg-ink-2` 与 `--lg-ink-3` 文字不透明度，提升明细表左侧时间列及表头等灰字的辨识度。
- **明细时间展示与曲线/点阵修复**：
  - 调用明细默认首列由 `#步序` 替换为时钟时间 `时间`（`HH:MM:SS`，悬浮提示保留完整日期、UTC 时区与 `#步号`，兼容旧版默认列自动迁移，并增加超范围时间戳回退保护）。
  - 点阵/曲线模式顶栏悬停胶囊改为显示 `HH:MM:SS` 时钟时间，并使指针命中坐标与曲线（`4px`）/ 点阵（`1px`）左右内边距保持一致。
  - 完善 `StepTrendChart` 的颜色透明度解析与画布探针回退（支持 `hsl()`/`hsla()`、`rgb()` 空格语法与百分比、`color(srgb ...)` 及异常色值保护），修复默认主题下速度/首字/缓存曲线变为实心色块与点阵悬浮实心色柱的问题。
- **更新器与打包可靠性**：
  - 修复跨时区 ZIP 修改时间导致的更新重载死循环（版本号比较优先于 mtime），并在发行打包中写入 Info-ZIP `0x5455` UTC 扩展时间戳。

## [1.1.0] - 2026-11

### Highlights
- **Switchable Apple Liquid Glass Theme (`uiTheme`, default: `liquid_glass`)**: Introduced a pure-neutral, crystal-clear frosted Liquid Glass visual system with specular meniscus rims, cursor-tracking sheen, and spring-eased transitions across the sidebar, floating popover, and hover cards — plus a live **UI Style (`Liquid Glass` / `Default`)** switcher in Preferences that preserves the classic upstream UI pixel-for-pixel.
- **2×2 Four-Metric Step Trend View (`Dots / Curve / List`)**: Added a universal 3-way switcher in the step details header (default: **Dots**) displaying Speed, TTFT, Cache Hit %, and Step Cost in synchronized 2×2 dot-matrix or smooth Bezier curves, with median-anchored P85 silent outlier soft-capping, dynamic cache floor scaling, and synchronized 4-cell hover scrubbing with an inline header step pill.
- **Pure Decode TPS (`MEASUREMENT_VERSION = 5`)**: Switched per-step and weighted-average speed calculations from end-to-end duration to pure decode duration (`max(totalDuration - TTFT, 50ms)`), excluding TTFT prefill/queue wait time and automatically recalculating legacy v4 caches.
- **Crystal Glass & Layout Polish**: Refined KPI tiles with subordinate units (`tok/s`, `s`) and a minimalist `$` cost icon, upgraded the 10-channel context window bar with segment hover dimming and inline readout, kept secondary popovers/tooltips high-opacity frosted, made floating popover height adapt cleanly to content, and aligned card gutters pixel-symmetrically with the top bar.

## [1.0.2] - 2026-11

### Fixes & Consistency
- **Repository Slug Synchronization**: Updated `OFFICIAL_GITHUB_REPO`, pricing catalog URLs, updater links, and documentation to `infinitex233/AGY-Monitor` (preventing false custom-fork detection on clones of `infinitex233/AGY-Monitor`).
- **Unified Branding**: Updated standalone web UI/CLI titles and page `<title>` from `Antigravity Usage Monitor` / `用量监控` to `AGY Monitor`.

## [1.0.1] - 2026-11

### Breaking Changes
- **Plugin ID & Archive Rename (`usage-monitor` → `agy-monitor`)**: Renamed the plugin identifier in `plugin.json`, installation directory (`~/.gemini/config/plugins/agy-monitor`), sidecar data directory (`~/.gemini/antigravity/sidecar_data/agy-monitor/`), and release archive (`agy-monitor.zip`).
- **Upgrade Note**: Existing `v1.0.0` installations should remove `~/.gemini/config/plugins/usage-monitor` and reinstall under `~/.gemini/config/plugins/agy-monitor` (legacy `usage-monitor` data is not auto-migrated).

## [1.0.0] - 2026-11

### Highlights
- **Focused 3-Tab Interface**: Streamlined navigation into **Live Monitor**, **Analytics**, and **Preferences**, embedding the call-details table directly beneath the session summary and context composition cards.
- **Topbar Capsule & Hover Quick Card**: Displays `Live Speed | TTFT | Live Cache Hit | Context %` in the titlebar capsule and `Live Speed | TTFT | Live Cache | Step Cost` on hover, with subscription quota widgets removed.
- **Refined Usage Analytics**: Added **24h** window preset, full-width adaptive **6-month (26-week)** calendar heatmap in **All** mode without horizontal clipping, color-coded token legend dots, and version-first compact model identifiers (e.g., `4-neon-high`, `4-hydrogen-high`).
- **Streamlined Security & Privacy Surface**: Removed OAuth account switching, PowerShell/DPAPI credential scripts, quota reservation heuristics, cross-client session migration, and host UI translation injection so runtime code stays strictly scoped to local telemetry.
- **Independent Versioning & Selective Pricing Sync**: Anchored releases and update checks to `infinitex233/antigravity-usage-monitor` starting at `v1.0.0`, paired with a manual GitHub Actions workflow to selectively pull upstream public pricing data.
