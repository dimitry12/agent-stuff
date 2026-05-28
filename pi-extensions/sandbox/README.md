# Pi Sandbox Extension

OS-level sandboxing for Pi tool execution using [`@anthropic-ai/sandbox-runtime`](https://www.npmjs.com/package/@anthropic-ai/sandbox-runtime) (SRT).

This extension replaces Pi's local `bash`, `read`, `write`, and `edit` tools with sandbox-aware wrappers. When the sandbox is enabled, the actual filesystem/network effects happen in SRT-wrapped child processes, so the configured sandbox policy is enforced by the operating system.

## Motivation

The sandbox configuration is the source of truth for filesystem and network access.

We intentionally do **not** duplicate read/write/edit policy in the permission-gate extension. Keeping a separate permission-gate allow/deny list for direct file tools would create drift between two policy definitions:

- SRT sandbox policy (`~/.srt-settings.json` and project `.pi/sandbox.json`)
- permission-gate path rules (`read-rules.txt`, `write-rules.txt`, `edit-rules.txt`)

That drift is hard to reason about and not acceptable for safety-sensitive behavior. A file operation should be allowed or denied by the same sandbox policy regardless of whether it is performed through `bash`, `read`, `write`, or `edit`.

## What is sandboxed

When enabled, the extension proxies:

- `bash` — command execution runs in SRT.
- user `!` / `!!` bash commands — also run in SRT.
- `read` — file read/access checks happen in SRT-wrapped subprocesses.
- `write` — parent-directory creation and file writes happen in SRT-wrapped subprocesses.
- `edit` — file access/read/write operations happen in SRT-wrapped subprocesses; edit diffing and exact-text replacement logic still runs in the Pi process.

If the sandbox is disabled or fails to initialize, the tools fall back to Pi's normal local implementations.

## Configuration files

Configuration is merged in this order:

```text
built-in defaults < ~/.srt-settings.json < <cwd>/.pi/sandbox.json
```

The project-local config is resolved against the current Pi session working directory (`ctx.cwd`).

Example:

```json
{
  "enabled": true,
  "network": {
    "allowedDomains": ["github.com", "*.github.com"],
    "deniedDomains": []
  },
  "filesystem": {
    "denyRead": ["/Users"],
    "allowRead": ["."],
    "allowWrite": ["."],
    "denyWrite": ["./.git", "./.pi/sandbox.json", "./.pi/mcp.json"]
  }
}
```

## Filesystem policy semantics

SRT enforces different read and write semantics:

- Reads are deny-then-allow: reads are generally allowed unless covered by `denyRead`; `allowRead` re-allows paths inside denied regions.
- Writes are allow-only: writes are denied unless covered by `allowWrite`; `denyWrite` takes precedence inside allowed write paths.

Relative paths are interpreted relative to the sandboxed process working directory, which this extension sets to the Pi session cwd for tool operations.

## Commands

### `/sandbox`

Shows the effective sandbox configuration for the current session.

### `/sandbox-allow-read <path>`

Adds a session-local `allowRead` path and updates SRT's active config.

This is not persisted to disk.

### `/sandbox-allow-write <path>`

Adds a session-local `allowRead` and `allowWrite` path, removes an exact matching `denyWrite` entry for this session if present, and updates SRT's active config.

This is not persisted to disk.

## CLI flag

### `--no-sandbox`

Disables sandboxing for `bash`, `read`, `write`, and `edit` in the current Pi process.

## Implementation notes

SRT only sandboxes subprocesses. Pi's built-in file tools normally perform filesystem operations in-process via Node's `fs` APIs, which cannot be retroactively sandboxed.

To avoid that, this extension registers replacement tools using Pi's pluggable tool operation interfaces:

- `createReadTool(..., { operations })`
- `createWriteTool(..., { operations })`
- `createEditTool(..., { operations })`
- `createBashTool(..., { operations })`

The replacement file operations delegate to SRT-wrapped child processes, similar in shape to Pi's SSH extension example.

## Limitations

- Each file operation spawns a sandboxed child process, so file tools are slower than direct in-process filesystem calls.
- `edit` still computes diffs and exact replacements in the Pi process; only its filesystem access is sandboxed.
- Image MIME detection for `read` uses the system `file` command inside the sandbox. If unavailable or blocked, the file is treated as non-image text/binary by the normal read flow.
- If another extension also replaces `read`, `write`, `edit`, or `bash`, load order and tool conflict diagnostics matter.

## Reloading

After changing this extension, run:

```text
/reload
```

in the active Pi session.
