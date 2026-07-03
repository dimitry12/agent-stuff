#!/usr/bin/env python3
"""Minimal dynamic-workflow task() for Pi.

A tiny Python equivalent of:

    result = await task({
        "description": "Review src/auth/login.ts for auth issues.",
        "subagentType": "reviewer",
        "responseSchema": {...},
    })

It launches one non-interactive Pi subprocess. If responseSchema is present,
it asks for JSON and returns the parsed Python value.
"""

from __future__ import annotations

import asyncio
import json
from typing import Any


class TaskError(RuntimeError):
    pass


async def task(spec: dict[str, Any] | str) -> Any:
    if isinstance(spec, str):
        spec = {"description": spec}

    prompt = spec["description"]

    if "subagentType" in spec:
        prompt = f"Subagent type: {spec['subagentType']}\n\n{prompt}"

    if "responseSchema" in spec:
        prompt += (
            "\n\nReturn ONLY valid JSON matching this JSON Schema. "
            "Do not include Markdown or explanatory prose.\n"
            + json.dumps(spec["responseSchema"], indent=2)
        )

    proc = await asyncio.create_subprocess_exec(
        "pi",
        "-p",
        "--no-session",
        prompt,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    stdout_b, stderr_b = await proc.communicate()

    stdout = stdout_b.decode(errors="replace").strip()
    stderr = stderr_b.decode(errors="replace").strip()

    if proc.returncode != 0:
        raise TaskError(f"pi subagent failed with exit code {proc.returncode}\nSTDERR:\n{stderr}\nSTDOUT:\n{stdout}")

    if "responseSchema" in spec:
        try:
            return json.loads(stdout)
        except json.JSONDecodeError as e:
            raise TaskError(f"pi subagent did not return valid JSON: {e}\nSTDOUT:\n{stdout}") from e

    return stdout
