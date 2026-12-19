# Mori

A deck for managing Claude Code agents running across multiple Git repositories and multiple worktrees.

There are two ways to start Claude Code, and **both keep using your subscription** (no API key involved):

- **Terminal (term view)**: launched in interactive mode on a PTY (a real terminal) — the usual TUI.
- **Chat (chat view)**: launched through the Claude Agent SDK and driven from a structured chat UI of our own
  (streaming output, tool cards, permission dialogs).
  Authentication is left entirely to your own `claude /login` (subscription OAuth); the deck never touches your credentials.
  If `ANTHROPIC_API_KEY` is set, the SDK prefers it and **you get billed per token**, so the server warns about it at startup.

## Architecture

- **Server** (`server/`): Node.js + Express + ws + node-pty
  - Git operations run the `git` CLI (parsing porcelain output). The processes are started from a worker thread, at
    most six at a time — see the Notes below.
  - Terminals are created with node-pty and relayed over WebSocket (`/ws/term?id=`).
  - Chat sessions are created with the Claude Agent SDK (`server/agentSession.ts`) and relayed over WebSocket
    (`/ws/agent?id=`) as structured events (text deltas, tool_use, permission requests). Status comes straight from
    the SDK message stream — no heuristics needed. Permission prompts are resolved by forwarding `canUseTool` to the
    client's permission dialog.
  - Agent status is detected two ways (hooks win; heuristics are the fallback):
    - **Claude Code hooks**: launching via "✦ Start Claude" injects `claude --settings ~/.mori/hook-settings.json`.
      Each hook event (SessionStart / UserPromptSubmit / PreToolUse / PostToolUse / Notification / Stop / SessionEnd)
      is forwarded by `~/.mori/deck-hook.mjs` to `POST /api/agent-events`. Accurate and immediate, with no
      dependence on TUI wording. (The session is identified by the PTY environment variables `MORI_PORT` /
      `MORI_TERM`. Your own hook settings are merged in and keep working.)
    - **TUI heuristics** (fallback for a `claude` you started yourself): PTY output is watched with ANSI stripped.
      - `esc to interrupt` / spinner glyphs → **busy**
      - a permission prompt such as `❯ 1.` → **waiting**
      - spinner quiet for 3 seconds → **idle**
  - Status changes for every session are pushed to clients over WebSocket (`/ws/events`).
- **Client** (`client/`): Vite + React + xterm.js + Zustand
- Settings are stored in `~/.mori/config.json` (the list of registered repositories).
- Works on Windows / macOS / Linux (the shell is chosen automatically: PowerShell or `$SHELL`).

## Features

- Register repositories and view them as a deck (branch, change count, and agent status for every worktree).
- Add Git worktrees (new or existing branch) and remove them — the default path is `../<repo>.worktrees/<branch>`.
  The "Layout" dropdown in the Add worktree dialog switches that default to `../<repo>=<branch>` (the **ghq** layout,
  where worktrees sit next to the repository inside `<ghq root>/<host>/<user>/`). The choice is remembered in
  `~/.mori/config.json`; the default is unchanged, so nothing moves unless you pick it.
- **Workspaces of tiles, one worktree per tile**: the main area is a VS Code-style tile layout (split, drag to resize,
  drag to rearrange) in which **each tile belongs to a worktree** — its header shows the repository and branch — so
  several worktrees sit side by side. Clicking a worktree in the sidebar adds a tile for it (or focuses the one already
  there); dragging it onto a tile drops a new tile at that edge. Splitting a tile gives a second tile of the same
  worktree.
  - **Several workspaces**: the tabs at the left of the header switch between arrangements (add, rename with a
    double-click, close). A workspace in the background keeps its terminals, editors and chats exactly as you left
    them, and everything is restored on reload.
