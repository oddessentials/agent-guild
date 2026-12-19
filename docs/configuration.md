# Configuration

Nothing needs configuring. Use this page to add or change tools, add accounts,
or put Agent Guild behind a proxy.

## Data folder

| Platform | Folder |
| --- | --- |
| Windows | `%APPDATA%\AgentGuild` |
| macOS | `~/Library/Application Support/AgentGuild` |
| Linux | `$XDG_CONFIG_HOME/agent-guild`, by default `~/.config/agent-guild` |

| File | Holds |
| --- | --- |
| `auth-token` | The access token |
| `manager.json` | The running manager's process id, host, port, URL, version and start time |
| `providers.json` | Your tool settings, if you create it |
| `remote-access.json` | Remote access settings |
| `notes.json` | The shared notes |
| `multiplexers.json` | The tmux and herdr cards a restarted manager brings back |
| `manager.log` | The log of a manager started in the background |
| `accounts/` | Home folders of extra accounts |
| `github/` | GitHub sign-ins and SSH keys |
| `bin/` | The `agent-guild-report` launchers put first on each session's PATH |
| `reporting/` | The hook plugins Claude Code and Antigravity CLI load |
| `yard-art/` | The Yard's 3D art, downloaded from the release the first time the Yard opens. Deleting it, or the data folder, removes it. |

## providers.json

Create `providers.json` in the data folder. Entries merge with the built-in
tools by `id`; a field you set replaces the built-in value. The file may also
be the bare array. See
[examples/providers.json](../examples/providers.json) and the built-in tools in
[config/providers.default.json](../config/providers.default.json).

```json
{
  "providers": [
    { "id": "anthropic", "args": ["--model", "opus"] },
    { "id": "aider", "vendor": "Aider", "tool": "Aider", "command": "aider", "color": "#14B8A6", "monogram": "Ai" },
    { "id": "shell", "enabled": false }
  ]
}
```

Edits apply to new sessions after **Cards → Reload cards** on the page, or
after `agent-guild restart` (this ends running sessions).
Invalid values are ignored; a file that cannot be read is reported in `manager.log`.

| Field | Meaning |
| --- | --- |
| `id` | Up to 32 lowercase letters, digits, `-` or `_`, starting with a letter or digit |
| `enabled` | `false` hides the tool |
| `vendor`, `tool` | Names shown on the card |
| `command`, `args` | What to run; `command` is looked up on PATH |
| `env` | Extra environment variables for the tool |
| `package` | npm package name; enables **Install** and update checks |
| `versionArgs` | Arguments that print the version, e.g. `["--version"]` |
| `resumeArgs` | Arguments that resume a session, `{id}` for its id; enables **Existing…** |
| `launchFlags` | Flags the card's **Flags** dialog offers, such as `"--model"`. The tool's own `--help` must list a flag for it to show, and gives its description. Add ` <value>` when the help does not show that the flag takes a value, and ` !` to mark a flag that skips approvals. Your list replaces the built-in one |
| `launchFlagExamples` | An example value per flag, shown in the dialog, such as `{ "--config": "model_reasoning_effort=high" }` |
| `launchFlagsEquals` | `true` when the tool reads `--flag=value`; only then can a flag's value start with `-` |
| `usage` | `"claude"`, `"codex"`, `{ "command", "args" }` of a program printing `{ "plan", "windows": [{ "label", "usedPercent", "resetsAt" }] }`, or `null` |
| `history` | `"claude"`, `"codex"`, `"antigravity"`, `"grok"`, `"docker"`, `{ "command", "args" }` of a program printing `{ "sessions": [{ "id", "title", "cwd", "startedAt", "updatedAt" }] }`, or `null` |
| `memory` | `"claude"`, `"codex"`, `"grok"` or `null`; enables **Memory** |
| `instructions` | `"claude"`, `"codex"`, `"grok"`, `"google"` or `null`; enables **Instructions** |
| `modelPattern` | Regular expression that finds the model name on screen |
| `homeVar` | Variable that moves the tool's home folder; required for `accounts` |
| `accounts` | Extra sign-ins; see [Accounts](#accounts) |
| `profiles` | `hermes`: the accounts are Hermes's home, as `default`, and each of its profiles, found as Hermes finds them when the cards load, in place of `accounts`; they are created in the tool |
| `color`, `monogram`, `icon` | Card appearance; `icon` is a URL path |
| `install`, `docs` | Shown when the tool is not installed; for a `plugin`, or with `channels.native.reinstall`, `install` is the command **Install** and **Update** run |
| `channels` | Where each kind of copy lives, so the card can update and remove it: `native` `{ paths, remove, reinstall, versionEnv }`, `brew` `{ names }`, `winget` `{ id }`. A copy inside a `native` path is native; **Remove** deletes its `remove` paths, which must be inside your home folder. With `reinstall`, running `install` again updates a native copy, and `versionEnv` names the variable that pins `install` to the version `releases` reports |
| `plugin` | The Docker CLI plugin the tool is (`"agent"` for `docker agent`): the card lists the plugin's copies as `docker info` finds them, offers to remove a downloaded one, and runs `install` to add or update it. Ignored unless `command` is `docker` |
| `releases` | `https://` URL of a "latest release" page that redirects to the release's tag (GitHub's `releases/latest`); its version is the update check for a tool without `package` |
| `usageUrl`, `billingUrl`, `cloudUrl` | `https://` links on the card; `null` hides one |
| `win32`, `darwin`, `linux` | Fields that apply on one platform only |

