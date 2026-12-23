# Claude Code: Account per Window

A companion to the official Claude Code extension (`anthropic.claude-code`). It doesn't replace that extension. It lets each VS Code window use its own Claude account and shows the signed-in account in the status bar.

## Why VS Code profiles don't help

Claude Code keeps its sign-in in a config directory: `~/.claude`, plus `~/.claude.json` and a macOS Keychain entry. Every VS Code profile and every window share that directory. Claude Code reads `CLAUDE_CONFIG_DIR` to use another directory, and the Keychain entry is keyed by that directory too. The extension's own `claudeCode.environmentVariables` setting is machine-scoped, so it can't differ per window.

## How it works

Each VS Code window runs its own extension host process. This extension activates at startup (`*`), before Claude Code, which waits for `onStartupFinished`. It sets `CLAUDE_CONFIG_DIR` in that process to the account chosen for the window. It also sets the variable for the window's integrated terminals, so `claude` in a terminal uses the same account.

- Accounts are folders under `~/.claude-accounts/<name>`. **Default** means no override (`~/.claude`).
- The choice is remembered per folder or workspace (VS Code workspace state). Nothing is written into the repository.
- The status bar (bottom right) shows the email address signed in for this window. Click it to switch.
- Next to the address it shows a bar for the 5-hour and weekly limits, filled by how much is **used** (as in `/usage`), with the percentage and the time until reset, e.g. `5h █░░░░░░░ 7% (1h 14m)`. Hover for larger bars (orange from 75%), reset dates, any per-model limits, and how old the figures are.
- The extension fetches the figures for this window's account from `api.anthropic.com/api/oauth/usage` at startup, every 5 minutes, and when you focus the window. To do that it reads the account's login token from the macOS Keychain. It only reads it: it never refreshes, stores or logs it, and sends it nowhere else.
- If a fetch fails (say the token has expired because Claude Code hasn't run for a while), it falls back to the figures Claude Code cached in its config file, and the tooltip says why. The endpoint is undocumented and may change.
- Switching needs a window reload, because Claude Code reads the directory once at startup.

Each account has its own settings, MCP servers, history and sessions. Copy `~/.claude/settings.json`, `CLAUDE.md`, `skills/` and similar files into an account's folder if you want them there too. Sessions started under one account aren't listed under another.

## Use

1. Run **Claude: Switch Account for This Window**, or click the status bar item.
2. Choose **Add account…** and enter a name, such as `work`. Then reload the window.
3. Open the Claude Code panel. It asks you to sign in, and that login stays with this account.

To remove an account, choose **Delete account…** in the same list. After you confirm, its folder (settings and session history included) moves to the Trash and its saved login is removed. **Default** and the account this window is running on can't be deleted. Switch or close other windows using the account first, as a running Claude session would write the folder again.

## Remote Control

**Remote off / Remote on**, next to the account in the status bar, controls whether new Claude sessions can be started in this window's folder from claude.ai/code or the Claude mobile app (**Code** tab, then this computer under **Devices**). Sign in there with the same account.

- Turning it on runs `claude remote-control` in a terminal called **Claude Remote Control**. The first time, answer its question there. The terminal also shows the connection status, and a QR code when you press space.
- Sessions work directly in the open folder, so two at once can overwrite each other's edits. Press `w` in the terminal to give each new one its own git worktree.
- It runs only while the window is open and the computer is awake. If it was on when the window closed, it starts again when you reopen the folder with the same account.
- Turning it off, or closing its terminal, stops the sessions that were started remotely.
- "Remote on" means the server is running. Look in the terminal to check it has connected.

If `claudeCode.environmentVariables` sets `CLAUDE_CONFIG_DIR`, that setting overrides this extension, and the extension warns you.

## Build and install

```bash
npm install
npm run install-local   # packages the .vsix and installs it into VS Code
```
