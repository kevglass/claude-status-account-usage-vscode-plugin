// @ts-check
'use strict';

/**
 * Claude Code: Account per Window
 *
 * Claude Code (the CLI, and the official VS Code extension that runs it) keeps its
 * login in a config directory: ~/.claude by default, or whatever CLAUDE_CONFIG_DIR
 * names. On macOS the Keychain entry is keyed by that directory too, so each
 * directory holds its own signed-in account.
 *
 * Every VS Code window runs its own extension host process. This extension activates
 * at startup ("*"), before Claude Code (which waits for onStartupFinished), and sets
 * CLAUDE_CONFIG_DIR in this window's extension host, so the Claude Code panel in this
 * window, and the `claude` it starts, use the account chosen for this window. It also
 * sets the variable for this window's integrated terminals.
 *
 * Accounts are folders under ~/.claude-accounts/<name>. "Default" means no override:
 * whatever the window inherited (normally ~/.claude).
 */

const vscode = require('vscode');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const CLAUDE_EXTENSION_ID = 'anthropic.claude-code';
const STATE_KEY = 'claudeAccountPerWindow.account';
/** Holds the account name Remote Control was left on for in this folder ('' = Default); unset when off. */
const REMOTE_STATE_KEY = 'claudeAccountPerWindow.remoteControl';
const ENV_NAME = 'CLAUDE_CONFIG_DIR';
const ACCOUNT_NAME_PATTERN = /^[A-Za-z0-9._-]+$/;
const WATCH_INTERVAL_MS = 2000;
/** How often the "time until reset" in the status bar is recalculated. */
const COUNTDOWN_INTERVAL_MS = 30000;
const BAR_CELLS = 8;
const BAR_WIDTH = 260;
/** Percent used at which a bar turns orange. */
const WARN_AT = 75;
const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const FETCH_INTERVAL_MS = 5 * 60000;
/** Focusing the window fetches again if the last attempt is older than this. */
const FOCUS_FETCH_AFTER_MS = 60000;

/** CLAUDE_CONFIG_DIR as the window started, before this extension touched it. */
const inheritedConfigDir = process.env[ENV_NAME] || undefined;

function accountsRoot() {
  return path.join(os.homedir(), '.claude-accounts');
}

/** @param {string} name */
function accountDir(name) {
  return path.join(accountsRoot(), name);
}

/**
 * The config directory an account uses, or undefined for "Default" with nothing inherited.
 * @param {string} name '' for Default
 */
function configDirFor(name) {
  if (name) {
    return accountDir(name);
  }
  return inheritedConfigDir;
}

/**
 * Where Claude Code keeps its global config (which holds the signed-in account).
 * With CLAUDE_CONFIG_DIR set it is <dir>/.claude.json; without it, ~/.claude.json.
 * @param {string | undefined} configDir
 */
function globalConfigPath(configDir) {
  return path.join(configDir || os.homedir(), '.claude.json');
}

/**
 * The macOS Keychain item holding a config directory's login.
 * @param {string | undefined} configDir
 */
function keychainService(configDir) {
  // Claude Code appends a hash of the directory when CLAUDE_CONFIG_DIR is set.
  const suffix = configDir
    ? '-' + crypto.createHash('sha256').update(configDir.normalize('NFC')).digest('hex').slice(0, 8)
    : '';
  return `Claude Code-credentials${suffix}`;
}

/**
 * The login Claude Code stored for a config directory: a Keychain item on macOS, a file elsewhere.
 * @param {string | undefined} configDir
 * @returns {Promise<string>} the stored JSON
 */
function readCredentials(configDir) {
  if (process.platform !== 'darwin') {
    return fs.promises.readFile(path.join(configDir || path.join(os.homedir(), '.claude'), '.credentials.json'), 'utf8');
  }
  return new Promise((resolve, reject) => {
    execFile(
      '/usr/bin/security',
      ['find-generic-password', '-s', keychainService(configDir), '-w'],
      { timeout: 10000 },
      // Never pass the error on: it can carry the command's output.
      (error, stdout) => (error ? reject(new Error('no saved login found')) : resolve(stdout))
    );
  });
}

/**
 * Ask Anthropic for the account's current usage. The token is only read, never refreshed:
 * refreshing would replace the one Claude Code holds.
 * @param {string | undefined} configDir
 * @returns {Promise<any>} the same shape as cachedUsageUtilization.utilization
 */