- **Each tile has two levels of tabs**: the icons on its left switch between Files / Git / Terminal / Agent, and state
  survives switching.
  - **Files**: a file tree (react-arborist + VS Code codicons) plus a Monaco editor with a tab per open file (Ctrl+S to save).
    Optional **language server** support (completion, hover, go to definition across files) for TypeScript/JavaScript and
    C# — see the Notes below.
  - **Git**: a three-pane layout — the workspace sidebar and the Staged | Changes lists are always visible, and only the
    side-by-side diff of the file you select opens as a tab.
  - **Terminal**: tabs for the terminals the tile owns (each tab shows an agent status dot). You can split into another
    tile to place terminals side by side.
  - **Right and bottom panes**: every tile has its own right and bottom pane, toggled from the tile header — the right
    one spans the tile's full height, the bottom one sits under the view. Drag any terminal, agent, or file tab into a
    pane to pin it there: it stays on screen while the tile switches between Files, Git, and the other views. One tab
    strip mixes all kinds and can be split like any other. Closing a pane only hides it: its terminals, chats, and
    unsaved edits stay alive.
  - **Previous sessions**: the history button in a pane's tab strip (an empty pane shows the same list) lists the
    Claude Code conversations of that worktree, newest first — whether they were started in a terminal, in the agent
    chat, in the VS Code extension or in a plain shell, because all of them keep their record in the same place. Each
    row offers **CLI** (continue in Claude Code in a terminal, `claude --resume`) and **Agent** (continue in the chat,
    with the exchange so far shown), so a conversation can move from one form to the other. A conversation that is
    open in a tab cannot be opened a second time — two writers would fork it — and its row takes you to that tab
    instead: quit Claude there (or close the tab) first.
- **Open in editor**: opens the worktree in your native VS Code, so your real settings, keybindings, and extensions all
  apply. Override the command with `MORI_EDITOR_CMD` (for VSCodium, Cursor, and so on). The button is hidden when
  no editor is found.
- Git tab: a Sourcetree-like layout — a left sidebar (file status / history / branches / remotes / stashes) plus the main view.
- Side-by-side diffs with the Monaco DiffEditor, stage/unstage (one file or all), discarding changes, and commits (amend supported).
- Fetch / pull / push (pushing adds `-u origin` automatically when no upstream is set).
- Branches tab: list (local and remote), create, switch, delete, and merge (with an abort button during conflicts).
- Stashes (save / apply / pop / drop, including untracked files).
- A Sourcetree-like commit graph (the DAG of all branches drawn in lanes, branch and tag label chips, an `--all` toggle).
- Commit details (the list of changed files plus a diff per file; merge commits diff against their first parent).
- Terminals per worktree (as many as you like) and a "✦ Start Claude" button.
- Live agent status (busy / waiting / idle / shell / not started).
- Notifications: a desktop notification and a chime the moment an agent starts **waiting** or **finishes**.
  The tab title also carries a badge with the waiting count, so you notice it while working in another tab.
- Attention queue: the bell 🔔 in the top bar lists waiting and idle agents with how long they have been that way;
  click one to jump to its worktree. Notifications and sound are toggled from here too.

## Usage

### Desktop app (Windows)

