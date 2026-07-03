---
name: dynamic-workflows
description: Build simple dynamic workflows by running inline uv Python that imports task.py and launches non-interactive Pi subprocesses as subagents. Use for fan-out, verification, judging, tournaments, and other multi-agent orchestration.
---

# Dynamic Workflows

Use this skill when a task benefits from programmatic orchestration: fan-out over many files/items, independent verification, judging, tournaments, or loop-until-done searches.

The skill provides `task.py`, a minimal async `task()` primitive modeled after dynamic subagent APIs. It launches `pi -p --no-session` as a subagent.

## Usage

Run inline Python with uv from the target project/current working directory. Do **not** `cd` into the skill directory; `task()` launches `pi -p` without an explicit `cwd`, so subagents inherit the Python workflow process cwd.

Import `task` by adding this skill directory to `sys.path`:

```bash
uv run --python=3.13 python -c 'import asyncio, sys
sys.path.insert(0, "/Users/dzmitry/.pi/contrib/dzmitry/pi-skills/dynamic-workflows")
from task import task

async def main():
    review = await task({
        "description": "Review src/auth/login.ts for auth issues. Cite line numbers.",
        "subagentType": "reviewer",
        "responseSchema": {
            "type": "object",
            "properties": {
                "issues": {"type": "array"}
            }
        },
    })
    print(review)

asyncio.run(main())'
```

With `responseSchema`, `task()` returns parsed Python JSON data. Without it, it returns stdout text.

## Standard workflow shapes

Use normal Python control flow (`for`, `if`, `while`, `asyncio.gather`) to create the workflow shape needed for the task.

### Classify and act

Classify each item, then route it to the right specialist prompt or action.

```python
classified = await asyncio.gather(*[
    task({"description": f"Classify this item: {item}", "responseSchema": {"type": "object"}})
    for item in items
])

results = await asyncio.gather(*[
    task({"description": f"Handle {item} as category {c['category']}", "subagentType": c["category"]})
    for item, c in zip(items, classified)
])
```

### Fan-out and synthesize

Run the same kind of work across many independent items, then combine the results.

```python
reviews = await asyncio.gather(*[
    task({
        "description": f"Review {path} for auth issues. Cite line numbers.",
        "subagentType": "reviewer",
        "responseSchema": {"type": "object", "properties": {"issues": {"type": "array"}}},
    })
    for path in paths
])

summary = await task({
    "description": f"Synthesize these per-file reviews into a prioritized report:\n{reviews}",
    "subagentType": "summarizer",
})
```

### Adversarial verification

Find candidates first, then send each finding to an independent verifier. Keep only findings that survive verification.

```python
findings = await task({
    "description": "Find possible security issues in this module.",
    "subagentType": "reviewer",
    "responseSchema": {"type": "object", "properties": {"findings": {"type": "array"}}},
})

verdicts = await asyncio.gather(*[
    task({
        "description": f"Independently verify or refute this finding: {finding}",
        "subagentType": "verifier",
        "responseSchema": {"type": "object", "properties": {"verdict": {"type": "string"}}},
    })
    for finding in findings["findings"]
])

confirmed = [f for f, v in zip(findings["findings"], verdicts) if v.get("verdict") == "confirmed"]
```

### Generate and filter

Ask multiple subagents for independent options, then score or filter them.

```python
options = await asyncio.gather(*[
    task({"description": f"Propose solution #{i} for: {problem}", "subagentType": "generator"})
    for i in range(5)
])

scores = await asyncio.gather(*[
    task({
        "description": f"Score this option against the rubric:\n{option}",
        "subagentType": "judge",
        "responseSchema": {"type": "object", "properties": {"score": {"type": "number"}}},
    })
    for option in options
])

best = max(zip(options, scores), key=lambda pair: pair[1]["score"])
```

### Tournament

Compare options pairwise and advance winners until one remains.

```python
async def judge(a, b):
    return await task({
        "description": f"Choose the better option and explain why.\nA:\n{a}\n\nB:\n{b}",
        "subagentType": "judge",
        "responseSchema": {"type": "object", "properties": {"winner": {"type": "string"}}},
    })

round_ = options
while len(round_) > 1:
    pairs = list(zip(round_[0::2], round_[1::2]))
    verdicts = await asyncio.gather(*[judge(a, b) for a, b in pairs])
    winners = [a if v["winner"] == "A" else b for (a, b), v in zip(pairs, verdicts)]
    if len(round_) % 2:
        winners.append(round_[-1])
    round_ = winners

winner = round_[0]
```

### Loop until done

Repeat discovery passes until a stop condition is met, such as no new findings.

```python
seen = set()
while True:
    result = await task({
        "description": f"Find issues not already in this set: {sorted(seen)}",
        "subagentType": "reviewer",
        "responseSchema": {"type": "object", "properties": {"new_findings": {"type": "array"}}},
    })
    new = set(result["new_findings"]) - seen
    if not new:
        break
    seen |= new
```
