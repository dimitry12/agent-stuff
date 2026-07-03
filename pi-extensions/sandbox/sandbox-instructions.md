## Sandbox Extension Active

The bash, read, write, and edit tools execute their filesystem operations in an OS-level sandbox.

If the sandbox prevents the only sane/direct approach to a task, stop and ask the user to change the sandbox mode or grant access. Do not invent complex workarounds, indirect edits, shadow files, or alternate locations unless the user explicitly asks for them.

Dart/Flutter formatting will fail inside the sandbox if it uses the normal home directory, because Dart attempts to write telemetry/config files under the real home directory. Always set `HOME` to the project directory and use the Dart SDK binary directly. For example:

```bash
HOME="$PWD" /Users/dzmitry/Programs/flutter/bin/cache/dart-sdk/bin/dart format <path>
```
