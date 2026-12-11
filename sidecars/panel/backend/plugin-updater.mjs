/**
 * @fileoverview 云端价格表同步与插件双通道更新器（Git Fast-Forward / Release ZIP 覆盖）。
 *
 * 核心能力与多重防御不变量：
 * 1. `syncCloudCatalog`：定期或手动从 GitHub 主干拉取最新 `pricing-catalog.json`，
 *    经 Schema 与可信域名白名单清洗后落盘至 `DATA_DIR/remote_pricing_cache.json` 并热更新内存价格字典；
 * 2. `performPluginUpdate`（仅由用户手动点击触发，绝不后台静默自更新）严格执行以下防降级与防损坏门禁：
 *    - 全量工作区干净度门禁（含未跟踪文件）：执行 `git status --porcelain`（不带 `--untracked-files=no`），
 *      只要存在任何已修改或未跟踪文件（`??`），立即终止（`dirty_worktree`），绝不执行 `git stash`；
 *    - 分支门禁：仅允许 `main` 或 `release/*` 发布分支执行快进更新（`not_on_main_branch`），防止污染特性分支或游离 HEAD；
 *    - 强制远端版本门禁（Git 通道）：必须且只能从 `git show <fetched-sha>:plugin.json` 解析出合法 SemVer，
 *      严禁回退使用缓存的 `cloudSyncState.latestPluginVersion`；仅当 `remoteVersion > previousVersion` 时才继续；
 *    - 提交拓扑与核心文件门禁：通过 `git merge-base --is-ancestor HEAD <fetched-sha>` 确认本地无分叉提交（`diverged_worktree`）；
 *    - ZIP 通道安全覆盖与多余旧文件裁剪：覆盖前备份关键文件，覆盖后清理新版已删除的旧源码文件，异常回滚时同步删除残留新文件。
 */

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import {
  CLOUD_CATALOG_URLS,
  CLOUD_SYNC_RETRY_COOLDOWN_MS,
  CLOUD_SYNC_TTL_MS,
  DATA_DIR,
  DEFAULT_ARCHIVE_FALLBACK_URL,
  DEFAULT_DOWNLOAD_URL,
  PLUGIN_ROOT,
  REMOTE_CATALOG_CACHE_FILE,
  cloudSyncState,
  computeRuntimeCodeVersion,
  loadJson,
  pluginUpdateState,
  saveJson,
} from './config.mjs';
import {
  compareSemver,
  getCloudStatus,
  isValidSemver,
  readInstalledPluginVersion,
  rebuildActiveCatalog,
  sanitizeCatalogPayload,
} from './pricing-catalog.mjs';

/**
 * 以 Promise 形式安全执行外部子进程命令（默认隐藏 Windows 控制台窗口并设置 25 秒超时）。
 *
 * @param {string} cmd 可执行文件名
 * @param {string[]} args 参数列表
 * @param {object} [opts] `execFile` 附加选项
 * @returns {Promise<{stdout: string, stderr: string}>}
 */