Other fields in the built-in file (`hooks`, `reporting`,
`accountEnv`, `multiplexers`, `npmNote`) are for the built-in tools; copy them
from there if you need them.

Google's built-in `"history": "antigravity"` enables **History** on its card.
It opens saved conversations for the working folder, with plain-text previews
and Resume; **Existing…** opens the same browser across folders. Unknown or
multiple saved folders require an explicit folder choice before resuming.
This reads Antigravity CLI's local transcripts and does not configure learned
memory. Claude Code, Codex CLI and Grok Build keep their **Memory** entry.

## Accounts

Run a personal and a work sign-in of the same tool side by side. Claude Code,
Codex CLI and Grok Build support this.

```json
{
  "providers": [
    {
      "id": "anthropic",
      "accounts": [
        { "id": "default", "label": "Personal" },
        { "id": "work", "label": "Work", "dir": "~/.claude-work" }
      ]
    }
  ]
}
```

* Each account appears as a chip on the card, with its own sign-in and
  sessions.
* Without `dir`, the account lives in `accounts/<tool id>/<account id>` in the
  data folder; a relative `dir` is under `accounts/<tool id>/`.
* Sign in from the first session of a new account.
* The **Accounts** icon on the tool's card adds, renames and removes
  accounts and saves them in `providers.json`. Removing one leaves its
  folder and sign-in on disk.
* `default` is the tool's own sign-in; only its `label` can change.

## Environment variables

| Variable | Effect |
| --- | --- |
| `AGENT_GUILD_PORT` | Port of the page, default `47821` |
| `AGENT_GUILD_HOME` | Moves the data folder. Turns off **Settings → Startup**. |
| `AGENT_GUILD_NPM_REGISTRY` | npm registry for version checks and installs |
| `AGENT_GUILD_NO_UPDATE_CHECK` | `1` turns off online version checks and self-upgrade |
| `AGENT_GUILD_PAGE_DIR` | Absolute path of a folder holding another page to serve in place of Agent Guild's own. It needs an `index.html`. Only use a page you trust: its JavaScript runs on Agent Guild's origin and can use the saved token that controls your terminals. The folder's files are served without the access token to anyone who can reach the manager, so keep in it only what may be public, and keep it writable only by you. A name that starts with a dot, and a link that leads to one or out of the folder, is not served. Files it lacks, such as the tools' icons, still come from Agent Guild, and a path with no file extension that neither holds opens that page's `index.html`. While another page is served, Agent Guild's own `index.html` is not. A value that cannot be used is ignored with a warning, and the manager serves Agent Guild's own page. The API, the access token and the allowed hosts and origins are unchanged. A manager started without the variable, as by **Settings → Startup**, serves Agent Guild's own page. |
| `AGENT_GUILD_HERMES_PLUGIN_COMMIT` | For a build that is not a release: the commit of `oddessentials/agent-guild` whose Hermes plugin turning on Hermes reporting installs. A release always installs its own commit's. |
| `AGENT_GUILD_SKIP_SHELL_ENV` | `1` stops reading PATH from your login shell, or from the registry on Windows |
| `AGENT_GUILD_ALLOWED_HOSTS`, `AGENT_GUILD_ALLOWED_ORIGINS` | Legacy proxy allowlists, used until remote access settings are saved. An invalid value stops the manager from starting. |

Variables set inside each session are listed in
[agent-reporting.md](agent-reporting.md).

## Reverse proxies

For Tailscale, use **Settings → Remote access**; see the
[README](../README.md#remote-access-with-tailscale).

For another proxy, open **Settings → Remote access → Use another reverse
proxy** and save the hosts and origins your browser uses, separated by
commas:

| Field | Example |
| --- | --- |
| Allowed hosts | `guild.example.ts.net:8443` |
| Allowed origins | `https://guild.example.ts.net:8443` |

* Forward HTTP and WebSocket traffic to `127.0.0.1` on the manager's port.
* The proxy must keep the browser's `Host` and `Origin` headers.
* Leave out the port for standard HTTPS (443). No paths, wildcards or
  trailing slashes.
* The page still asks for the access token.