Download `Mori-Setup-<version>.exe` from the [latest release](https://github.com/rabitarochan/prontella/releases/latest) and run it.

- The installer is not code-signed yet, so SmartScreen warns on the first install: choose "More info" → "Run anyway".
- Closing the window keeps Mori running in the tray; quit from the tray menu.
- New versions download in the background and are applied from the tray menu (「再起動して … に更新」) or when you quit.
  Applying an update restarts the server; your terminals reopen afterwards (see below).
- Stable versions come out once a week. To also get development builds (every change merged into `main`, as
  `x.y.0-beta.N` pre-releases), add `"updateChannel": "beta"` to `~/.mori/config.json`. Mori reads it at each update
  check (at startup and every 4 hours). Remove it to go back: you stay on your beta until a newer stable version
  comes out, since Mori never downgrades.

### Run with npx (published build)

```sh
npx mori-ade        # start the server and open a browser
npx mori-ade --port 4000 --no-open
```

- Requires Node.js 24+ and git. node-pty ships prebuilt binaries for Windows and macOS, so no build tools are needed
  (only Linux needs gcc and friends).
- Terminal sessions survive closing the browser, as long as the server keeps running.
- When the server restarts (an update, a crash, or quitting and starting again), terminals reopen where they were: in the
  tile, the right pane or the bottom pane. A terminal that was running Claude Code resumes the same conversation. Any
  other terminal opens a new shell in the folder it was last in, and if a command was still running, it is typed at
  the prompt without being run: press Enter to run it again (PowerShell only). The previous output is not kept. Agent
  (chat) tabs do not reopen: resume them from the list of past sessions.
- The server listens on `127.0.0.1:3711`. To use another port every time, set `"port": 4000` in
  `~/.mori/config.json` (`--port` and the `PORT` environment variable take precedence). The desktop app
  reads the same setting. If the port is taken, mori stops with a message instead of starting.
- mori has no login, so it refuses requests that a web page on another site makes from your browser (it checks the
  `Origin` and `Host` headers). Opening mori by IP address works as before. If you open it by a host name other than
  `localhost` (for example a Tailscale name), add that name to `"allowedHosts": ["mypc.example.ts.net"]` in
  `~/.mori/config.json` and restart.

### Controlling a running mori from the command line

Inside a mori terminal, `mori` is already on `PATH` on Windows, in the desktop app too, and it knows which mori to
talk to. Elsewhere, run `mori` from the npm package (`--port` if it is not 3711).

```sh
mori ls                          # sessions; * marks the terminal you are in
id=$(mori run ../feature-x claude)   # open a terminal in that folder, start Claude, wait until it is ready
mori send $id "run the tests and fix what fails"
mori wait $id --timeout 600      # until it stops working and its output is quiet for 2 s; prints the status
mori read $id --lines 40         # the screen as plain text
mori kill $id
```

`send` types into an idle Claude or a plain shell only (a busy or waiting Claude gets an error); without text it
reads stdin. `wait` prints `idle`, `waiting` (a permission prompt is open), `shell`, or `exited`.

A Claude Code that may run `mori run` / `mori send` can have another terminal run any command, and its own permission
settings never see that command. Do not auto-allow these two.

### From the repository

```sh
npm install

# development (server on :3711 with Vite in middleware mode — same origin, and so the
# same browser-side settings, as `npm start`)
npm run dev          # http://localhost:3711

# production-like (build, then start through the launcher)
npm run build
npm start            # = node bin/mori.js
```

### Publishing to npm

```sh
npm login
npm publish          # prepublishOnly builds for you
```

### Releasing the desktop app

Two channels ship from `main` ([ADR 0002](docs/adr/0002-release-channels.md)):

- **Beta**: every push to `main` builds `<next minor>.0-beta.<run number>` and publishes it as a pre-release.
  Only apps with `"updateChannel": "beta"` receive it, so pushing `main` releases a beta.
- **Stable**, once a week:
  1. On a clean `main`, run `npm version minor`. It bumps `package.json` and `package-lock.json`, commits
     `chore(release): v<version>` (the message comes from `.npmrc`; the beta build skips that commit), and tags
     `v<version>`.
  2. `git push origin main --follow-tags`
  3. The `release` workflow builds the Windows installer and uploads it, with `latest.yml`, to a **draft** release.
  4. Replace the draft's notes with user-facing notes, check it, and publish it. Installed apps see the update
     only once it is published.
- **Hotfix** to the current stable version: `git switch -c hotfix/<version> v<stable>`, commit the fix,
  `npm version patch`, `git push origin v<new version>`, then merge the branch into `main`.

The notes come from the commit log alone, so write commit messages for the people using Mori too: say what changes
for them, and mark changes that need them to act with `!` and a `BREAKING CHANGE:` footer.

To build the installer locally without publishing: `npm run desktop:dist` (output in `release/`).

Register a repository path with the "+" in the sidebar and cards appear on the deck.
Open a worktree and hit "✦ Start Claude" to launch Claude Code with that directory as the working directory.

## Notes

- The server listens on `127.0.0.1` only. It writes files and owns PTYs, so do not expose it.
- Terminals and chat sessions run in **the same environment you would get from a freshly opened terminal**, not in the
  environment of the shell that started the deck (on Windows it is rebuilt from the Machine and User environment
  variables; on macOS/Linux it is read from a login shell). This way the deck behaves the same no matter which terminal
  you start it from, and the deck's own variables such as `NODE_ENV` or `PORT` never leak in. To pass a variable to
  terminals, set it as an OS user environment variable rather than exporting it in your shell.
- On Windows the terminal is `pwsh` (PowerShell 7 or later) when available, otherwise `powershell.exe`
  (Windows PowerShell 5.1). The PSReadLine bundled with 5.1 is 2.0.0 and has no Predictive IntelliSense, which is why
  the default leans toward PowerShell 7. To pick one explicitly, set `MORI_SHELL` to a command name or an absolute
  path (for example `MORI_SHELL=powershell.exe`). If it cannot be found, the deck warns and falls back to the default.
- On Windows the terminal uses **the newer ConPTY that ships with node-pty** (the Windows Terminal 1.23 line) rather than
  the one bundled with the OS. The OS version is the older generation that renders a child's VT into a screen buffer and
  then re-renders it; the newer one passes VT straight through. Measured, scrolling a large amount of output is about
  1.5x faster and time-to-first-byte is 5-7x shorter (reproduce it with `node scripts/bench/conpty-ab.mjs`). If anything
  breaks, `MORI_CONPTY_DLL=0` goes back to the OS ConPTY. If loading fails, the deck warns and falls back automatically.
- **git never runs on the server's main thread, and the repository list only re-runs git for what changed.** Starting
  a process blocks the thread that starts it, and on Windows the more processes are starting at once the longer each
  start takes: refreshing 17 repositories / 22 worktrees (about 40 `git` processes) used to freeze the whole server —
  terminals included — for seconds at a time. Now a worker thread starts them, six at a time, and operations you are
  waiting for (a commit, a diff) go ahead of the background refresh. On top of that, `GET /api/repos` keeps each
  repository's worktree list and status and recomputes a repository only when its working tree or `.git` changed (a
  recursive file watch), when a non-GET request went through the server, or after 45–75 seconds as a safety net.
  The file watch is **Windows only** for now: the rule that tells a real change from the events `git status` itself
  causes was measured on Windows, so on macOS and Linux every poll still re-runs git (off the main thread).
  `MORI_REPOS_TRACE=1` logs which repository was recomputed and why; `node scripts/bench/repos-bench.mjs --label x`
  measures all of this against your registered repositories (read-only) on an isolated server.
