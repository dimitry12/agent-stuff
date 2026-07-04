---
name: zmx
description: "Agent use of zmx for persistent terminal sessions: long-running processes, interactive CLI tools, raw input, and scrollback inspection."
license: Vibecoded
---

# zmx Skill

Use `zmx` only when a process must persist beyond one tool call or needs a real PTY: dev servers, watchers, workers, REPLs, debuggers, database shells, TUIs, or other interactive CLIs.

For ordinary non-interactive one-shot commands, use the normal `bash` tool directly. Do not route simple commands through zmx.

## Agent command set

- `zmx run NAME -d command...` — start a long-running or interactive command in a persistent session; returns immediately.
- `zmx send NAME TEXT` — send raw bytes to the session PTY; append `\r` for Enter.
- `zmx history NAME | tail -N` — inspect recent scrollback; primary way to read output.
- `zmx tail NAME` — follow output only when the tool call has an external timeout.
- `zmx wait NAME` — wait for detached `run` task completion when completion is expected.
- `zmx kill NAME --force` — clean up a session.
- `zmx list --short` — list session names.

For finite long-running commands where the final output/summary must remain inspectable without blocking on `zmx wait`, keep the session alive after command completion:

```bash
zmx run NAME -d bash -lc 'actual_command; echo ZMX_TASK_COMPLETED:$?; exec bash'
zmx history NAME | tail -100
```

This is intentionally a small PTY keepalive hack: the command finishes and prints its exit marker, then an interactive shell remains so `zmx history` is still available later. Clean it up with `zmx kill NAME --force` when done.

Avoid `zmx attach` as an agent. It is interactive and blocks; use `history`, `send`, `run -d`, `wait`, and `kill` instead.

## Long-running processes

Start servers/watchers/workers with `run -d`:

```bash
SESSION=api-server
zmx run "$SESSION" -d uvicorn app.main:app --reload
zmx history "$SESSION" | tail -100
```

Check readiness by inspecting scrollback for the expected log line:

```bash
zmx history api-server | tail -200
```

Stop with Ctrl-C first, then force kill if needed:

```bash
zmx send api-server $(printf '\x03')
zmx history api-server | tail -100
zmx kill api-server --force
```

## Interactive CLI tools

Start the tool with `run -d`, then drive it with `send`:

```bash
SESSION=py-repl
zmx run "$SESSION" -d python3 -q
zmx history "$SESSION" | tail -80
printf 'print(2 + 2)\r' | zmx send "$SESSION"
zmx history "$SESSION" | tail -80
```

Rules for `send`:

- It is fire-and-forget; it does not wait or report exit status.
- It sends bytes exactly; include `\r` when you mean Enter.
- Use Ctrl-C to interrupt: `zmx send NAME $(printf '\x03')`.
- After sending input, inspect output with `zmx history NAME | tail -N`.

## `run` rules

- `zmx run` creates the session if it does not exist.
- `-d` goes after the session name: `zmx run NAME -d command...`.
- Commands are serialized per session; do not send multiple `run` commands to the same session in parallel.
- Avoid pagers/editors/prompts under non-detached `run`; use `send` for interactive programs.
- If using `run` for a command expected to finish, `zmx wait NAME` can track the detached task.

## File writes inside a session

Use only when the session environment/cwd or remote context matters; otherwise use normal file tools.

```bash
printf 'hello\n' | zmx write SESSION relative/or/absolute/path.txt
```

## Session naming

Name agent-owned sessions from the current project directory and a short purpose:

```bash
project=${PWD%/}
project=${project##*/}
SESSION="agent-${project}-dev-server"
```

Pattern:

```text
agent-<project-last-path-segment>-<short-purpose>
```

Use one or a few slug words for `<short-purpose>` that make sense in the project context: `dev-server`, `tail-log`, `pytest-watch`, `debug-repl`, `db-shell`.

Examples from `/Users/dzmitry/Desktop/chatbooks/quilt.ai`:

```text
agent-quilt.ai-dev-server
agent-quilt.ai-tail-log
agent-quilt.ai-pytest-watch
```

Inside a zmx session, `ZMX_SESSION` contains the session name. If `ZMX_SESSION_PREFIX` is set, zmx automatically prefixes session names.