async function fetchUtilization(configDir) {
  let oauth;
  try {
    oauth = JSON.parse(await readCredentials(configDir)).claudeAiOauth;
  } catch {
    throw new Error('no saved login found');
  }
  if (!oauth || !oauth.accessToken) {
    throw new Error('no saved login found');
  }
  if (oauth.expiresAt && oauth.expiresAt <= Date.now()) {
    throw new Error('the login token has expired until Claude Code next runs');
  }
  const response = await fetch(USAGE_URL, {
    headers: { Authorization: `Bearer ${oauth.accessToken}`, 'anthropic-beta': 'oauth-2025-04-20' },
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) {
    throw new Error(`Anthropic answered ${response.status}`);
  }
  return response.json();
}

/**
 * @typedef {{ label: string, short?: string, used: number, resetsAt?: number }} Limit
 * @typedef {{ fetchedAt: number, limits: Limit[] }} Usage
 * @typedef {{ email?: string, accountUuid?: string, displayName?: string, organizationName?: string, usage?: Usage }} AccountInfo
 * @param {string | undefined} configDir
 * @returns {AccountInfo | undefined} undefined when no one is signed in there
 */
function readAccount(configDir) {
  let raw;
  try {
    raw = fs.readFileSync(globalConfigPath(configDir), 'utf8');
  } catch {
    return undefined;
  }
  try {
    const config = JSON.parse(raw);
    const account = config.oauthAccount;
    if (!account || !account.emailAddress) {
      return undefined;
    }
    return {
      email: account.emailAddress,
      accountUuid: account.accountUuid,
      displayName: account.displayName,
      organizationName: account.organizationName,
      usage: readUsage(config.cachedUsageUtilization, account.accountUuid),
    };
  } catch {
    // Mid-write; the next poll will read it whole.
    return undefined;
  }
}

/**
 * The plan usage Claude Code last fetched, which it caches in its global config.
 * The format is Claude Code's own and undocumented, so anything unexpected is skipped.
 * @param {any} cache the config's cachedUsageUtilization
 * @param {string | undefined} accountUuid the account signed in now
 * @returns {Usage | undefined}
 */
function readUsage(cache, accountUuid) {
  const data = cache && cache.utilization;
  // Left over from an account that was signed in here before.
  if (!data || (cache.accountUuid && accountUuid && cache.accountUuid !== accountUuid)) {
    return undefined;
  }
  /** @type {Limit[]} */
  const limits = [];
  /** @param {string} label @param {any} used @param {any} resetsAt @param {string} [short] */
  const add = (label, used, resetsAt, short) => {
    if (typeof used === 'number') {
      const time = Date.parse(resetsAt);
      limits.push({ label, short, used, resetsAt: Number.isNaN(time) ? undefined : time });
    }
  };
  add('5-hour session', data.five_hour?.utilization, data.five_hour?.resets_at, '5h');
  add('Weekly', data.seven_day?.utilization, data.seven_day?.resets_at, '7d');
  for (const limit of Array.isArray(data.limits) ? data.limits : []) {
    const model = limit?.scope?.model?.display_name;
    if (model) {
      add(`Weekly, ${model}`, limit.percent, limit.resets_at);
    }
  }
  return limits.length ? { fetchedAt: cache.fetchedAtMs, limits } : undefined;
}

/**
 * Percent used, as the /usage panel counts it. Once the reset time has passed the cached
 * figure is out of date and nothing is used.
 * @param {Limit} limit
 */
function percentUsed(limit) {
  if (limit.resetsAt !== undefined && limit.resetsAt <= Date.now()) {
    return 0;
  }
  return Math.max(0, Math.min(100, Math.floor(limit.used)));
}

/** A bar in text, for the status bar. Any use at all shows one filled cell. @param {number} used */
function textBar(used) {
  const filled = used > 0 ? Math.max(1, Math.round((used / 100) * BAR_CELLS)) : 0;
  return '█'.repeat(filled) + '░'.repeat(BAR_CELLS - filled);
}

/** A drawn bar, for the tooltip. @param {number} used */
function imageBar(used) {
  const fill = used >= WARN_AT ? '#d97757' : '#3794ff';
  const width = used > 0 ? Math.max(6, (used / 100) * BAR_WIDTH) : 0;
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${BAR_WIDTH}" height="6">` +
    `<rect width="${BAR_WIDTH}" height="6" rx="3" fill="#808080" fill-opacity="0.3"/>` +
    `<rect width="${width}" height="6" rx="3" fill="${fill}"/></svg>`;
  return `![${used}% used](data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')})`;
}

/** @param {number} ms e.g. "45m", "3h 05m", "2d 4h" */
function duration(ms) {
  const minutes = Math.max(1, Math.ceil(ms / 60000));
  if (minutes < 60) {
    return `${minutes}m`;
  }
  if (minutes < 24 * 60) {
    return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
  }
  return `${Math.floor(minutes / 1440)}d ${Math.floor((minutes % 1440) / 60)}h`;
}

/** @param {Usage} usage the part of the status bar text after the account name */
function usageSummary(usage) {
  return usage.limits
    .filter((limit) => limit.short)
    .map((limit) => {
      const used = percentUsed(limit);
      const text = `${limit.short} ${textBar(used)} ${used}%`;
      const pending = limit.resetsAt !== undefined && limit.resetsAt > Date.now();
      return pending ? `${text} (${duration(Number(limit.resetsAt) - Date.now())})` : text;
    })
    .join('  ');
}

/** @param {Usage} usage */
function usageDetails(usage) {
  const blocks = usage.limits.map((limit) => {
    const used = percentUsed(limit);
    let resets = '';
    if (limit.resetsAt !== undefined && limit.resetsAt <= Date.now()) {
      resets = 'Reset since last check';
    } else if (limit.resetsAt !== undefined) {
      const at = new Date(limit.resetsAt).toLocaleString(undefined, {
        weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
      });
      resets = `Resets ${at}, in ${duration(limit.resetsAt - Date.now())}`;
    }
    return `**${limit.label}** — ${used}% used\n\n${imageBar(used)}\n\n${resets ? `${resets}\n\n` : ''}`;
  });
  const age = Date.now() - usage.fetchedAt;
  const checked = age < 60000 ? 'just now' : `${duration(age)} ago`;
  return `${blocks.join('')}Usage as of ${checked}.\n\n`;
}

/** Named accounts: the folders under ~/.claude-accounts. */
function listAccounts() {
  try {
    return fs
      .readdirSync(accountsRoot(), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && ACCOUNT_NAME_PATTERN.test(entry.name))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

/** @param {string} p */
function tildify(p) {
  const home = os.homedir();
  if (p === home || p.startsWith(home + path.sep)) {
    return '~' + p.slice(home.length);
  }
  return p;
}

/** @param {string} name */
function accountLabel(name) {
  return name || 'Default';
}

/**
 * Point this window's extension host and terminals at the account's config directory.
 * @param {vscode.ExtensionContext} context
 * @param {string} name
 */
function applyEnvironment(context, name) {
  const dir = configDirFor(name);
  if (name && dir) {
    fs.mkdirSync(dir, { recursive: true });
  }
  if (dir) {
    process.env[ENV_NAME] = dir;
  } else {
    delete process.env[ENV_NAME];
  }

  const terminalEnv = context.environmentVariableCollection;
  if (name && dir) {
    terminalEnv.replace(ENV_NAME, dir);
    terminalEnv.description = `Claude account "${name}" (${tildify(dir)})`;
  } else {
    terminalEnv.delete(ENV_NAME);
    terminalEnv.description = undefined;
  }
}

/**
 * claudeCode.environmentVariables wins over anything set here, so say if it names CLAUDE_CONFIG_DIR.
 */
function warnIfClaudeSettingOverrides() {
  const vars = vscode.workspace.getConfiguration('claudeCode').get('environmentVariables');
  if (!Array.isArray(vars)) {
    return;
  }
  const clash = vars.some((v) => v && v.name === ENV_NAME);
  if (clash) {
    vscode.window.showWarningMessage(
      'Your claudeCode.environmentVariables setting sets CLAUDE_CONFIG_DIR, which overrides the account chosen for each window. Remove it there to use a different account per window.',
      'Open Settings'
    ).then((choice) => {
      if (choice === 'Open Settings') {
        vscode.commands.executeCommand('workbench.action.openSettings', 'claudeCode.environmentVariables');
      }
    });
  }
}

/**
 * Remove a named account's saved login from the Keychain. Elsewhere it is a file in the account folder.
 * @param {string} name
 * @returns {Promise<void>}
 */
function deleteCredentials(name) {
  if (process.platform !== 'darwin') {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    execFile(
      '/usr/bin/security',
      ['delete-generic-password', '-s', keychainService(accountDir(name))],
      { timeout: 10000 },
      // 44 means there was no such item: the account never signed in.
      (error) => (error && error.code !== 44 ? reject(new Error('Keychain refused')) : resolve())
    );
  });
}

/**
 * Ask which account to delete, confirm, then move its folder to the Trash and remove its login.
 * The account this window is running on isn't offered, as Claude Code would write the folder again.
 * @param {string} activeName
 * @returns {Promise<string | undefined>} the deleted account's name, or undefined if nothing was deleted
 */
async function deleteAccount(activeName) {
  const items = listAccounts()
    .filter((name) => name !== activeName)
    .map((name) => ({
      label: name,
      description: readAccount(accountDir(name))?.email || 'not signed in',
      detail: tildify(accountDir(name)),
    }));
  if (!items.length) {
    vscode.window.showInformationMessage(
      'There is no account to delete. To delete the one this window is using, switch to another first.'
    );
    return undefined;
  }
  const picked = await vscode.window.showQuickPick(items, {
    title: 'Delete a Claude account',
    placeHolder: activeName ? `"${activeName}" is in use by this window, so it isn't listed` : 'Choose an account to delete',
    matchOnDescription: true,
  });
  if (!picked) {
    return undefined;
  }
  const name = picked.label;
  const confirmed = await vscode.window.showWarningMessage(
    `Delete the Claude account "${name}"?`,
    {
      modal: true,
      detail:
        `${picked.detail}, with its settings and session history, moves to the Trash. Its saved login is removed for good.\n\n` +
        'Close or switch any other window using this account first.',
    },
    'Delete'
  );
  if (confirmed !== 'Delete') {
    return undefined;
  }
  try {
    await vscode.workspace.fs.delete(vscode.Uri.file(accountDir(name)), { recursive: true, useTrash: true });
  } catch (error) {
    vscode.window.showErrorMessage(
      `Couldn't delete the account "${name}": ${error instanceof Error ? error.message : error}`
    );
    return undefined;
  }
  try {
    await deleteCredentials(name);
  } catch {
    vscode.window.showWarningMessage(
      `Deleted the account "${name}", but couldn't remove its login. Delete "${keychainService(accountDir(name))}" in Keychain Access.`
    );
    return name;
  }
  vscode.window.showInformationMessage(`Deleted the Claude account "${name}".`);
  return name;
}

/**
 * The claude program to run: the one inside the Claude Code extension, so it matches the
 * panel, or else the one installed for the terminal.
 * @returns {string | undefined}
 */
function findClaude() {
  const extension = vscode.extensions.getExtension(CLAUDE_EXTENSION_ID);
  const exe = process.platform === 'win32' ? 'claude.exe' : 'claude';
  const candidates = [path.join(os.homedir(), '.local', 'bin', exe)];
  if (extension) {
    candidates.unshift(path.join(extension.extensionPath, 'resources', 'native-binary', exe));
  }
  return candidates.find((file) => fs.existsSync(file));
}

/**
 * The status bar button that runs `claude remote-control` for this window's folder and account,
 * so new sessions can be started here from claude.ai/code or the Claude mobile app.
 *
 * It runs in a VS Code terminal because the server needs one: it asks for confirmation the first
 * time, and shows its status and QR code there. The server ends with the window, so the choice is
 * remembered and the server started again when the folder is next opened.
 * @param {vscode.ExtensionContext} context
 * @param {string} accountName the account this window is running on
 */
function setUpRemoteControl(context, accountName) {
  const folder = vscode.workspace.workspaceFolders?.find((f) => f.uri.scheme === 'file');
  /** @type {vscode.Terminal | undefined} */
  let terminal;

  const status = vscode.window.createStatusBarItem(
    'claudeAccountPerWindow.remoteControl',
    vscode.StatusBarAlignment.Right,
    // Just right of the account.
    99
  );
  status.name = 'Claude Remote Control';
  status.command = 'claudeAccountPerWindow.toggleRemoteControl';

  const refresh = () => {
    if (!folder) {
      status.hide();
      return;
    }
    const tip = new vscode.MarkdownString(undefined, true);
    if (terminal) {
      status.text = '$(radio-tower) Remote on';
      tip.appendMarkdown('**Claude Remote Control is running**\n\n');
      tip.appendMarkdown('Start sessions in this folder from claude.ai/code or the Code tab of the Claude mobile app, signed in to the same account.\n\n');
      tip.appendMarkdown('Its terminal, "Claude Remote Control", shows the connection status and any question it is waiting on.\n\n');
      tip.appendMarkdown('Click to turn off. Sessions started remotely will stop.');
    } else {
      status.text = '$(circle-slash) Remote off';
      tip.appendMarkdown('**Claude Remote Control is off**\n\n');
      tip.appendMarkdown('Click to allow new sessions in this folder to be started from claude.ai/code or the Claude mobile app.');
    }
    status.tooltip = tip;
    status.show();
  };

  /** @param {boolean} on */
  const remember = (on) => context.workspaceState.update(REMOTE_STATE_KEY, on ? accountName : undefined);

  /** @param {boolean} show bring the terminal forward, for its first-run question and QR code */
  const start = (show) => {
    if (!folder || terminal) {
      return;
    }
    const claude = findClaude();
    if (!claude) {
      vscode.window.showErrorMessage("Couldn't find the claude program. Install the Claude Code extension, then try again.");
      return;
    }
    terminal = vscode.window.createTerminal({
      name: 'Claude Remote Control',
      iconPath: new vscode.ThemeIcon('radio-tower'),
      shellPath: claude,
      // No session is created up front, or every window reload would add an empty one to the list.
      shellArgs: ['remote-control', '--name', folder.name, '--spawn', 'same-dir', '--no-create-session-in-dir'],
      cwd: folder.uri,
      // null removes the variable.
      env: { [ENV_NAME]: configDirFor(accountName) ?? null },
      // Not restored by VS Code after a reload: it is started afresh below instead.
      isTransient: true,
    });
    if (show) {
      terminal.show();
    }
    remember(true);
    refresh();
  };

  const stop = () => {
    const running = terminal;
    terminal = undefined;
    remember(false);
    refresh();
    running?.dispose();
  };

  context.subscriptions.push(
    status,
    vscode.window.onDidCloseTerminal((closed) => {
      if (closed !== terminal) {
        return;
      }
      terminal = undefined;
      const exit = closed.exitStatus;
      if (exit?.reason === vscode.TerminalExitReason.Shutdown) {
        // The window is closing: stay on for next time.
        return;
      }
      remember(false);
      refresh();
      // 130 is Ctrl+C.
      if (exit?.reason === vscode.TerminalExitReason.Process && exit.code !== 0 && exit.code !== 130) {
        vscode.window.showWarningMessage(
          `Claude Remote Control stopped (exit code ${exit.code ?? 'unknown'}). Run it in a terminal to see why.`,
          'Turn On Again',
          'Run in Terminal'
        ).then((choice) => {
          if (choice === 'Turn On Again') {
            start(true);
          } else if (choice === 'Run in Terminal') {
            // An ordinary shell stays open after the command fails, so its message can be read.
            const shell = vscode.window.createTerminal({ name: 'Claude Remote Control (check)', cwd: folder?.uri });
            shell.show();
            const claude = findClaude();
            shell.sendText(`${claude ? `"${claude}"` : 'claude'} remote-control`);
          }
        });
      }
    }),
    vscode.commands.registerCommand('claudeAccountPerWindow.toggleRemoteControl', () => {
      if (!folder) {
        vscode.window.showInformationMessage('Open a folder first: Remote Control starts sessions in the folder this window has open.');
      } else if (terminal) {
        stop();
      } else {
        start(true);
      }
    })
  );

  refresh();
  // Only for the account it was turned on for, so switching account doesn't open up the new one.
  if (context.workspaceState.get(REMOTE_STATE_KEY) === accountName) {
    start(false);
  }
}

/** @param {vscode.ExtensionContext} context */
function activate(context) {
  /** The account this window's Claude Code is actually running on (fixed until reload). */
  let activeName = context.workspaceState.get(STATE_KEY, '');
  // Deleted from another window: don't bring it back as an empty folder.
  if (activeName && !fs.existsSync(accountDir(activeName))) {
    vscode.window.showWarningMessage(
      `The Claude account "${activeName}" no longer exists, so this window is using Default.`
    );
    activeName = '';
    context.workspaceState.update(STATE_KEY, activeName);
  }
  applyEnvironment(context, activeName);

  const claude = vscode.extensions.getExtension(CLAUDE_EXTENSION_ID);
  if (claude && claude.isActive && activeName) {
    // Should not happen with "*" activation, but if Claude Code got in first it has
    // already resolved its config directory.
    vscode.window.showWarningMessage(
      `Claude Code started before the account for this window was set. Reload the window to use the "${activeName}" account.`,
      'Reload Window'
    ).then((choice) => {
      if (choice === 'Reload Window') {
        vscode.commands.executeCommand('workbench.action.reloadWindow');
      }
    });
  }
  warnIfClaudeSettingOverrides();

  const status = vscode.window.createStatusBarItem(
    'claudeAccountPerWindow.status',
    vscode.StatusBarAlignment.Right,
    100
  );
  status.name = 'Claude Account';
  status.command = 'claudeAccountPerWindow.switch';
  context.subscriptions.push(status);

  const activeDir = configDirFor(activeName);
  const watchedFile = globalConfigPath(activeDir);

  /** @type {{ accountUuid?: string, fetchedAtMs: number, utilization: any } | undefined} */
  let live;
  /** @type {string | undefined} */
  let fetchError;
  let lastAttempt = 0;
  let fetching = false;

  const refresh = () => {
    const pendingName = context.workspaceState.get(STATE_KEY, '');
    const account = readAccount(activeDir);
    const tip = new vscode.MarkdownString(undefined, true);
    tip.appendMarkdown(`**Claude account for this window:** ${accountLabel(activeName)}\n\n`);
    if (account) {
      tip.appendMarkdown(`Signed in as **${account.email}**`);
      if (account.organizationName) {
        tip.appendMarkdown(` (${account.organizationName})`);
      }
      tip.appendMarkdown('\n\n');
      // Whichever is newer: our own fetch, or what Claude Code cached.
      const fetched = live && readUsage(live, account.accountUuid);
      const usage = fetched && !(account.usage && account.usage.fetchedAt > fetched.fetchedAt) ? fetched : account.usage;
      account.usage = usage;
      if (fetchError) {
        tip.appendMarkdown(`Couldn't fetch usage: ${fetchError}.\n\n`);
      }
      tip.appendMarkdown(
        account.usage
          ? usageDetails(account.usage)
          : 'No usage figures yet.\n\n'
      );
    } else {
      tip.appendMarkdown('Not signed in. Open the Claude Code panel to sign in.\n\n');
    }
    tip.appendMarkdown(`Config: \`${tildify(activeDir || path.join(os.homedir(), '.claude'))}\`\n\n`);

    if (pendingName !== activeName) {
      status.text = `$(sync) Claude: reload for ${accountLabel(pendingName)}`;
      tip.appendMarkdown(`Reload the window to switch to **${accountLabel(pendingName)}**.\n\n`);
    } else if (account) {
      const usage = account.usage ? `  ${usageSummary(account.usage)}` : '';
      status.text = `$(account) ${account.email}${usage}`;
    } else {
      status.text = `$(account) Claude: not signed in`;
    }
    tip.appendMarkdown('Click to switch account for this window.');
    status.tooltip = tip;
    status.show();
  };

  const fetchUsage = async () => {
    const account = readAccount(activeDir);
    if (fetching || !account) {
      return;
    }
    fetching = true;
    lastAttempt = Date.now();
    try {
      const utilization = await fetchUtilization(activeDir);
      live = { accountUuid: account.accountUuid, fetchedAtMs: Date.now(), utilization };
      fetchError = undefined;
    } catch (error) {
      fetchError = error instanceof Error ? error.message : String(error);
    } finally {
      fetching = false;
    }
    refresh();
  };

  // Polling one small file is cheap and survives the atomic rename Claude Code
  // uses when it rewrites the file (fs.watch would lose the inode).
  const onChange = () => refresh();
  fs.watchFile(watchedFile, { interval: WATCH_INTERVAL_MS }, onChange);
  context.subscriptions.push({ dispose: () => fs.unwatchFile(watchedFile, onChange) });
  context.subscriptions.push(
    vscode.window.onDidChangeWindowState((state) => {
      if (state.focused) {
        refresh();
        if (Date.now() - lastAttempt > FOCUS_FETCH_AFTER_MS) {
          fetchUsage();
        }
      }
    })
  );
  const countdown = setInterval(refresh, COUNTDOWN_INTERVAL_MS);
  const poll = setInterval(fetchUsage, FETCH_INTERVAL_MS);
  context.subscriptions.push({ dispose: () => { clearInterval(countdown); clearInterval(poll); } });
  refresh();
  fetchUsage();
  setUpRemoteControl(context, activeName);

  context.subscriptions.push(
    vscode.commands.registerCommand('claudeAccountPerWindow.switch', async () => {
      const chosen = await pickAccount(context.workspaceState.get(STATE_KEY, ''), async () => {
        const deleted = await deleteAccount(activeName);
        // It may have been chosen for this window but not yet reloaded into.
        if (deleted && deleted === context.workspaceState.get(STATE_KEY, '')) {
          await context.workspaceState.update(STATE_KEY, activeName);
          refresh();
        }
      });
      if (chosen === undefined) {
        return;
      }
      await context.workspaceState.update(STATE_KEY, chosen);
      refresh();
      if (chosen === activeName) {
        return;
      }
      const reload = await vscode.window.showInformationMessage(
        `This window will use the Claude account "${accountLabel(chosen)}" after a reload. Running Claude sessions in this window will stop.`,
        { modal: true },
        'Reload Window'
      );
      if (reload === 'Reload Window') {
        await vscode.commands.executeCommand('workbench.action.reloadWindow');
      }
    }),
    vscode.commands.registerCommand('claudeAccountPerWindow.revealConfigDir', async () => {
      const dir = activeDir || path.join(os.homedir(), '.claude');
      await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(dir));
    })
  );
}

/**
 * @param {string} current
 * @param {() => Promise<void>} onDelete runs the "Delete account" steps
 * @returns {Promise<string | undefined>} the chosen account name ('' = Default), or undefined if cancelled
 */
async function pickAccount(current, onDelete) {
  /** @typedef {vscode.QuickPickItem & { account?: string, add?: boolean, remove?: boolean }} Item */
  /** @param {string} name @param {string | undefined} dir @returns {Item} */
  const itemFor = (name, dir) => {
    const account = readAccount(dir);
    return {
      label: `${name === current ? '$(check)' : '$(blank)'} ${accountLabel(name)}`,
      description: account ? account.email : 'not signed in',
      detail: tildify(dir || path.join(os.homedir(), '.claude')),
      account: name,
    };
  };

  /** @type {Item[]} */
  const items = [itemFor('', inheritedConfigDir)];
  const names = listAccounts();
  for (const name of names) {
    items.push(itemFor(name, accountDir(name)));
  }
  items.push({ label: '', kind: vscode.QuickPickItemKind.Separator });
  items.push({ label: '$(add) Add account…', add: true });
  if (names.length) {
    items.push({ label: '$(trash) Delete account…', remove: true });
  }

  const picked = await vscode.window.showQuickPick(items, {
    title: 'Claude account for this window',
    placeHolder: 'Each account keeps its own sign-in, settings and session history',
    matchOnDescription: true,
  });
  if (!picked) {
    return undefined;
  }
  if (picked.remove) {
    await onDelete();
    return undefined;
  }
  if (!picked.add) {
    return picked.account;
  }

  const existing = new Set(listAccounts());
  const name = await vscode.window.showInputBox({
    title: 'New Claude account',
    prompt: `A short name, such as "work" or "personal". Its folder will be ${tildify(accountsRoot())}/<name>.`,
    validateInput: (value) => {
      if (!value) {
        return 'Enter a name.';
      }
      if (!ACCOUNT_NAME_PATTERN.test(value)) {
        return 'Use letters, digits, ".", "_" or "-".';
      }
      if (existing.has(value)) {
        return 'An account with that name exists already.';
      }
      return undefined;
    },
  });
  if (!name) {
    return undefined;
  }
  fs.mkdirSync(accountDir(name), { recursive: true });
  return name;
}

function deactivate() {}

module.exports = { activate, deactivate };