- **Metrics are off by default and never leave your machine.** Performance metrics can be collected in two tiers:
  `anon` (no paths, repository or branch names, session titles, prompts, or user/host names; every string must match a
  closed vocabulary or the record is dropped) and `dev` (verbose, for working on Mori itself). Turn `anon` on from
  the command palette ("Diagnostics: enable anonymous metrics"), or set `MORI_METRICS=anon|dev|off` (the variable
  locks the setting). Records are JSONL under `~/.mori/metrics/<tier>/`, capped at 20 MB (anon) / 200 MB (dev).
  `node scripts/metrics/summarize.mjs --tier dev` renders a Markdown report (slow operations, memory trend, hangs,
  wasted work); "Diagnostics: download anonymous metrics bundle" (or `node scripts/metrics/export.mjs`) produces a
  gzip you can attach to a bug report. In the `dev` tier, `POST /api/metrics/heap-snapshot` writes a V8 heap snapshot.
- **The ghq worktree layout is Mori's own convention, not ghq's.** ghq has no worktree command (`get / list /
  rm / root / create / migrate` only), so the deck just places the worktree next to the repository — no ghq process is
  run and ghq does not have to be installed. Two consequences: remove such a worktree from the deck (which runs
  `git worktree remove`) rather than with `ghq rm`, because deleting the directory alone leaves a stale
  `.git/worktrees/<name>` entry behind that needs `git worktree prune`; `ghq migrate` is safe, it repairs worktree
  back-pointers itself.