function runExecFile(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    if (typeof execFile !== 'function') {
      reject(new Error('execFile unavailable in current environment'));
      return;
    }
    execFile(cmd, args, { windowsHide: true, timeout: 25000, ...opts }, (err, stdout, stderr) => {
      if (err) {
        const detail = String(stderr || stdout || err.message || '').trim();
        reject(new Error(detail || err.message));
        return;
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

let customSidecarRestartHandler = null;

/**
 * 注册自定义运行时热重载回调（例如 `main.mjs` 的 `Worker` 热替换或 `bridge-daemon.mjs` 的平滑退出），
 * 避免直接调用 `process.exit(0)` 导致宿主 `SidecarApp` 固定端口失联。
 *
 * @param {(() => void)|null} handler
 */
export function setSidecarRestartHandler(handler) {
  customSidecarRestartHandler = typeof handler === 'function' ? handler : null;
}

/**
 * 更新完成后调度已注册的 Sidecar 热重载或监督进程重启回调。
 *
 * @param {number} [delayMs=350] 延迟毫秒数，确保当前 HTTP 响应先发回前端
 * @param {(() => void)|null} [restart]
 * @returns {boolean}
 */
export function scheduleSidecarRestart(delayMs = 350, restart = customSidecarRestartHandler) {
  if (typeof restart !== 'function') return false;
  setTimeout(() => {
    try {
      restart();
    } catch {
      // 忽略自定义热重载回调异常
    }
  }, delayMs);
  return true;
}

/**
 * 在解压后的临时目录中定位包含 `plugin.json` 的插件根目录（兼容顶层平铺或单层子目录包装）。
 *
 * @param {string} extractDir 解压目标目录
 * @returns {string|null}
 */
function locateExtractedPluginRoot(extractDir) {
  if (existsSync(join(extractDir, 'plugin.json'))) return extractDir;
  try {
    for (const name of readdirSync(extractDir)) {
      const sub = join(extractDir, name);
      if (existsSync(join(sub, 'plugin.json'))) {
        return sub;
      }
    }
  } catch {
    // 忽略目录读取错误
  }
  return null;
}

/**
 * `cpSync` 安全过滤函数：严格禁止覆盖 `.git`、`.data`、`node_modules`、`plan` 或临时更新目录。
 *
 * @param {string} srcPath
 * @returns {boolean}
 */
function isSafeCopyPath(srcPath) {
  const name = basename(String(srcPath || '')).toLowerCase();
  if (
    name === '.git' ||
    name === '.data' ||
    name === 'node_modules' ||
    name === 'plan' ||
    name.startsWith('.update-staging-')
  ) {
    return false;
  }
  return true;
}

/**
 * 递归清理 `targetDir` 中在 `referenceDir` 已不存在的多余文件/目录（保护 `.git`/`.data`/`node_modules`/`plan`）。
 * 用于 ZIP 升级后清理旧版废弃源码文件，以及在覆盖中途异常回滚时清除半途写入的新增文件。
 *
 * @param {string} targetDir
 * @param {string} referenceDir
 */
function pruneExtraneousFiles(targetDir, referenceDir) {
  for (const child of readdirSync(targetDir, { withFileTypes: true })) {
    const targetChild = join(targetDir, child.name);
    if (!isSafeCopyPath(targetChild)) continue;
    const refChild = join(referenceDir, child.name);
    if (!existsSync(refChild)) {
      rmSync(targetChild, { recursive: true, force: true });
    } else if (child.isDirectory()) {
      pruneExtraneousFiles(targetChild, refChild);
    }
  }
}

function parseBundleMtimeMs(raw) {
  const str = String(raw || '').trim();
  if (!str) return 0;
  const colonIdx = str.lastIndexOf(':');
  const tail = colonIdx >= 0 ? str.slice(colonIdx + 1) : str;
  if (!/^\d+$/.test(tail)) return 0;
  const num = Number(tail);
  return Number.isFinite(num) && num > 0 ? num : 0;
}

/**
 * 将覆盖写入的插件运行时文件时间戳刷新为不早于 `targetTimeMs` 的时间点，
 * 防止跨时区 ZIP 解压产生的文件 mtime 倒退引发 Sidecar 误判版本漂移死循环。
 *
 * @param {string} rootDir
 * @param {number} [targetTimeMs=Date.now()]
 */
export function touchInstalledRuntimeMtimes(rootDir, targetTimeMs = Date.now()) {
  if (!rootDir || !existsSync(rootDir) || typeof utimesSync !== 'function') return;
  const safeMs =
    Number.isFinite(Number(targetTimeMs)) && Number(targetTimeMs) > 0
      ? Math.floor(Number(targetTimeMs))
      : Date.now();
  const targetDate = new Date(safeMs);
  const visit = (dirPath) => {
    let names = [];
    try {
      names = readdirSync(dirPath);
    } catch {
      return;
    }
    for (const name of names) {
      const childPath = join(dirPath, name);
      if (!isSafeCopyPath(childPath)) continue;
      let st = null;
      try {
        st = statSync(childPath, { throwIfNoEntry: false });
      } catch {
        st = null;
      }
      if (!st) continue;
      if (st.isDirectory?.()) {
        visit(childPath);
      } else if (st.isFile?.()) {
        try {
          utimesSync(childPath, targetDate, targetDate);
        } catch {
          // 忽略单文件时间戳刷新异常
        }
      }
    }
  };
  visit(rootDir);
}

/**
 * 在真实运行环境下对目标目录的核心 JS 文件执行 `node --check` 语法预检。
 *
 * @param {string} rootDir 插件根目录或解压目录
 */
async function verifyPluginJsSyntax(rootDir) {
  const nodeBin = process?.execPath || 'node';
  const filesToCheck = [
    join(rootDir, 'sidecars', 'panel', 'main.mjs'),
    join(rootDir, 'sidecars', 'panel', 'bridge-daemon.mjs'),
    join(rootDir, 'sidecars', 'panel', 'mcp-entry.mjs'),
    join(rootDir, 'sidecars', 'panel', 'app.js'),
  ];
  for (const file of filesToCheck) {
    if (existsSync(file)) {
      await runExecFile(nodeBin, ['--check', file]);
    }
  }
}

/**
 * 执行插件本体更新（仅手动一键触发）。
 *
 * @returns {Promise<object>} 更新结果对象
 */
export async function performPluginUpdate({ onRestart } = {}) {
  if (pluginUpdateState.inFlight) {
    return pluginUpdateState.inFlight;
  }

  pluginUpdateState.inFlight = (async () => {
    pluginUpdateState.isUpdating = true;
    pluginUpdateState.lastError = null;
    const previousVersion = readInstalledPluginVersion();
    const hasGit = existsSync(join(PLUGIN_ROOT, '.git'));
    const normalizedRoot = PLUGIN_ROOT.replace(/\\/g, '/').toLowerCase();
    const isInstalledPluginDir = normalizedRoot.includes('/.gemini/config/plugins/');

    try {
      if (hasGit) {
        // 1. 全量工作区检查（包含未跟踪文件 ??）：只要存在任何未提交改动或新增未跟踪文件，立即中止
        const statusRes = await runExecFile('git', ['-C', PLUGIN_ROOT, 'status', '--porcelain']);
        const isDirty = statusRes.stdout.trim().length > 0;
        if (isDirty) {
          const msg = isInstalledPluginDir
            ? '本地文件有改动，已跳过覆盖更新'
            : '开发目录有未提交修改，已跳过更新';
          pluginUpdateState.lastError = msg;
          pluginUpdateState.lastResult = {
            ok: false,
            skipped: true,
            mode: 'git',
            reason: 'dirty_worktree',
            previousVersion,
            currentVersion: previousVersion,
            message: msg,
            updatedAtMs: Date.now(),
          };
          return pluginUpdateState.lastResult;
        }

        // 2. 分支检查：仅当处于 main 或 release/* 发布分支时才允许快进拉取，防止污染特性分支或游离 HEAD
        const branchRes = await runExecFile('git', [
          '-C',
          PLUGIN_ROOT,
          'rev-parse',
          '--abbrev-ref',
          'HEAD',
        ]);
        const currentBranch = branchRes.stdout.trim();
        const isAllowedBranch =
          !currentBranch ||
          currentBranch === 'main' ||
          /^release\/[0-9A-Za-z._-]+$/.test(currentBranch);
        if (!isAllowedBranch) {
          const msg = `当前分支为 ${currentBranch}，已跳过更新`;
          pluginUpdateState.lastError = msg;
          pluginUpdateState.lastResult = {
            ok: false,
            skipped: true,
            mode: 'git',
            reason: 'not_on_main_branch',
            branch: currentBranch,
            previousVersion,
            currentVersion: previousVersion,
            message: msg,
            updatedAtMs: Date.now(),
          };
          return pluginUpdateState.lastResult;
        }

        const targetBranch = currentBranch || 'main';
        const remoteRef = `origin/${targetBranch}`;

        // 3. 固定已拉取的提交，后续版本检查和合并都使用此提交。
        await runExecFile('git', ['-C', PLUGIN_ROOT, 'fetch', 'origin', targetBranch, '--tags']);
        const { stdout: fetchedRef } = await runExecFile('git', [
          '-C', PLUGIN_ROOT, 'rev-parse', '--verify', `${remoteRef}^{commit}`,
        ]);
        const fetchedSha = fetchedRef.trim();

        let remoteVersion = '';
        try {
          const showRes = await runExecFile('git', [
            '-C',
            PLUGIN_ROOT,
            'show',
            `${fetchedSha}:plugin.json`,
          ]);
          const parsedManifest = JSON.parse(showRes.stdout || '{}');
          const rawVer =
            typeof parsedManifest?.version === 'string' ? parsedManifest.version.trim() : '';
          if (isValidSemver(rawVer)) {
            remoteVersion = rawVer.replace(/^v/i, '');
          }
        } catch {
          remoteVersion = '';
        }

        // 4. 强制版本门禁：远端版本无法确认或不高于当前版本时，跳过更新
        if (!remoteVersion || compareSemver(remoteVersion, previousVersion) <= 0) {
          const msg = `当前已是最新版本 (v${previousVersion})`;
          const result = {
            ok: false,
            skipped: true,
            upToDate: true,
            mode: 'git',
            reason: 'already_up_to_date',
            previousVersion,
            currentVersion: previousVersion,
            remoteVersion: remoteVersion || previousVersion,
            message: msg,
            updatedAtMs: Date.now(),
          };
          pluginUpdateState.lastResult = result;
          return result;
        }

        // 5. 提交拓扑预检：确保当前 HEAD 是远端分支的祖先提交（无本地超前或分叉提交）
        try {
          await runExecFile('git', [
            '-C',
            PLUGIN_ROOT,
            'merge-base',
            '--is-ancestor',
            'HEAD',
            fetchedSha,
          ]);
        } catch {
          const msg = '本地分支存在未推送提交，已跳过更新';
          pluginUpdateState.lastError = msg;
          pluginUpdateState.lastResult = {
            ok: false,
            skipped: true,
            mode: 'git',
            reason: 'diverged_worktree',
            previousVersion,
            currentVersion: previousVersion,
            message: msg,
            updatedAtMs: Date.now(),
          };
          return pluginUpdateState.lastResult;
        }

        // 6. 确认全部门禁通过后，执行快进合并并校验 JS 语法
        const { stdout: prevHeadRef } = await runExecFile('git', ['-C', PLUGIN_ROOT, 'rev-parse', 'HEAD']);
        const prevHead = prevHeadRef.trim();
        await runExecFile('git', ['-C', PLUGIN_ROOT, 'merge', '--ff-only', fetchedSha]);
        try {
          await verifyPluginJsSyntax(PLUGIN_ROOT);
        } catch (syntaxError) {
          try {
            await runExecFile('git', ['-C', PLUGIN_ROOT, 'reset', '--merge', prevHead]);
          } catch (rollbackError) {
            throw new Error(`${syntaxError.message}; rollback failed: ${rollbackError.message}`, {
              cause: syntaxError,
            });
          }
          throw syntaxError;
        }
        rebuildActiveCatalog();
        const currentVersion = readInstalledPluginVersion();
        const restarting = scheduleSidecarRestart(350, onRestart);
        const result = {
          ok: true,
          mode: 'git',
          previousVersion,
          currentVersion,
          restarting,
          message: restarting
            ? `已升级至 v${currentVersion}，正在重启面板…`
            : `已升级至 v${currentVersion}，请手动重启面板以应用更新。`,
          updatedAtMs: Date.now(),
        };
        pluginUpdateState.lastResult = result;
        return result;
      }

      // Release ZIP 归档更新通道（适用于无 .git 的压缩包安装目录）
      const targetVersion = cloudSyncState.latestPluginVersion || '';
      if (!isValidSemver(targetVersion) || compareSemver(targetVersion, previousVersion) <= 0) {
        const msg = `当前已是最新版本 (v${previousVersion})`;
        const result = {
          ok: false,
          skipped: true,
          upToDate: true,
          mode: 'zip',
          reason: 'already_up_to_date',
          previousVersion,
          currentVersion: previousVersion,
          remoteVersion: targetVersion || previousVersion,
          message: msg,
          updatedAtMs: Date.now(),
        };
        pluginUpdateState.lastResult = result;
        return result;
      }

      const candidateUrls = [
        cloudSyncState.downloadUrl || DEFAULT_DOWNLOAD_URL,
        cloudSyncState.archiveFallbackUrl || DEFAULT_ARCHIVE_FALLBACK_URL,
      ].filter(Boolean);

      let lastZipErr = null;
      for (const zipUrl of candidateUrls) {
        const stagingDir = join(DATA_DIR, `.update-staging-${randomUUID()}`);
        const zipFile = join(stagingDir, 'bundle.zip');
        const extractDir = join(stagingDir, 'extracted');
        const backupDir = join(stagingDir, 'backup');
        let rollbackFailed = false;
        try {
          mkdirSync(extractDir, { recursive: true });
          const res = await fetch(zipUrl, {
            method: 'GET',
            signal: AbortSignal.timeout(25000),
          });
          if (!res.ok) {
            throw new Error(`下载更新包失败 (HTTP ${res.status})`);
          }
          const buf = Buffer.from(await res.arrayBuffer());
          // 校验 ZIP 文件头魔数 ('PK') 与最小合理体积
          if (buf.length < 1024 || buf[0] !== 0x50 || buf[1] !== 0x4b) {
            throw new Error('下载的更新包格式校验未通过');
          }
          writeFileSync(zipFile, buf);

          if (process.platform === 'win32') {
            await runExecFile('powershell.exe', [
              '-NoProfile',
              '-NonInteractive',
              '-Command',
              `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory('${zipFile.replace(/'/g, "''")}', '${extractDir.replace(/'/g, "''")}')`,
            ]);
          } else {
            await runExecFile('unzip', ['-oq', zipFile, '-d', extractDir]);
          }

          const extractedRoot = locateExtractedPluginRoot(extractDir);
          if (
            !extractedRoot ||
            !existsSync(join(extractedRoot, 'sidecars', 'panel', 'main.mjs')) ||
            !existsSync(join(extractedRoot, 'sidecars', 'panel', 'app.js')) ||
            !existsSync(join(extractedRoot, 'sidecars', 'panel', 'styles.css')) ||
            !existsSync(join(extractedRoot, 'sidecars', 'panel', 'index.html'))
          ) {
            throw new Error('更新包缺少核心插件文件');
          }

          const extractedManifest = loadJson(join(extractedRoot, 'plugin.json'), null);
          const rawExtractedVer =
            typeof extractedManifest?.version === 'string'
              ? extractedManifest.version.trim()
              : '';
          const extractedVer = isValidSemver(rawExtractedVer)
            ? rawExtractedVer.replace(/^v/i, '')
            : '';
          if (!extractedVer || compareSemver(extractedVer, previousVersion) <= 0) {
            throw new Error(
              `下载包版本 (v${extractedVer || '未知'}) 不高于当前已安装版本 (v${previousVersion})，已拒绝降级覆盖`
            );
          }
          if (
            zipUrl !== candidateUrls[candidateUrls.length - 1] &&
            compareSemver(targetVersion, extractedVer) > 0
          ) {
            throw new Error(
              `Release 压缩包版本 (v${extractedVer}) 尚未同步至 v${targetVersion}，切换至主干归档源`
            );
          }

          // 覆盖前先对解压目录执行 JS 语法预检，防止损坏代码覆盖现有安装
          await verifyPluginJsSyntax(extractedRoot);

          // 备份当前插件根目录关键文件，覆盖后清理已废弃旧文件；若覆盖途中异常则完整回滚并移除残留新文件
          const prevBundleMtimeMs = parseBundleMtimeMs(computeRuntimeCodeVersion({ force: true }));
          mkdirSync(backupDir, { recursive: true });
          cpSync(PLUGIN_ROOT, backupDir, { recursive: true, force: true, filter: isSafeCopyPath });
          try {
            cpSync(extractedRoot, PLUGIN_ROOT, {
              recursive: true,
              force: true,
              filter: isSafeCopyPath,
            });
            pruneExtraneousFiles(PLUGIN_ROOT, extractedRoot);
            const stampedMs = Math.max(Date.now(), prevBundleMtimeMs + 1000);
            touchInstalledRuntimeMtimes(PLUGIN_ROOT, stampedMs);
            computeRuntimeCodeVersion({ force: true });
          } catch (copyErr) {
            try {
              cpSync(backupDir, PLUGIN_ROOT, {
                recursive: true,
                force: true,
                filter: isSafeCopyPath,
              });
              pruneExtraneousFiles(PLUGIN_ROOT, backupDir);
            } catch (rollbackErr) {
              rollbackFailed = true;
              throw new Error(`${copyErr.message}; rollback failed: ${rollbackErr.message}; backup: ${backupDir}`, {
                cause: copyErr,
              });
            }
            throw copyErr;
          }

          try {
            rmSync(stagingDir, { recursive: true, force: true });
          } catch {
            // 忽略临时目录清理错误
          }

          rebuildActiveCatalog();
          const currentVersion = readInstalledPluginVersion();
          const restarting = scheduleSidecarRestart(350, onRestart);
          const result = {
            ok: true,
            mode: 'zip',
            previousVersion,
            currentVersion,
            restarting,
            message: restarting
              ? `已下载并更新至 v${currentVersion}，正在重载面板…`
              : `已下载并更新至 v${currentVersion}，请手动重启面板以应用更新。`,
            updatedAtMs: Date.now(),
          };
          pluginUpdateState.lastResult = result;
          return result;
        } catch (err) {
          if (rollbackFailed) throw err;
          lastZipErr = err;
          try {
            rmSync(stagingDir, { recursive: true, force: true });
          } catch {
            // 忽略临时目录清理错误
          }
        }
      }
      throw lastZipErr || new Error('未能下载可用的插件更新包');
    } catch (err) {
      const errMsg = err?.message || '插件更新失败';
      pluginUpdateState.lastError = errMsg;
      const result = {
        ok: false,
        mode: hasGit ? 'git' : 'zip',
        previousVersion,
        currentVersion: readInstalledPluginVersion(),
        message: errMsg,
        updatedAtMs: Date.now(),
      };
      pluginUpdateState.lastResult = result;
      return result;
    }
  })().finally(() => {
    pluginUpdateState.isUpdating = false;
    pluginUpdateState.inFlight = null;
  });
  return pluginUpdateState.inFlight;
}

/**
 * 同步云端 `pricing-catalog.json` 目录（仅只读更新模型价格与最新版本号提示，不触发后台自动更新）。
 *
 * @param {{ force?: boolean, urls?: string[] }} [options]
 * @returns {Promise<ReturnType<typeof getCloudStatus>>}
 */
export async function syncCloudCatalog({ force = false, urls = CLOUD_CATALOG_URLS } = {}) {
  if (cloudSyncState.inFlight) return cloudSyncState.inFlight;
  const now = Date.now();
  if (!force) {
    if (cloudSyncState.fetchedAtMs > 0 && now - cloudSyncState.fetchedAtMs < CLOUD_SYNC_TTL_MS) {
      return getCloudStatus();
    }
    if (
      cloudSyncState.lastAttemptMs > 0 &&
      now - cloudSyncState.lastAttemptMs < CLOUD_SYNC_RETRY_COOLDOWN_MS
    ) {
      return getCloudStatus();
    }
  }

  cloudSyncState.inFlight = (async () => {
    cloudSyncState.isSyncing = true;
    cloudSyncState.lastAttemptMs = Date.now();
    let lastErr = null;
    try {
      for (const url of urls) {
        try {
          const sep = url.includes('?') ? '&' : '?';
          const reqUrl = force ? `${url}${sep}_t=${Date.now()}` : url;
          const res = await fetch(reqUrl, {
            method: 'GET',
            headers: {
              Accept: 'application/json',
              'Cache-Control': 'no-cache',
            },
            signal: AbortSignal.timeout(4500),
          });
          if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
          }
          const raw = await res.json();
          const sanitized = sanitizeCatalogPayload(raw);
          if (!sanitized) {
            throw new Error('Invalid cloud catalog schema');
          }
          const persisted = {
            ...sanitized,
            fetchedAtMs: Date.now(),
            sourceUrl: url,
          };
          if (!saveJson(REMOTE_CATALOG_CACHE_FILE, persisted)) {
            lastErr = new Error('Failed to save the pricing catalog to the local cache');
            break;
          }
          cloudSyncState.fetchedAtMs = persisted.fetchedAtMs;
          cloudSyncState.sourceUrl = url;
          cloudSyncState.lastError = null;
          rebuildActiveCatalog();
          return getCloudStatus();
        } catch (err) {
          lastErr = err;
        }
      }
      cloudSyncState.lastError = lastErr?.message || '云端价格表同步失败';
      return getCloudStatus();
    } finally {
      cloudSyncState.isSyncing = false;
      cloudSyncState.inFlight = null;
    }
  })();

  return cloudSyncState.inFlight;
}
