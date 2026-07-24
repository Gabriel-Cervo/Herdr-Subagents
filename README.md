# Pi-Herdr-Subagents

Pi-Herdr-Subagents is a [Pi](https://github.com/badlogic/pi-mono) package for delegating work to focused coding agents. It can run agents in interactive [Herdr](https://herdr.dev) panes or as headless Pi and Claude processes.

The extension provides:

- Five built-in agent roles.
- Custom agent definitions stored as Markdown.
- Pi and Claude harnesses.
- Interactive pane, headless foreground, and headless background execution.
- FIFO background scheduling and smart result joins.
- Git worktrees for every write-capable run.
- Safe worktree handoff to the parent orchestrator.
- Live status in Pi's footer and quick run management.
- Agent creation, editing, testing, deletion, and project trust controls through `/agents`.

> [!IMPORTANT]
> A Git worktree separates checkouts, but it is not an operating-system sandbox. Review every write-capable result before merging it.

## Contents

- [Requirements](#requirements)
- [Installation](#installation)
- [Quick start](#quick-start)
- [Built-in agents](#built-in-agents)
- [Execution modes](#execution-modes)
- [Using the Agent tool](#using-the-agent-tool)
- [Managing runs](#managing-runs)
- [Creating and editing agents](#creating-and-editing-agents)
- [Agent definition format](#agent-definition-format)
- [Worktrees, review, and merging](#worktrees-review-and-merging)
- [Settings](#settings)
- [How the code works](#how-the-code-works)
- [Safety model](#safety-model)
- [Troubleshooting](#troubleshooting)
- [Development](#development)

## Requirements

- Node.js 22.19.0 or newer.
- Pi with an authenticated model.
- Git for write-capable agents.
- Herdr 0.7.5 for definitions that use `execution: pane`.
- Pi or Claude installed in `PATH` for the matching harness.

Interactive pane runs require these variables from a Herdr-managed parent pane:

```sh
test "${HERDR_ENV:-}" = 1
test -n "${HERDR_WORKSPACE_ID:-}"
test -n "${HERDR_PANE_ID:-}"
```

Headless Pi and Claude definitions do not require a Herdr pane. They create no terminal pane.

### Install Herdr's Pi integration

Herdr must recognize Pi before it can start an interactive Pi child:

```sh
herdr integration install pi
herdr integration status
```

The installed `herdr` binary is the authority for supported commands and harness kinds:

```sh
herdr --version
herdr agent --help
herdr worktree --help
```

## Installation

Install the published Pi package globally:

```sh
pi install npm:@gabriel-cervo/pi-herdr-subagents
```

Install directly from GitHub:

```sh
pi install git:github.com/Gabriel-Cervo/Pi-Herdr-Subagents
```

Install a local checkout while developing:

```sh
git clone https://github.com/Gabriel-Cervo/Pi-Herdr-Subagents.git
cd Pi-Herdr-Subagents
npm install
pi install "$PWD"
```

Pi packages execute code with the permissions of the Pi process. Review third-party package source before installing it. See Pi's [package documentation](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/docs/packages.md) for package scope, updates, and removal.

After installation, start Pi inside Herdr when you want interactive agents:

```sh
herdr
```

Then open Pi in the repository you want the agents to inspect or modify.

## Quick start

Ask the parent model to delegate a substantial task, or call the `Agent` tool directly:

```json
{
  "prompt": "Find the authentication entry points and explain the request flow.",
  "description": "Map authentication",
  "subagent_type": "Explore"
}
```

Run independent work in the background:

```json
{
  "prompt": "Review the current diff for correctness and regressions.",
  "description": "Review current changes",
  "subagent_type": "reviewer",
  "run_in_background": true
}
```

The background call returns a run ID. Continue useful parent work instead of immediately waiting for it. Smart join can deliver the result automatically.

Retrieve a specific result when you need it:

```json
{
  "agent_id": "run-123",
  "wait": true,
  "verbose": true
}
```

Steer an interactive pane agent:

```json
{
  "agent_id": "run-123",
  "message": "Also check how refresh tokens are revoked."
}
```

Headless processes cannot be steered after startup because they do not have a live Herdr agent target.

## Built-in agents

The built-in catalog lives in [`src/builtins.ts`](src/builtins.ts).

| Agent | Tools | Best use |
| --- | --- | --- |
| `general-purpose` | Full built-in tool set | A substantial task that does not fit a narrower role |
| `Explore` | Read-only | Repository reconnaissance and finding entry points |
| `Plan` | Read-only | An implementation plan for unclear or multi-file work |
| `implementer` | Full built-in tool set | Focused implementation with tests and a commit |
| `reviewer` | Read-only | Independent review after implementation |

Built-ins use the Pi harness and interactive pane execution by default. Read-only built-ins get only `read`, `grep`, `find`, and `ls`. Implementation roles get the full supported tool set.

Built-ins are catalog entries, not files. They cannot be physically edited or deleted. You can override one with a custom definition of the same name.

## Execution modes

Each custom definition has a `kind` and an `execution` value.

- `kind` selects the harness, such as Pi or Claude.
- `execution` selects where and how the child runs.

### Interactive pane

```yaml
kind: pi
execution: pane
```

Pane agents are long-lived interactive processes managed by Herdr. The manager:

1. Creates or opens the exact pane owned by the run.
2. Starts the selected harness with `herdr agent start`.
3. Sends the task with `herdr agent prompt`.
4. Watches Herdr lifecycle states.
5. Returns `blocked` when the child needs approval or an answer.
6. Captures the final response.
7. Closes only the pane owned by that run.

For pane definitions, `run_in_background` controls scheduling:

- Omitted or `false`: start immediately and wait for a result.
- `true`: enter the bounded background queue and return the run ID immediately.

Foreground pane runs can stream terminal snapshots into the parent tool display.

### Headless foreground

```yaml
kind: pi
execution: foreground
```

The extension launches `pi --print` or `claude --print` without creating a Herdr pane. The parent tool call waits for completion.

Use this for one-shot work that should finish before the parent continues.

### Headless background

```yaml
kind: claude
execution: background
```

The extension launches the child without a pane and returns the run ID immediately. The run uses the FIFO scheduler and smart or async result notifications.

Use this for work that can proceed while the parent handles another task.

For headless definitions, the definition's `execution` value is authoritative. It is not changed by `run_in_background` in an individual tool call.

### Which harnesses can run headlessly?

Headless execution supports:

- `pi`
- `claude`

Other Herdr harness kinds remain available for interactive pane definitions:

```text
pi, claude, codex, gemini, cursor, devin, agy, cline, omp,
mastracode, opencode, copilot, kimi, kiro, droid, amp, grok,
hermes, kilo, qodercli, maki
```

The list follows Herdr 0.7.5 and is validated during definition discovery.

### Compact pane layout

Interactive read-only agents share the caller's current tab. Pi-Herdr-Subagents packs them to avoid a row of increasingly narrow panes:

1. The first agent opens to the right.
2. The second agent opens in another column to the right.
3. The third agent is created below the second and swapped above it.
4. The fourth agent starts a fresh column to the right.
5. The fifth agent stacks above the fourth.
6. The pattern repeats with at most two agent panes in each later column.

Pane allocation is serialized. Concurrent agent launches cannot choose the same layout slot.

Write-capable interactive agents use separate Herdr-managed worktree workspaces, so this packing rule applies only to sibling panes in the caller tab.

## Using the Agent tool

The tool accepts these fields:

| Field | Required | Meaning |
| --- | --- | --- |
| `prompt` | Yes | The complete task for the child |
| `description` | Yes | A short human-readable run label |
| `subagent_type` | Yes | Built-in or custom definition name |
| `run_in_background` | No | Background scheduling for pane definitions |
| `resume` | No | Resume a completed, failed, or aborted session-local run |
| `model` | No | Per-call model override when enabled |
| `thinking` | No | Per-call thinking override |
| `kind` | No | Per-call harness override |
| `inherit_context` | No | Include bounded readable parent context |

### Parallel exploration and review

Start independent tasks separately:

```json
{
  "prompt": "Trace authentication from the HTTP handler to persistence.",
  "description": "Trace auth flow",
  "subagent_type": "Explore",
  "run_in_background": true
}
```

```json
{
  "prompt": "Inspect the test suite for missing authentication edge cases.",
  "description": "Find auth test gaps",
  "subagent_type": "reviewer",
  "run_in_background": true
}
```

The background scheduler limits concurrency with `maxConcurrent`. Smart join groups results from the same parent turn.

### Plan, implement, review

A common workflow is:

1. Delegate reconnaissance to `Explore`.
2. Ask `Plan` for an ordered implementation plan.
3. Give implementation to `implementer`.
4. Review the returned branch with `reviewer`.
5. Merge only after the parent verifies the branch.

Example implementation call:

```json
{
  "prompt": "Implement the approved authentication timeout plan. Add focused tests and commit the result.",
  "description": "Implement auth timeout",
  "subagent_type": "implementer",
  "run_in_background": true
}
```

### Inherit parent context

```json
{
  "prompt": "Review the implementation against the decisions already made in this conversation.",
  "description": "Review against decisions",
  "subagent_type": "reviewer",
  "inherit_context": true
}
```

`inherit_context` includes readable, image-free parent Markdown capped at 50 KiB. Tool internals and images are not treated as child instructions.

### Resume a run

```json
{
  "prompt": "Address the remaining review finding and rerun the focused tests.",
  "description": "Continue implementation",
  "subagent_type": "implementer",
  "resume": "run-123"
}
```

Resume keeps the original run ID and prepends the previous result to the new instruction.

- A retained write-capable checkout is reopened.
- A read-only pane run receives a fresh sibling pane.
- Project definitions are re-authorized after project approval is revoked.
- Per-call model overrides do not silently persist into a later resume.
- Active and blocked runs cannot be resumed. Steer or stop them instead.

## Managing runs

### Footer status

The Pi footer displays live counts:

```text
Agents: 2 running · 1 queued · 1 blocked · /agents manage
```

The status disappears when no run is queued, running, or blocked.

### Quick management

Press:

```text
Ctrl+Shift+A
```

The quick menu lists active runs.

Interactive pane runs support:

- Focus
- Read
- Steer
- Stop

Headless runs support:

- Stop

### The `/agents` menu

Run:

```text
/agents
```

The menu contains:

- **Active & recent runs**: inspect, focus, read, steer, stop, resume, clean up, or remove runs.
- **Browse definitions**: inspect built-ins and custom definitions.
- **Create new agent**: generate, configure, save, and test a definition.
- **Settings**: edit scheduling, join behavior, history, and timeouts.
- **Project trust**: approve or revoke project definitions.
- **Reload definitions**: discover file changes without interrupting live runs.

A completed run record cannot be removed while it still owns a pane, has active finalization, or retains a worktree that has not been cleaned up.

### Blocked runs

`blocked` is not completion. It means Herdr recognized an approval or question UI.

For an interactive run:

1. Open `/agents` or press `Ctrl+Shift+A`.
2. Focus or read the run.
3. Resolve the child interaction.
4. Steer it if another instruction is needed.
5. Wait for completion or stop it.

The manager preserves the run ID and owned pane while the child is blocked.

## Creating and editing agents

### Create an agent

1. Run `/agents`.
2. Choose **Create new agent**.
3. Enter the agent name.
4. Enter its purpose.
5. Wait for the current Pi model to generate the definition.
6. Choose Pi or Claude.
7. Choose pane, headless foreground, or headless background execution.
8. Choose a model.
9. Choose a thinking level.
10. Review the tools and generated test prompt.
11. Confirm creation and testing.

Agent names must contain 1 to 64 letters, numbers, dots, underscores, or hyphens.

The model generates:

- Display name.
- Description.
- Category.
- Least-privilege tools.
- Recommended thinking level.
- Detailed system instructions.
- Use cases.
- Dispatch guidance.
- A safe, read-only test prompt.

Trusted projects store generated definitions in the nearest `.pi/agents` directory. Other definitions are stored globally in `~/.pi/agent/agents`.

Existing names require confirmation before replacement or override.

### What the automatic test proves

After creation, the extension runs the stored `test_prompt` with the new definition. It reports whether the child completed successfully.

When `joinMode` is `smart`, it also sends the natural test prompt to the parent model after the menu closes. That second check verifies whether the parent routes the task to the new agent type.

These checks prove basic startup and routing. They do not prove that every future answer will be correct.

### Edit a custom agent

1. Run `/agents`.
2. Choose **Browse definitions**.
3. Select a custom Pi or Claude definition.
4. Choose **Edit settings**.
5. Change the harness, model, thinking level, execution mode, or test prompt.
6. Confirm the update and test.

The editor preserves the Markdown body and unknown frontmatter fields. If the harness changes, harness-specific `args` are removed so Claude arguments cannot become unsafe Pi startup arguments.

The menu does not provide a general prompt or tool editor. Edit the Markdown file directly when changing:

- Description.
- Tools.
- Prompt body.
- Use cases.
- Dispatch guidance.

Then choose **Reload definitions**.

### Delete a custom agent

Custom global and project definitions can be deleted through `/agents` after confirmation.

Deletion refuses:

- Built-ins.
- Files outside the managed agents directory.
- Symlinked configuration paths.
- Symlinked or non-regular definition files.

Deleting an override can reveal a lower-precedence definition with the same name.

## Agent definition format

Global definitions:

```text
~/.pi/agent/agents/*.md
```

Project definitions:

```text
.pi/agents/*.md
```

The nearest project directory wins. Project definitions override global definitions. Global definitions override built-ins. Name matching is case-insensitive.

### Supported fields

| Field | Required | Description |
| --- | --- | --- |
| `name` | No | Defaults to the filename without `.md` |
| `display_name` | No | Human-readable name |
| `description` | Yes | Routing description |
| `category` | No | UI and catalog grouping |
| `tools` | No | Pi built-in tool allowlist |
| `model` | No | Pi canonical model or Claude model alias/ID |
| `thinking` | No | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max` |
| `kind` | No | Harness kind, defaults to `pi` |
| `execution` | No | `pane`, `background`, or `foreground`, defaults to `pane` |
| `args` | No | String array passed to the definition's native harness |
| `enabled` | No | Defaults to `true` |
| `use_cases` | No | Natural examples used in routing metadata |
| `dispatch_guidance` | No | Guidance shown to the parent model |
| `test_prompt` | No | Safe task used for startup and routing tests |

The Markdown body is the agent's instruction prompt.

Supported Pi tools are:

```text
read, bash, edit, write, grep, find, ls
```

### Example: read-only Pi pane agent

```md
---
name: api-explorer
display_name: API Explorer
description: Traces API entry points and request flow without changing files.
category: analysis
tools: read, grep, find, ls
thinking: low
kind: pi
execution: pane
enabled: true
use_cases:
  - Find the handler, service, and persistence path for an endpoint.
dispatch_guidance: Use for focused read-only API reconnaissance.
test_prompt: Read the README and summarize how custom agents are discovered without changing files.
---

Explore the requested API path without modifying files.

Start from the public entry point. Trace calls into services and persistence.
Report concrete file paths, important symbols, and remaining uncertainty.
```

This definition:

- Runs interactively in a sibling Herdr pane.
- Does not require a worktree because every selected Pi tool is read-only.
- Can be focused, read, blocked, and steered.

### Example: headless background Pi implementer

```md
---
name: focused-implementer
display_name: Focused Implementer
description: Implements a scoped change with tests in an isolated checkout.
category: delivery
tools: read, bash, edit, write, grep, find, ls
model: provider/model
thinking: high
kind: pi
execution: background
enabled: true
use_cases:
  - Implement an independent change while the parent continues other work.
dispatch_guidance: Use for focused implementation that does not need interactive pane control.
test_prompt: Inspect the repository and report the safest test command without changing files.
---

Work only inside the isolated checkout provided for this run.

Inspect relevant files before editing. Make the smallest safe change.
Run relevant tests and commit the result. Do not merge, rebase, or remove the worktree.

Report the branch, checkout path, commit, changed files, verification, and remaining uncertainty.
```

Replace `provider/model` with an authenticated model registered in Pi.

This definition:

- Runs with `pi --print`.
- Creates no Herdr pane.
- Uses the background scheduler.
- Receives a Git worktree because it has write-capable tools.
- Can be stopped, but not focused or steered after startup.

### Example: Claude pane reviewer

```md
---
name: claude-reviewer
display_name: Claude Reviewer
description: Reviews focused changes for correctness and regressions.
category: quality
tools: read, grep, find, ls
model: sonnet
thinking: high
kind: claude
execution: pane
enabled: true
use_cases:
  - Review a completed implementation before merge.
dispatch_guidance: Use for an independent Claude review in an interactive pane.
test_prompt: Review the README structure and list one concrete improvement without changing files.
---

Review the requested change without modifying files.

Inspect the diff and surrounding code. Prioritize actionable findings by severity.
For each finding, include the file, impact, and a concrete fix.
If there are no findings, state what you checked and the remaining risk.
```

Claude pane definitions receive their instructions in the submitted task. Native `args` are passed after Herdr's `agent start --` boundary.

### Example: Claude headless foreground agent

```md
---
name: claude-docs
display_name: Claude Documentation
description: Updates focused documentation and verifies the result.
category: documentation
tools: read, bash, edit, write, grep, find, ls
model: sonnet
thinking: medium
kind: claude
execution: foreground
enabled: true
dispatch_guidance: Use for documentation work that should finish before the parent continues.
test_prompt: Read the README quick start and summarize it without changing files.
---

Update only the requested documentation in the isolated checkout.
Keep examples accurate and concise. Run the relevant checks and commit the change.
Never merge, rebase, or remove the checkout.

Report the branch, checkout path, commit, changed files, and verification.
```

Headless Claude receives:

- `--print`
- `--no-session-persistence`
- `--disable-slash-commands`
- Mapped Claude tool names
- The configured model and effort
- Permission bypass flags

Use headless Claude only with repositories and instructions you trust.

### Model and thinking behavior

Pi model precedence is:

1. Per-call `model`, when `allowCallerModelOverride` is enabled.
2. `agentModels` settings override.
3. Definition `model`.
4. Parent model.
5. First available authenticated model.

Pi model specs use canonical syntax:

```text
provider/model
```

Claude uses the per-call model, definition model, or Claude's default. Pi's `agentModels` settings map does not configure Claude.

Thinking defaults to the per-call value, then the definition value, then `medium`. Claude maps supported thinking values to its `--effort` option. `off` omits the effort argument.

### Harness arguments

Pi startup arguments are managed by the extension. Definitions may currently add only `--verbose`. Arguments that can change tools, prompts, providers, sessions, extensions, or approval behavior are rejected.

Native pane harnesses receive their definition `args` unchanged. A per-call `kind` override ignores the definition's native arguments.

## Worktrees, review, and merging

### Isolation classification

| Harness and tools | Checkout behavior |
| --- | --- |
| Pi with only `read`, `grep`, `find`, and `ls` | Uses the parent checkout read-only |
| Pi with `bash`, `edit`, or `write` | Requires a Git worktree |
| Claude with any tool set | Requires a Git worktree |
| Any other Herdr kind | Requires a Git worktree |

An empty Pi tool list is treated as read-only.

Write-capable runs fail closed outside a Git repository. There is no fallback that writes in the parent checkout.

### Interactive worktrees

Interactive write-capable runs use Herdr's worktree API:

```text
herdr worktree create
herdr worktree open
```

The manager records:

- Owning repository.
- Base commit.
- Branch.
- Checkout path.
- Workspace identity.
- Exact root pane.

It verifies the checkout and branch against `git worktree list --porcelain` before trusting them.

### Headless worktrees

Headless write-capable runs create a retained checkout at:

```text
<repository-parent>/.herdr-worktrees/<repository-name>/<run-id>
```

The branch is named:

```text
herdr/subagent/<run-id>
```

The child runs with that checkout as its working directory. Herdr environment variables are removed before startup so a headless child cannot accidentally use the parent's `HERDR_PANE_ID` with `herdr --current`.

### What the child must report

Write-capable agents are instructed to:

1. Work only in their checkout.
2. Inspect before editing.
3. Make the smallest safe change.
4. Run relevant tests.
5. Commit their work.
6. Report branch, checkout, commit, changed files, and verification.
7. Leave merging and cleanup to the orchestrator.

The final result includes an authoritative handoff similar to:

```text
Orchestrator worktree handoff:
- repository: /path/to/repository
- checkout: /path/to/.herdr-worktrees/repository/run-123
- branch: herdr/subagent/run-123
- base: abc123
- head: def456
- state: preserved; clean
- instructions: Only the orchestrator may merge this branch...
```

### Review the branch

From the parent checkout:

```sh
git -C "/path/to/repository" diff main...herdr/subagent/run-123
git -C "/path/to/repository" log --oneline main..herdr/subagent/run-123
```

Run any parent-side verification required by the project.

### Merge the branch

Only the parent orchestrator should merge:

```sh
git -C "/path/to/repository" merge herdr/subagent/run-123
```

Resolve conflicts in the parent checkout, not in the child session.

### Clean up the checkout

After a successful merge:

1. Run `/agents`.
2. Open **Active & recent runs**.
3. Select the completed run.
4. Choose **Cleanup checkout**.

Cleanup verifies:

- The checkout is still registered to the owning repository.
- The checkout is still on the expected branch.
- The checkout is clean.
- The path is not the parent checkout.

It runs `git worktree remove` without `--force`. It never deletes the branch.

Manual equivalent:

```sh
git -C "/path/to/repository" worktree remove "/path/to/checkout"
```

Dirty or ambiguous worktrees are preserved. Inspect them instead of force-removing them.

## Settings

Global settings:

```text
~/.pi/agent/subagents.json
```

Project settings:

```text
.pi/subagents.json
```

Default version 2 settings:

```json
{
  "version": 2,
  "maxConcurrent": 4,
  "maxHistory": 100,
  "joinMode": "smart",
  "groupTimeoutMs": 30000,
  "allowCallerModelOverride": true,
  "runTimeoutMs": 1800000,
  "agentModels": {}
}
```

| Setting | Default | Valid values | Purpose |
| --- | ---: | --- | --- |
| `maxConcurrent` | `4` | Integer from 1 to 32 | Maximum active background runs |
| `maxHistory` | `100` | Integer from 1 to 1000 | Maximum retained run records where safe to prune |
| `joinMode` | `smart` | `smart` or `async` | Background result delivery |
| `groupTimeoutMs` | `30000` | Non-negative integer | Time before smart join delivers a partial batch |
| `allowCallerModelOverride` | `true` | Boolean | Whether tool calls may override a model |
| `runTimeoutMs` | `1800000` | Non-negative integer | Per-run timeout in milliseconds |
| `agentModels` | `{}` | Agent-to-model map | Pi model override by agent name |

Set `runTimeoutMs` to `0` to disable run timeouts.

Settings can be saved for:

- The current parent session.
- The current project.
- All projects globally.

Use `/agents`, then choose **Settings**.

### Model override example

```json
{
  "version": 2,
  "agentModels": {
    "Explore": "provider/fast-model",
    "reviewer": "provider/strong-model"
  }
}
```

Version 1 files are migrated to version 2. Obsolete `defaultMaxTurns` and `graceTurns` fields are removed.

### Background result modes

`smart` groups background work from the same parent turn:

- One completed run is delivered after the turn ends.
- Multiple completed runs can be delivered as a batch.
- A partial completed batch is delivered after `groupTimeoutMs`.
- Later runs are delivered individually.

`async` delivers completed background runs individually after the parent turn ends.

Notifications include the run ID, status, model, model source, prompt count, result, error, and worktree handoff when applicable.

## How the code works

### High-level flow

```text
Parent Pi session
    |
    +--> Agent tool
    +--> get_subagent_result
    +--> steer_subagent
    +--> /agents and Ctrl+Shift+A
    |
    v
src/index.ts
    |
    v
SubagentManager
    |
    +--> discover and authorize definition
    +--> resolve harness, model, thinking, and execution
    +--> classify read-only or worktree isolation
    +--> queue background work or start foreground work
    +--> launch Herdr pane or headless process
    +--> capture output and lifecycle state
    +--> close only owned resources
    +--> inspect and preserve worktree
    +--> notify the parent
```

### Code map

| File | Responsibility |
| --- | --- |
| [`src/index.ts`](src/index.ts) | Registers tools, `/agents`, the shortcut, footer status, message rendering, creation, editing, and tests |
| [`src/manager.ts`](src/manager.ts) | Owns run state, scheduling, resume, prompting, blocked states, output capture, pane packing, cleanup, and notifications |
| [`src/types.ts`](src/types.ts) | Shared definition, request, result, settings, thinking, and execution types |
| [`src/builtins.ts`](src/builtins.ts) | Built-in agent catalog and prompts |
| [`src/discovery.ts`](src/discovery.ts) | Loads global and project definition files and applies precedence |
| [`src/definition-files.ts`](src/definition-files.ts) | Safely reads and atomically writes custom definitions |
| [`src/agent-definition.ts`](src/agent-definition.ts) | Generates validated definitions and extracts final result markers |
| [`src/agent-tool-metadata.ts`](src/agent-tool-metadata.ts) | Builds parent-facing routing metadata and guidelines |
| [`src/models.ts`](src/models.ts) | Resolves Pi models and model precedence |
| [`src/herdr.ts`](src/herdr.ts) | Wraps Herdr CLI calls, parses identities, starts agents, and controls panes |
| [`src/worktree.ts`](src/worktree.ts) | Classifies isolation, manages headless worktrees, inspects Git state, and removes clean checkouts |
| [`src/scheduler.ts`](src/scheduler.ts) | Implements bounded FIFO execution and smart-join coordination |
| [`src/settings.ts`](src/settings.ts) | Loads, validates, merges, saves, and migrates settings |
| [`src/rendering.ts`](src/rendering.ts) | Renders footer status, notifications, and tool results |
| [`src/util.ts`](src/util.ts) | Bounded output, readable context extraction, JSON safety, and atomic settings writes |

### Definition discovery

Discovery merges definitions in this order:

1. Built-ins.
2. Global files.
3. Nearest approved project files.

Later sources override earlier sources by case-insensitive name.

Project discovery refuses symlinked `.pi` and `agents` directories. Project definitions also require Pi project trust and explicit approval for the current parent session.

Reloading definitions changes future launches. Live records retain the definition snapshot they started with.

### Run lifecycle

A normal run follows these stages:

1. Validate `prompt`, `description`, and `subagent_type`.
2. Approve a project definition if required.
3. Resolve the definition and per-call overrides.
4. Resolve Pi or Claude model and thinking behavior.
5. Classify the run as read-only or worktree-required.
6. Capture repository root and base commit when isolation is required.
7. Add background runs to the FIFO scheduler. Start foreground runs immediately.
8. Allocate the interactive pane or create the headless worktree.
9. Start the child harness.
10. Submit the task and increment the prompt count.
11. Stream pane progress when a foreground callback is active.
12. Return `blocked`, or wait for `idle` or `done`.
13. Capture and bound the final output.
14. Interrupt aborted runs and close only the owned pane.
15. Inspect the worktree's final commit and dirty state.
16. Append the orchestrator handoff.
17. Mark the run completed, failed, or aborted.
18. Deliver background notification according to the join mode.

Initialization, resume transitions, pane allocation, and finalization are serialized where resource ownership could otherwise race.

### Pane result capture

Pane tasks are asked to place the final Markdown response between run-specific standalone markers.

The manager searches progressively larger terminal snapshots. It uses the final complete marker pair so echoed or partial earlier markers do not replace the real answer.

If a Pi result is incomplete and the definition has `write` or `bash`, the manager asks the child to write its complete answer to a temporary file. Read-only Pi and native harnesses fall back to bounded terminal output because they do not share a portable file-writing contract.

### Headless execution

Headless Pi uses managed arguments for:

- Model.
- Thinking level.
- Tool allowlist.
- System prompt.
- Disabled extensions, skills, templates, context files, approvals, and sessions.
- Print mode.

Headless Claude uses print mode, no session persistence, disabled slash commands, mapped tool names, model, effort, and permission bypass flags.

The manager strips `HERDR_*` variables through `env -u` before launching a headless child. This prevents the process from inheriting the parent's pane and workspace identity.

### Finalization and cleanup

One finalizer owns:

1. Interrupting an aborted child.
2. Closing the exact owned pane.
3. Inspecting the current worktree.
4. Appending handoff metadata.
5. Resolving the terminal run state.

Stop, timeout, shutdown, normal completion, and failures join this finalizer instead of performing competing cleanup.

Herdr pane IDs are read from command responses. The manager never derives them from layout order. If agent ownership cannot be reconfirmed, cleanup fails closed rather than guessing and risking the parent pane.

## Safety model

### Worktrees are not sandboxes

A worktree gives each write-capable agent a separate Git checkout and branch. It does not block absolute paths, network access, or commands outside the checkout.

An agent with shell access can still address other files if its harness permits that operation. The system prompt tells agents not to leave the checkout, but prompts are not OS-level enforcement.

Review changes before merging.

### Definitions are executable instructions

Global and project definitions can contain prompts and native harness arguments.

- Approve project definitions only in trusted repositories.
- Install global definitions only from sources you trust.
- Inspect `args` before running native harnesses.
- Keep generated test prompts read-only and self-contained.

### Pi child restrictions

Pi children receive a managed tool allowlist and startup configuration. Child extensions, skills, prompt templates, context files, approvals, and sessions are disabled.

Pi definition arguments are intentionally restricted so a definition cannot replace managed safety flags.

### Claude behavior

Headless Claude receives mapped tool restrictions and permission bypass flags. Use it only in trusted repositories.

Claude pane definitions receive their prompt and native arguments through Herdr. The extension does not construct the same headless Claude tool mapping for an interactive pane.

### Parent resource protection

The extension refuses to:

- Claim or close the caller pane.
- Explicitly swap the caller pane while packing agents.
- Treat an unidentified pane as owned.
- Remove the parent checkout.
- Remove a dirty worktree.
- Force-remove a worktree.
- Remove an active run record.
- Treat an unknown Herdr lifecycle state as completion.

### Filesystem mutations

Custom definition creation, editing, and deletion check managed paths and reject symlinks or non-regular targets. Writes use a mode `0600` temporary file and atomic rename.

Worktree cleanup verifies repository registration and branch identity immediately before removal.

### Output limits

Individual results are capped at 50 KiB. Diagnostics and notification batches have separate bounds.

This keeps one verbose child from flooding the parent context. It also means agents should put decisions, changed files, tests, and unresolved risks near the end of a concise final report.

## Troubleshooting

### Pane execution says Herdr is unavailable

The selected definition uses `execution: pane`, but the parent is not in a managed Herdr pane.

Check:

```sh
printf 'HERDR_ENV=%s\n' "${HERDR_ENV:-}"
printf 'workspace=%s\n' "${HERDR_WORKSPACE_ID:-}"
printf 'pane=%s\n' "${HERDR_PANE_ID:-}"
```

Start Pi inside Herdr, or change the custom definition to headless Pi or Claude execution.

### Herdr does not recognize Pi

```sh
herdr integration install pi
herdr integration status
```

Restart the relevant Herdr session if the installed integration remains stale.

### A headless process cannot start

Check the executable:

```sh
command -v pi
command -v claude
```

Headless definitions must use:

```yaml
kind: pi
```

or:

```yaml
kind: claude
```

Other harness kinds are pane-only.

### A write-capable run fails before queueing

Write-capable agents require a Git repository because the manager captures the base commit before execution.

Check:

```sh
git rev-parse --show-toplevel
git rev-parse HEAD
```

Use a read-only Pi definition if the task does not require changes.

### Pi model resolution fails

Use canonical Pi model syntax:

```text
provider/model
```

Confirm that the model is registered and authenticated in Pi. Use `/agents` to configure a definition model or settings override.

### Claude model resolution fails

Use a model alias or full model ID accepted by your installed Claude CLI:

```sh
claude --help
```

Pi's `agentModels` settings map does not configure Claude definitions.

### A definition is ignored

Check the discovery rules:

- `description` must be non-empty.
- `kind` must be supported.
- `execution` must be `pane`, `background`, or `foreground`.
- Headless definitions must use Pi or Claude.
- `thinking` must use a supported level.
- `enabled` must be Boolean.
- `args` must be a string array.
- `use_cases` must be a string array.
- Tool names must be supported.

Run `/agents`, then choose **Reload definitions**. Discovery warnings appear as Pi notifications.

### A project agent is missing

Confirm:

1. The file is under the nearest `.pi/agents` directory.
2. Pi trusts the project.
3. `/agents` → **Project trust** has approved project agents for this session.

Revoking project agents also prevents a historical project run from resuming until approval is granted again.

### A run is blocked

Use `/agents` or `Ctrl+Shift+A` to inspect the interactive run. Resolve the child UI, then steer or wait.

Do not call `resume` on a blocked run. It still owns a live child session.

### A headless run cannot be focused, read live, or steered

This is expected. Headless children have no Herdr pane or live agent target.

You can:

- Stop the run.
- Wait for the final buffered output.
- Resume it with another prompt after it reaches a terminal state.

### Worktree cleanup is refused

The manager refuses cleanup when the checkout is dirty, unregistered, on the wrong branch, ambiguously created, or still active.

Inspect it:

```sh
git -C "/path/to/repository" worktree list --porcelain
git -C "/path/to/checkout" status --short
git -C "/path/to/checkout" branch --show-current
```

Preserve dirty work. Do not bypass the check with `--force`.

### A result is incomplete

Pane output can be limited by terminal alternate-screen behavior. The manager retries larger snapshots and uses a temporary-file fallback for capable Pi agents.

Keep child final reports concise. Ask the agent to include the result inside the requested marker block.

### A run timed out

The default timeout is 30 minutes:

```json
{
  "runTimeoutMs": 1800000
}
```

Set another non-negative value through `/agents`. Use `0` to disable the timeout.

Timeout aborts the active command, attempts to interrupt and close the exact owned pane, inspects the worktree, and preserves the handoff.

### A pane remains after failure

The manager closes only a pane it can prove belongs to the run. If Herdr cannot reconfirm ownership, diagnostics record the failure and cleanup avoids guessing.

Inspect the run and Herdr state manually before closing anything:

```sh
herdr agent list
herdr pane list --workspace "$HERDR_WORKSPACE_ID"
```

## Development

Install dependencies:

```sh
npm install
```

Typecheck:

```sh
npm run typecheck
```

Run all tests:

```sh
npm test
```

The scripts verify Node.js 22.19.0 or newer before running.

The package has no separate build step. Pi loads [`src/index.ts`](src/index.ts) from the `pi.extensions` entry in [`package.json`](package.json).

### Test coverage

The test suite covers:

- Definition generation and validation.
- Safe definition file serialization.
- Global and project discovery.
- Model precedence.
- Tool schemas and routing metadata.
- FIFO scheduling and smart join.
- Herdr command parsing and pane ownership.
- Compact pane packing and concurrent allocation.
- Foreground and background lifecycle behavior.
- Blocked runs and resume behavior.
- Headless Pi and Claude execution paths.
- Worktree creation, identity checks, handoff, and cleanup.
- Footer and notification rendering.
- Output truncation and result marker parsing.

Relevant test files are under [`test/`](test/).

## License

[MIT](LICENSE)