- **Language servers (LSP).** The editor can talk to a real language server instead of Monaco's built-in TypeScript
  worker (which only sees the open tabs, so completion and go-to-definition across files do not work). Language servers
  are detected, never bundled, and run in the worktree with the same environment as the terminals.
  - **TypeScript/JavaScript** is on by default (`"lsp": { "typescript": { "mode": "lsp" | "builtin" } }` in `config.json`).
    The status bar item **"LSP" → "Use built-in TypeScript (reload)"** switches back to Monaco's worker (and
    **"TS: built-in" → "Use the language server (reload)"** switches forward again). The server is resolved in this order: the worktree's TypeScript 7 (`tsc --lsp`, Go-based; the workspace's own
    version), the worktree's `typescript-language-server` when a `tsserver.js` exists, `lsp.typescript.command` in
    `config.json`, a global `typescript-language-server` on `PATH`, then mori's own bundled TypeScript 7 (present when
    running from a source checkout). Found nothing → the status bar says "not found".
  - **C#** is on by default (`"lsp": { "csharp": { "mode": "lsp" | "off" } }`) and uses the official Roslyn language server
    (`Microsoft.CodeAnalysis.LanguageServer`): `lsp.csharp.command`, the VS Code C# extension's bundled copy
    (`~/.vscode/extensions/ms-dotnettools.csharp-*/.roslyn/`), `roslyn-language-server` on `PATH`, or `~/.dotnet/tools`
    (`dotnet tool install -g roslyn-language-server`). It needs a .NET 10 runtime and a restored solution
    (`dotnet restore`). The server is spawned with the OS-level environment (not your shell profile), so if .NET is only
    on `PATH` via a version manager such as mise, set `"lsp": { "csharp": { "dotnetRoot": "<dir containing dotnet>" } }`
    — it is passed as `DOTNET_ROOT` and prepended to `PATH` (both are needed: the app host and the project loader). One server process is started per nearest `.sln` (walking up from the file), so a repository with
    several solutions gets one process each; the first load of a solution takes seconds to tens of seconds (the status
    bar shows "starting"), and the first completion in a freshly opened solution waits a few seconds more.
  - Files created, changed or deleted outside the editor (a terminal, an agent, `git checkout`) are reported to the
    server (`workspace/didChangeWatchedFiles`, driven by the globs the server registers), so new modules show up in
    completion without a restart. Ctrl+P with a `#` prefix searches workspace symbols (`workspace/symbol`) across the
    servers of that worktree.
  - Up to 4 server processes are kept; idle ones are stopped after 5 minutes. The status bar item's menu restarts a
    server. The bridge exposes only completion, hover, and definition; the client never sees absolute paths (URIs are
    rewritten to an opaque per-repository token). `MORI_LSP_TRACE=1` logs the wire traffic (methods and ids) for
    debugging. Measurements and the design decisions behind all this are in `scripts/lsp-spike/RESULTS.md` and
    `docs/lsp-mvp-plan.md`.
- `scripts/ws-debug.mjs` is a helper for debugging terminal output and status detection.
- `scripts/term-size-probe.js` collects diagnostics when a terminal renders smaller than its frame (paste it into the
  browser console; it only reads).
- A `claude` started any other way (typed into a terminal, say) has no hooks, so it is detected by TUI wording heuristics
  alone. If a wording change hurts accuracy, adjust `BUSY_RE` / `PROMPT_RE` in `server/pty.ts`. To get hook-based
  detection for a manual launch, start it with `claude --settings ~/.mori/hook-settings.json`.
- Desktop notifications need to be allowed once, from the bell 🔔 dropdown (the browser asks for permission).
