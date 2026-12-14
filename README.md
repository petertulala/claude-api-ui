# claude-api-ui

A small local web UI for [Claude Code](https://code.claude.com) in headless mode (`claude -p`),
billed to your **Anthropic API key** (Console credits) instead of a Claude subscription.

It gives you a chat window in the browser that streams Claude's answers, tool calls and
results live, resumes earlier sessions, and shows what each prompt cost. It has no
dependencies: one Node.js script and one HTML page.

![claude-api-ui: sessions of several projects in the left panel, and a streamed answer fixing a failing test, with tool calls and the cost of the prompt](https://raw.githubusercontent.com/petertulala/claude-api-ui/main/docs/screenshot.png)

> Unofficial community project, not affiliated with or endorsed by Anthropic. Claude and
> Claude Code are trademarks of Anthropic, PBC.

## Requirements

- **Node.js 18+**
- **Claude Code** installed with `claude` on your `PATH`, or set `CLAUDE_BIN=/path/to/claude`.
- An **Anthropic API key** from the [Claude Console](https://platform.claude.com).
- macOS or Linux. Windows is untested.

## Install

```sh
npm install -g claude-api-ui
```

Or run it without installing: `npx claude-api-ui`.

From source:

```sh
git clone https://github.com/petertulala/claude-api-ui.git
cd claude-api-ui
npm link          # puts `claude-api-ui` on your PATH; or run `node cli.js`
```

## Set your API key

The app looks for `ANTHROPIC_API_KEY` in these places, in order:

1. The environment: `export ANTHROPIC_API_KEY=sk-ant-...`
2. The `env` section of `~/.claude/settings.json`, which Claude Code applies itself:
   ```json
   { "env": { "ANTHROPIC_API_KEY": "sk-ant-..." } }
   ```
3. A key file:
   ```sh
   mkdir -p ~/.config/claude-api-ui
   printf '%s' 'sk-ant-...' > ~/.config/claude-api-ui/api_key
   chmod 600 ~/.config/claude-api-ui/api_key
   ```

An `apiKeyHelper` in `~/.claude/settings.json` is accepted too.

## Run

Run it from the project directory you want Claude to work in:

```sh
cd ~/path/to/your/project
claude-api-ui
```

It prints a URL like `http://127.0.0.1:8765/?t=<token>` and opens it in your browser.

| Option         | Meaning                                                  |
| -------------- | -------------------------------------------------------- |
| `--cwd DIR`    | Default working directory (default: current directory)   |
| `--port N`     | Port to listen on (default 8765, or the next free port)  |
| `--no-browser` | Don't open the browser, just print the URL               |
| `--version`    | Print the version                                        |

You can start it from inside a Claude Code session, too (a terminal in Claude Code, the desktop
app's Code tab, an agent's shell). Such a shell carries that session's own variables, such as
its organization ID and API endpoint. Passed on to `claude -p`, they bill the session's
organization instead of your key's, and every prompt fails with "Credit balance is too low" even
though the key has credit. So when the app detects such a session (`CLAUDECODE` or
`CLAUDE_CODE_ENTRYPOINT` is set), it doesn't pass on any `CLAUDE*` or `ANTHROPIC_*` variable
except `ANTHROPIC_API_KEY`, and says so at startup. Claude still applies the `env` section of
`~/.claude/settings.json` itself.

## Using it

Each prompt runs:

    claude -p --output-format stream-json --verbose --include-partial-messages \
           --input-format stream-json \
           [--resume <session-id>] [--model …] [--effort …] [--permission-mode …] \
           [--allowedTools …] [--max-budget-usd …] --permission-prompt-tool stdio [extra args]

with the prompt written to stdin as a stream-json user message (see Steering). The command is
shown with **show raw events** (Settings).

The app works like the Claude app: sessions in a sidebar, a folder chosen per session, and
mode and model next to the prompt box. Several sessions can run at once.

**Keys:** Enter sends · Shift+Enter adds a newline · Esc interrupts Claude (press again to stop
the run and everything it started, background tasks included) · Cmd/Ctrl+K starts a new session.

Under the prompt box:

- **📁 folder:** where Claude works. A new session starts in the folder you used last; click to
  pick a recent folder, **Choose folder…** (the macOS folder dialog) or **Type a path…**. Once
  the session has started, the folder is fixed and shown only.
- **Mode:** Ask before acting, Accept edits, Plan mode, Auto, Bypass permissions (or what your
  Claude settings say). Changing it while Claude works applies at once.
- **Model** and **effort.** A model change also applies to a running Claude.

### Sessions

- The first prompt starts a new session. Each later prompt resumes that session by ID
  (`--resume`), so other Claude sessions in the same directory don't interfere.
- The **sessions panel** on the left lists the sessions Claude Code has stored
  (`~/.claude/projects/`), grouped by folder. That includes sessions started in a terminal or
  in other Claude Code apps. The current folder comes first, then your other folders, most
  recently used first. Click a session to show its history and continue it. Folders that no
  longer exist are left out. **☰** in the top bar hides or shows the panel.
- **Switch any time.** A session keeps running while you look at another one. Opening it again
  replays the run so far and follows it live, questions still waiting for you included.
- **Titles:** sessions show their title, as in the Claude app. A new session gets one from
  `claude` after the first prompt (the SDK's `generate_session_title`, saved in the session as
  an `ai-title` record; a small extra model call). A session that has none yet gets one the next
  time you continue it. A rename made in the Claude app (`custom-title.json`) wins. Without a
  title, the first prompt is shown. The title is also in the top bar and the browser tab.
- **Status dots,** as in the Claude app: a pulsing dot while Claude works, a hollow one while it
  waits for background tasks, **orange** when it needs you (it waits for an approval or an
  answer, or ended with a question or an error), **blue** when it finished. After a run ends,
  blue and orange stay until you open the session. The browser tab's title counts the sessions
  waiting for you, e.g. "(2) …". The dots cover runs from every browser tab of the app; a run you
  interrupted or stopped gets none.
- **Sub-sessions:** subagents a session started (the Agent tool) are listed under it; **▸ N**
  shows them, with their task, type and age, and a pulsing dot while one is still running.
  Click one to read its transcript. It's read-only: a subagent can't be continued by itself,
  only through its session.
- **+** next to a folder in the panel starts a new session there.
- Settings: **--continue when new** uses `--continue` for the first prompt;
  **fork on resume** adds `--fork-session`.

### Cowork spaces (macOS)

If you use Cowork in the Claude desktop app, its **spaces** also appear in the sessions panel,
marked **Cowork**, with the folders linked to them. Work in a space's folder then runs in Claude
Code on your API key, instead of the subscription Cowork uses.

- **Memory comes along.** On the first prompt in a space's folder, the app copies the space's
  memory notes into Claude Code's memory for that folder (`~/.claude/projects/<folder>/memory/`),
  which Claude Code loads at the start of every session. **↻** next to a space copies new or
  changed notes again. The `MEMORY.md` index is merged, so notes Claude Code added itself stay.
- **Conversations stay in the Claude app.** Cowork keeps them in your claude.ai account, and they
  run on the subscription, so they can't be opened or continued here.
- The app only reads the Claude app's data (`~/Library/Application Support/Claude/`); it never
  changes it.

### Billing and cost

- The **auth** badge shows the `apiKeySource` Claude reports when each run starts. Green
  `ANTHROPIC_API_KEY` means the run is billed to your API key.
- **Require API key** (Settings, on by default) refuses to start without a key and stops any run
  that would be billed some other way, such as a logged-in subscription.
- **Max $/prompt** maps to `--max-budget-usd`.
- Each answer shows the cost of that prompt alone, with the session total in brackets.
  `total_cost_usd` is a running total. When `claude` resumes a session, it starts from the
  cost saved in that session's file (its last `cost-state` record), and a run with steering
  reports one result per turn. The server reads the saved cost before each run and counts only
  the increase since the previous total.
- With an API key, the app runs `claude` with `disableClaudeAiConnectors`. claude.ai
  connectors can't load with an API key anyway, and this removes the notice saying so that
  `claude` would otherwise print on every prompt.
- The **spent** badge adds up the cost of the prompts run in the current browser tab. It is not
  your account balance; the API doesn't expose that, so **balance ↗** links to the Console
  billing page.

### Permissions

When Claude wants to use a tool that needs your approval, the chat shows a card, as in the
Claude app: what it wants to run (the command, the file and the edit), and **Allow**, **Always
allow** (remembers the rule Claude Code suggests, e.g. `Bash(git push:*)`, in the project's
`.claude/settings.local.json`) or **Deny**. Or type what Claude should do instead and press
Enter. Claude waits until you answer, and the session's dot is orange meanwhile.

The same way, Claude can ask you **questions** (its AskUserQuestion tool): a card with the
question and its options; one click answers a single-choice question, multiple choice has
**Submit**, and **Other** takes your own words. In **Plan mode**, Claude's plan comes as a card
with **Yes, and accept edits**, **Yes, ask before edits** or **No, keep planning** (or type what
to change).

How: the app runs `claude` with `--permission-prompt-tool stdio`, so `claude` sends each such
request to the app (a `can_use_tool` control request) and waits for its answer. **Allowed
tools** (Settings) pre-approves tools, e.g. `Bash(git *) Edit`.

### Images

Paste an image into the prompt box with **Cmd+V / Ctrl+V**, or drop image files on it. Each
one shows as a thumbnail with a × to remove it. If the clipboard also holds text (e.g. cells
copied from a spreadsheet), the text is pasted instead. Images whose longer side exceeds
1568 px are scaled down first; the API would shrink them anyway, and smaller images cost fewer
input tokens. PNG, JPEG, GIF and WebP are accepted, up to 20 per prompt.

Images go into the user message as image blocks. Images in a resumed session's history are
shown too.

### Steering

You can type while Claude is working, as in interactive Claude Code. Enter writes the message
into the running `claude`, and the chat marks it "sent while Claude was working".

How it works: every prompt is sent as a stream-json user message (`--input-format stream-json`),
and `claude`'s stdin stays open while Claude has work, so further messages can be written into
it. Closing stdin is what lets `claude -p` exit, so the server closes it only when Claude is idle
**and** no background task is left. It learns both from `claude` itself
(`CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1`: `session_state_changed` running/idle, and
`background_tasks_changed` with the tasks still running). Anything already written is still
handled before `claude` exits.

- **Background tasks:** shells started with `run_in_background` and background agents keep the
  run going after Claude's answer; when one ends, Claude gets its result and continues. The app
  waits for them without a time limit (`CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0`; by default
  `claude -p` stops them 10 minutes after the last turn). Meanwhile the status line says what
  it's waiting for, and a message you type goes to Claude right away. Esc interrupts Claude's
  turn and leaves the tasks running; Esc again stops the run and its tasks.
- **Too late for the turn:** a message sent in the moment `claude` is already shutting down is
  queued by the server and sent as the session's next prompt as soon as the run ends, also if
  you have switched to another session meanwhile.
- **Stopped (Esc twice):** queued messages are not run; they go back into the prompt box.

### Browser

**Browser** (Settings) gives Claude a web browser. The chosen browser's tools are
pre-allowed, because `-p` can't ask for approval.

| Option | What Claude uses | Your logins | Billing |
| ------ | ---------------- | ----------- | ------- |
| **Your Chrome (Playwright extension)** | your running Chrome, in new tabs | yes | API key |
| **Your Brave (Playwright extension)** | your running Brave, in new tabs | yes | API key |
| **Playwright MCP** (visible / headless) | a separate browser with its own profile, kept while the app runs | no | API key |
| **Claude in Chrome** | your Chrome, via the Claude in Chrome extension | yes | claude.ai account only (see below) |

#### Use your own browser (Chrome or Brave)

This lets Claude open pages in your everyday browser, with your profile and logins. It uses
[Playwright MCP](https://github.com/microsoft/playwright-mcp) in extension mode
(`@playwright/mcp --extension`), started with `npx`. One-time setup:

1. **Install the Playwright extension** from the
   [Chrome Web Store](https://chromewebstore.google.com/detail/playwright-extension/mmlmfjhmonkocbjadbfplnigmagldckm).
   Install it in the browser and profile you want Claude to use; it works in Brave too.
2. **Save the extension token,** so you don't have to approve every connection. Click the
   extension's icon and copy the value of `PLAYWRIGHT_MCP_EXTENSION_TOKEN`. Then add it to the
   `env` section of `~/.claude/settings.json`; `claude` passes it on to Playwright:
   ```json
   { "env": { "PLAYWRIGHT_MCP_EXTENSION_TOKEN": "…" } }
   ```
   Don't put it in **Extra args**, which is shown in the command line above each answer.
3. **macOS: allow access to browser data.** Playwright reads your browser's profile folder to
   find the extension, and macOS blocks that for Terminal apps by default (`Operation not
   permitted`, or "Playwright Extension not found"). Open **System Settings → Privacy &
   Security → Full Disk Access**, turn on the terminal app you start `claude-api-ui` from, then
   quit and reopen it. Full Disk Access is broad, so turn it off again if you stop using this.
4. **Restart `claude-api-ui`** and choose **Settings → Browser → Your Chrome** or **Your Brave**.
   It must match the browser where you installed the extension.
5. **Pick the profile** under **Settings → Profile**: the list shows the browser's profiles
   and which have the extension. The choice is remembered per folder, so each project can use
   its own profile (and logins). Claude's tabs open in that profile's window. If the chosen
   profile lacks the extension, the prompt is refused with a message saying so, instead of
   Playwright timing out ("Playwright CRX" is a different extension and doesn't work).

Then keep that browser open and ask, for example, "Open https://example.com in a new tab
and tell me the title." The first time, the extension opens its **Welcome** tab to connect.
With the token saved it connects without asking, and you can close that tab. Without the
token, click the button on the Welcome page to allow the connection; until you do, Claude's
browser calls wait.

**Several profiles:** the extension makes its own token in each profile. Save the tokens of
other profiles in `~/.config/claude-api-ui/extension-tokens.json` (keys `chrome/<folder>` or
`brave/<folder>`, e.g. `"brave/Profile 2": "…"`; `chmod 600` it). A profile without an entry
uses `PLAYWRIGHT_MCP_EXTENSION_TOKEN`.

Each **chat session gets its own Playwright MCP server**
(`@playwright/mcp --port … --extension --profile-dir-name …`), started on its first prompt with
the browser on. Each `claude` run of that session connects to it over local HTTP instead of
starting its own.

- **Own tabs:** each session's tabs are in their own tab group, titled after the folder and
  session (`myproject · 1a2b3c4d`). Sessions running at the same time don't drive each other's
  tabs. (With one shared server they did: it has one "current tab" for everybody.)
- **Only when used:** the server opens the browser connection on the first browser tool call.
  Prompts that don't use the browser leave your browser alone.
- **Kept open:** Playwright closes the browser connection when its last client disconnects,
  which would otherwise happen whenever a prompt finishes. So once Claude has used the browser
  in a run, the app joins that connection as an idle client of its own and keeps it open, and
  the Welcome tab appears once, not per prompt. If the browser goes away (for example, you quit
  it), the next prompt that uses it reconnects.
- **Idle sessions:** a session's server stops after 30 minutes without prompts, and all of them
  stop when you quit `claude-api-ui`. The tabs stay open; their group turns grey. With a token,
  the session's next server takes that group back (`--resume-session`), so Claude continues
  with the same tabs.
- **Server gone mid-prompt:** `claude` doesn't reconnect to an MCP server within a run, so if
  the server stops, the chat says so; the next prompt starts a new one.
- **Settings:** the app passes the `env` of `~/.claude/settings.json` (such as the extension
  token) to the servers, without your Anthropic key.

The separate-browser options (**Playwright MCP** visible / headless) keep one server each,
shared by all sessions: they launch a browser on a fixed profile folder, which two servers
can't share.

Brave: Playwright officially supports only Chrome and Edge. The Brave option points Playwright
at the Brave binary (`--executable-path`) and Brave's profile folder, and it works with Brave on
macOS.

#### Claude in Chrome

**Claude in Chrome** passes `--chrome`, so Claude Code uses its own Claude in Chrome extension.
Claude Code enables it only for sessions on a claude.ai account, not for runs billed to an API
key, so it doesn't load in this app with an API key. The app then stops the run at startup.
Otherwise Claude would fall back to shell commands such as `open -na "Google Chrome"`, which can
open a second Chrome with an empty profile. Use **Your Chrome** instead.

#### Notes

- Page snapshots are saved in `.playwright-mcp/` in the working directory, and they contain
  page content. Add `.playwright-mcp/` to your projects' `.gitignore`.
- Screenshots and page snapshots count as input tokens, so browser-heavy prompts cost more.
  Use **Max $/prompt** to cap them.
- Claude acts in your real, logged-in browser. Only point it at sites and tasks you'd be happy
  for it to act on as you.

### Other settings

Model, effort, a raw-event view for debugging, and **Extra args** for any other `claude` flag.
Settings are kept in your browser's local storage.

## Security

- The server listens on `127.0.0.1` only.
- Every request needs a random token generated at each launch. It is part of the printed URL,
  so other web pages can't drive the app.
- It runs `claude` with your user's permissions in the chosen directory, with whatever tool
  permissions you allow. Don't expose the port to other machines.
- Your API key is never sent to the browser. The page only learns whether a key was found.

## License

[MIT](LICENSE)
