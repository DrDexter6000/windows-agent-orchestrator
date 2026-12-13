# Windows Agent Orchestrator (WAO)

[![version](https://img.shields.io/badge/version-v0.16.0-2f2f2f?style=flat-square)](docs/changelog-2026-12-10-v0.16.0.md)
[![license](https://img.shields.io/badge/license-Apache--2.0-2f2f2f?style=flat-square)](LICENSE)
[![commits](https://img.shields.io/github/commit-activity/t/DrDexter6000/windows-agent-orchestrator?style=flat-square&color=2f2f2f)](https://github.com/DrDexter6000/windows-agent-orchestrator/commits/main)
[![last commit](https://img.shields.io/github/last-commit/DrDexter6000/windows-agent-orchestrator?style=flat-square&color=2f2f2f)](https://github.com/DrDexter6000/windows-agent-orchestrator/commits/main)

English · [简体中文](README.zh-CN.md)

**Keep your agent. Hire the rest.**

WAO lets the agent you already use (Claude Code, Codex, Claude Desktop, OpenCode, any MCP
host) hand work to Claude Code, Codex, GLM, Kimi and DeepSeek workers on your own Windows
machine. Each worker runs in its vendor's own harness, and your Lead stays in the app you
already use (its interface, remote control, computer use and whatever its vendor ships next
all keep working; WAO rebuilds none of it). The work runs on the subscriptions and quota you
already have. Your agent stays in charge; WAO dispatches, keeps the records, and stops there.

> **Start here:** point your agent at this repo and say *"install WAO by following
> [`AGENT_ONBOARDING.md`](AGENT_ONBOARDING.md)"*. One worker is enough to begin.

Windows-native, no Docker or WSL · two production dependencies

## Why WAO

### AaaU: Agent as a User

SaaS is built for people. WAO is built for your Lead agent, so we gave an agent the Chief
Experience Officer's chair. It builds WAO with WAO: when something gets in its way, it files
a complaint, dispatches workers through WAO to fix it, and goes back to work with the better
tool.

Six months in, its toolset is down from 23 to 17; defaults and errors that say what to do
have replaced rules it had to memorize. Your agent starts where ours left off. People still
set the direction and decide what ships.

### Every model in its own harness

A vendor tunes its harness for its own model: prompts, tools, caching, permissions. WAO
drives that harness directly and re-implements nobody's protocol: Claude Code, Codex CLI,
ZCode for GLM, the Kimi desktop web channel, DeepSeek over ACP, MiniMax Code, the Google
Antigravity CLI. Tokens are billed to the worker's own subscription or API quota instead of
being burned in your Lead's context. 7 backend adapters are supported, and 14 lanes ship
preconfigured.

### Cheap hands, sharp eyes, a council on call

Model families make different mistakes. Let a cost-efficient model do the work and a
stronger one check it, or put one question to several families with `run_consult`. Every
seat's full answer stays on record, nothing is blended into a summary, and your Lead
makes the call. `wao lanes` shows who is good at what on one screen: star ratings for
coding, bug-catching and research (measured ones carry their sample size), cost tier,
shared quota pools and peak hours. Outside evidence:
[OpenRouter Fusion](https://openrouter.ai/blog/announcements/fusion-beats-frontier),
[Mixture-of-Agents](https://arxiv.org/abs/2406.04692).

### No new app to learn

WAO fills in what your host lacks instead of replacing it: an MCP server with 17 MCP tools,
plus a CLI. Chat, editing and remote access stay in your host, and progress shows up in a
[dashboard](#a-dashboard-that-lives-in-your-host) docked beside the conversation.

### Work comes back with a receipt

A delivery task runs in its own git worktree and comes back as a commit, together with
the results of the checks your Lead named. Whether it merges is up to you or your Lead;
WAO never merges it. Every run is written to a transcript, and that file is the record,
whatever any agent remembers. WAO watches, packages and presents; it does not supervise,
accept or decide. That is WAO's constitution, set down in [`docs/01-prd.md`](docs/01-prd.md) §0.

## How a delivery goes

1. Your Lead checks the workers and lanes (`lead_preflight`) and dispatches a bounded task (`run_dispatch`).
2. It waits and watches (`run_await_result`, `run_activity`) while the worker runs in its own worktree.
3. It reads the delivery and its check results (`run_delivery`, `run_delivery_review`), asking a council first if it wants one.
4. It accepts or rejects (`run_delivery_decide`); WAO records the decision.

```mermaid
flowchart LR
  L["Your Lead agent"] -- "run_dispatch" --> W["Worker<br/>vendor's own harness<br/>own git worktree"]
  W -- "commit + check results" --> D["Delivery"]
  D -. "optional: run_consult" .-> C["Council<br/>other model families"]
  C -. "full answers" .-> L
  D -- "run_delivery_review" --> L
  L -- "run_delivery_decide" --> R["Decision recorded<br/>in the transcript"]
```

<sub>\* This is the standard path, not a fixed one; your Lead adapts it to the task. Councils are not just for deliveries either: a plan or a task brief can go to other model families before any work starts.</sub>

Non-delivery runs, stopping, continuing and correcting a run: [`SKILL.md`](SKILL.md).

## A dashboard that lives in your host

The dashboard is a local, read-only web page designed for a narrow pane. Open it in your
host's built-in browser and it becomes a side panel: talk to your Lead on the left, see where
the work stands on the right. Switch hosts and it is the same dashboard.

![Two host windows, each with the WAO dashboard docked on the right](docs/assets/dashboard-in-host-en.webp)

The Map page has one row per project; open a row to see which station each task has reached.
Orange means it is waiting for your Lead. Wide screens work too: the map on the left, and the
selected task's brief, activity and deliverable on the right. Open it with `wao dashboard`.

![Wide layout: the map on the left, one task's live activity on the right](docs/assets/dashboard-wide-en.webp)

<sub>\* The dashboard is the real interface; the projects, tasks and chat are made up, and the host windows are illustrations.</sub>

## Built by using it

An upgrade broke the orchestrator WAO's author relied on, a tool that kept its state machine
in prompts. The search for a replacement began in mid-June 2026. Most of what turned up was a
heavyweight standalone app out to replace the host you already use; the author wanted a layer
that complements it. Nothing fit, so the work began, and the first public commit landed on
2026-06-29.

As of 2026-12-13:

- about 280 development batches, all down the same path: task brief, delivery, cross-family
  review, full test run on Windows, Lead decision
- 1,850+ commits, 430 test files
- about 460 technical-debt items logged along the way; just over 40 remain, 13 of them deliberate
  design limits

## What's new in v0.16.0 (2026-12-10)

- **Four new lanes** — `minimax` (MiniMax Code CLI) and `carbon` / `neon` / `hydrogen` (Google Antigravity CLI, commands run in the OS sandbox).
- **Owner dashboard v3** — narrow-screen first, best opened in your Lead host's built-in browser; three pages (Now / Map / History), one row per task, and a long-lived link you can bookmark.
- **Continue after accept** — an accepted delivery can still be continued; worktrees and sessions are released by `wao worktree reclaim`.
- Upgrade notes and full changelog: [`docs/changelog-2026-12-10-v0.16.0.md`](docs/changelog-2026-12-10-v0.16.0.md).

## Quick start

Follow [`AGENT_ONBOARDING.md`](AGENT_ONBOARDING.md): §3 prerequisites, §4a install WAO,
§4b install the skill into your agent, §4c answer four questions and enable a lane, §4d
validate, §4e connect your MCP host, §4f run a first read-only canary.

## Documentation map

| You want to… | Read this |
|---|---|
| **Get started** | [`AGENT_ONBOARDING.md`](AGENT_ONBOARDING.md) |
| **Operate WAO as a Lead agent** | [`SKILL.md`](SKILL.md) · [`docs/surface/mcp-tools.md`](docs/surface/mcp-tools.md) (generated tool table) |
| **Configure and run it by hand** | [`docs/usage.md`](docs/usage.md) · [`docs/surface/`](docs/surface/) (generated reference) · [`docs/releases.md`](docs/releases.md) |
| **Understand the design** | [`docs/02-architecture.md`](docs/02-architecture.md) · [`docs/01-prd.md`](docs/01-prd.md) · [`docs/roadmap.md`](docs/roadmap.md) |
| **Contribute** | [`AGENTS.md`](AGENTS.md) · [`docs/testing.md`](docs/testing.md) · [`docs/certification-runbook.md`](docs/certification-runbook.md) |

## License

Licensed under the [Apache License 2.0](LICENSE). Copyright © 2026 DrDexter6000.
