---
description: Add user-approved items to the permission gate whitelist
---
First, read the existing whitelists and blacklists to understand the style and spirit of the current patterns:

- `~/.pi/agent/extensions/permission-gate/whitelist.txt` — bash command whitelist
- `~/.pi/agent/extensions/permission-gate/blacklist.txt` — bash command blacklist
- `~/.pi/agent/extensions/permission-gate/safe-prefixes.txt` — bash safe prefixes (patterns stripped from start of command before whitelist/blacklist checks, e.g. `sleep 10 &&`)
- `~/.pi/agent/extensions/permission-gate/safe-suffixes.txt` — bash safe suffixes (patterns stripped from end of command before whitelist/blacklist checks, e.g. `| head`, `| sort`)
- `~/.pi/agent/extensions/permission-gate/read-whitelist.txt` — file read whitelist
- `~/.pi/agent/extensions/permission-gate/read-blacklist.txt` — file read blacklist
- `~/.pi/agent/extensions/permission-gate/write-whitelist.txt` — file write whitelist
- `~/.pi/agent/extensions/permission-gate/write-blacklist.txt` — file write blacklist
- `~/.pi/agent/extensions/permission-gate/edit-whitelist.txt` — file edit whitelist
- `~/.pi/agent/extensions/permission-gate/edit-blacklist.txt` — file edit blacklist

Study these files carefully. The existing patterns show what it means to be **restrictive yet simple**: each pattern is tightly scoped to one specific command shape or path prefix, anchored with `^` and `$`, with no unnecessary generality. The blacklists show what is always blocked. Use the existing patterns as a reference for the style, specificity, and conservatism expected of new rules.

Then look at the recent tool results in this conversation. Find the user-approved action that matches: **$@**

This refers to a specific action prefixed with `[⚠️ user-approved]` that I want you to focus on. Identify the tool (bash, read, write, or edit), show me what was approved, and suggest what to add to the corresponding whitelist file listed above.

Path patterns are regexes matched against the fully resolved absolute path. Use `~` as shorthand for the home directory (expanded before compiling). Typical patterns are prefix matches like `^~/.config/`.

Ask me which ones I want to add, then append the chosen entries to the appropriate file.

Rules should be strict and simple. Prefer multiple simple patterns over one complex pattern. For example, for `man` with different flag combinations, create separate rules like `^\s*man\s+\S+$` and `^\s*man\s+-\w+\s+\S+$` rather than one complex expression trying to handle all cases. Each pattern should anchor with `^` and end with `$`, matching one specific command shape.
