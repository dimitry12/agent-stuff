# MCP Result Spooler

Companion extension for using `pi-mcp-adapter` in direct-tools mode.

## What it does

`pi-mcp-adapter` can expose MCP tools as first-class Pi tools via `directTools`. That is useful because the model can call those tools directly, but large MCP responses normally become normal Pi tool results and therefore enter the conversation history.

This extension intercepts matching tool results with Pi's `tool_result` hook, saves the full result to a project-local JSON file, and replaces the result shown to the model with a short pointer plus preview.

Default output location:

```text
.pi/mcp-results/
```

Debug logging is disabled by default. If enabled, logs are written to:

```text
.pi/mcp-result-spooler.log
```

## Why it exists

The goal is to keep MCP direct-tool results available without flooding the agent's context. The agent can still inspect the full result later by using Pi's normal `read` tool on the saved file path.

This matches Pi's preference for small context surfaces and progressive disclosure: return a concise result first, then let the agent read larger artifacts only when needed.

## How matching works

By default, the extension treats a tool as an MCP direct tool if any of these are true:

- the tool `sourceInfo` contains `pi-mcp-adapter`
- the tool label starts with `MCP:`
- the tool name starts with one of the configured `namePrefixes`

It excludes the proxy tool named `mcp` by default, because this extension is intended for direct tools mode.

Configuration lives at:

```text
.pi/mcp-result-spooler.json
```

Example:

```json
{
  "enabled": true,
  "outputDir": ".pi/mcp-results",
  "debugLogging": false,
  "logFile": ".pi/mcp-result-spooler.log",
  "minTextChars": 0,
  "previewChars": 2000,
  "match": {
    "sourceIncludes": ["pi-mcp-adapter"],
    "labelPrefixes": ["MCP:"],
    "namePrefixes": ["hackernews_"],
    "nameExcludes": ["mcp"]
  }
}
```

If a direct MCP tool is not detected automatically, add its prefix to `match.namePrefixes`.

## Commands

```text
/mcp-spooler
```

Shows whether the extension is enabled, which tools it currently matches, where files are written, whether debug logging is enabled, and recent spool/skip activity.

```text
/mcp-spooler refresh
```

Reloads `.pi/mcp-result-spooler.json` and rescans the current Pi tool list.

## Behavior and caveats

- The extension does not change how `pi-mcp-adapter` executes MCP calls.
- The full MCP response is still materialized by the adapter first; this extension only changes what is stored/sent onward as the final Pi tool result.
- If writing the file fails, the extension fails open and leaves the original tool result unchanged to avoid data loss.
- Saved JSON includes tool name, tool call id, input, original content, details, and preview unless disabled in config.
- UI collapse/expand is unrelated: this extension changes the actual tool result content sent to the model.

## Testing

After `/reload`, run:

```text
/mcp-spooler
```

Then call a direct MCP tool. A successful spool returns a message like:

```text
MCP direct-tool result saved to .pi/mcp-results/<timestamp>-<tool>.json.
Use the read tool on that path if you need the full result.
```
