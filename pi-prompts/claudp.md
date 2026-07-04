---
description: Delegate task to claude -p (non-interactive mode)
---
Use the `claude -p` command to handle the following task. This may involve web search and deep research, so use a long timeout (at least 300 seconds or more if needed).

Task: $@

Important:
- Use `bash` tool to execute `claude -p "<task>"` with appropriate timeout
- The `-p` flag makes claude run in non-interactive mode
- Be patient as this may take several minutes to complete
