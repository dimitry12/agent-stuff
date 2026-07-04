---
description: Run claude -p in the background via tmux
---
Use tmux to run `claude -p` in the background so I can continue working while it runs.

Task: $@

Instructions:
1. Use the tmux skill. Use the standard agent socket and the `claude-research` session.
2. If the session doesn't exist yet, create it. If it already exists, create a new window inside it.
3. Run `claude -p "<task>"` in the new window.
4. Immediately give me the commands to monitor the session and attach to it.
5. Do NOT wait for the result — return control to me right away.
6. When I later ask to check/consume the results, after displaying them, close (kill) the tmux window that produced them to keep the session tidy.

tmux send-keys gotcha — NEVER combine `-l` (literal) with a trailing `Enter` key
in a single send-keys call, because `-l` causes `Enter` to be sent as the literal
text "Enter" instead of a keypress. Always use two separate calls:

```bash
tmux -S "$SOCKET" send-keys -t "$TARGET" -l -- 'claude -p "..."'
tmux -S "$SOCKET" send-keys -t "$TARGET" Enter
```
