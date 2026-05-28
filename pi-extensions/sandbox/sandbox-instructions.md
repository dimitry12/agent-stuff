## Sandbox Extension Active

The bash command executes in an OS-level sandbox.

Dart/Flutter formatting will fail inside the sandbox if it uses the normal home directory, because Dart attempts to write telemetry/config files under the real home directory. Always set `HOME` to the project directory and use the Dart SDK binary directly. For example:

```bash
HOME="$PWD" /Users/dzmitry/Programs/flutter/bin/cache/dart-sdk/bin/dart format <path>
```
