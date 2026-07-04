---
name: tasks
description: Manage project tasks and to-dos as markdown files in a tasks/ subfolder of the current project. Each task is a separate .md file with YAML front matter (status, priority). Use when creating, updating, listing, or organizing tasks.
---

# Tasks

Manage tasks as individual markdown files in a `tasks/` subfolder of the current project directory.

## File format

Each task is a `.md` file in `tasks/` with YAML front matter and a markdown body:

```markdown
---
status: todo
priority: 1
---

# Task title

Description and notes go here.
```

### Front matter fields

| Field      | Type    | Required | Values                             |
|------------|---------|----------|------------------------------------|
| `status`   | string  | yes      | `todo`, `doing`, `done`, `iced`    |
| `priority` | integer | yes      | Integer (lower number = higher priority) |

### Status meanings

- **todo** — not started
- **doing** — in progress
- **done** — completed
- **iced** — on hold / deferred

## File naming

Use short kebab-case names derived from the task title:

```
tasks/add-user-auth.md
tasks/fix-csv-export.md
tasks/refactor-db-layer.md
```

## Operations

### Create a task

1. Ensure the `tasks/` directory exists (`mkdir -p tasks`)
2. Write a new `.md` file with front matter and body using the `write` tool

### List tasks

```bash
find tasks/ -name '*.md' -exec grep -l 'status:' {} \;
```

To list with status and priority:

```bash
for f in tasks/*.md; do
  echo "=== $f ===";
  sed -n '/^---$/,/^---$/p' "$f";
done
```

### Update a task

Use the `edit` tool to modify front matter fields or body content.

### Filter by status

```bash
grep -rl '^status: todo$' tasks/
grep -rl '^status: doing$' tasks/
grep -rl '^status: done$' tasks/
grep -rl '^status: iced$' tasks/
```

### Sort by priority

```bash
for f in tasks/*.md; do
  pri=$(sed -n 's/^priority: *//p' "$f");
  echo "$pri $f";
done | sort -n
```

## Rules

- Always use the `write` tool to create new task files and `edit` tool to modify existing ones.
- Priority must be a strict integer — no floats, no strings.
- When listing tasks for the user, sort by priority (ascending) and group by status: `doing` first, then `todo`, then `iced`, then `done`.
- When creating a task, default to `status: todo` and `priority: 0` unless the user specifies otherwise.
