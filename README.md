# Windows Agent Orchestrator (WAO)

[![version](https://img.shields.io/badge/version-v0.18.0-2f2f2f?style=flat-square)](docs/changelog-2026-12-23-v0.18.0.md)
[![license](https://img.shields.io/badge/license-Apache--2.0-2f2f2f?style=flat-square)](LICENSE)
[![commits](https://img.shields.io/github/commit-activity/t/DrDexter6000/windows-agent-orchestrator?style=flat-square&color=2f2f2f)](https://github.com/DrDexter6000/windows-agent-orchestrator/commits/main)
[![last commit](https://img.shields.io/github/last-commit/DrDexter6000/windows-agent-orchestrator?style=flat-square&color=2f2f2f)](https://github.com/DrDexter6000/windows-agent-orchestrator/commits/main)

English · [简体中文](README.zh-CN.md)

**Keep your agent. Hire the rest.**

WAO lets the agent you already use (Claude Code, Codex, Antigravity, OpenCode, any MCP host)
hand work to Claude Code, Codex, Antigravity CLI, GLM, Kimi and DeepSeek workers on your own
Windows machine. Each worker runs in its vendor's own harness and uses the subscriptions and
quota you already have. **The agent you know best keeps working for you. WAO works for that
agent.**

> **Start here:** point your agent at this repo and say *"install WAO by following
> [`AGENT_ONBOARDING.md`](AGENT_ONBOARDING.md)"*. One worker is enough to begin.

Windows-native, no Docker or WSL · two production dependencies

## Why WAO

### Your host, extended. Not replaced.

Your host is the app your Lead agent runs in. Most of the orchestrators I looked at wanted to
be the new one: a big standalone program you move into. Moving in means giving up the app you
know, then waiting for the new one to catch up every time your old host ships a feature.

WAO leaves alone what your host already does well and adds only what it lacks: workers from
other vendors, a separate worktree for each delivery, a record you can check, and progress
across projects. That gives you:

- **Nothing to give up.** Chat, editing, remote control and computer use stay where they are.
- **No new app to learn.** To hand off work, tell your Lead. To check progress, look at the
  [dashboard](#a-dashboard-that-lives-in-your-host) docked beside the chat.
- **Host upgrades keep coming.** When the vendor ships something new, you can use it right away,
  without waiting for WAO to rebuild it.
- **No lock-in.** Switch hosts, and your workers, run history and dashboard stay the same.

WAO itself stays small: an MCP server with 17 MCP tools, plus a CLI.

### AaaU: Agent as a User

SaaS is built for people. WAO is built for your Lead agent, so I made an agent its Chief
Experience Officer. It uses WAO to build WAO: when something gets in its way, it files a
complaint, dispatches workers to fix it, and goes back to work with a better tool.

WAO has been improving through daily use since June 2026. The toolset has shrunk from 23 to 17,
and the rules the agent once had to memorize are now defaults, or error messages that say what
to do next. Your agent starts where mine left off. A human still sets the direction and decides
what ships.

### Every model in its own harness

Every vendor tunes its harness for its own models: prompts, tools, caching, permissions. WAO
drives those harnesses directly instead of imitating them: Claude Code, Codex CLI, ZCode for
GLM, the Kimi desktop web channel, DeepSeek over ACP, MiniMax Code, the Google Antigravity
CLI. Workers use their own subscriptions or API quota, and their own context instead of your
Lead's. 7 backend adapters are supported.

<!-- lanes:start -->
<details>
<summary>Preconfigured lanes (model + harness)</summary>

Versions are the ones last verified on the maintainer's machine.

| Lane | Model | Harness |
|---|---|---|
| glm-flash | GLM-5.3-Flash | ZCode 4.2.1 |
| glm-pro | GLM-5.4 | ZCode 4.2.1 |
| kimi | k3.1-pro | Kimi Code 2.10.2 |
| kimi-flash | k3.2-flash | Kimi Code 2.10.2 |
| astra | gpt-6.3-astra | Codex CLI 0.179.0 |
| sol | gpt-6.2-sol | Codex CLI 0.179.0 |
| deepseek-pro | deepseek-v4-pro | dsh 0.2.2-rc.5 |
| deepseek-flash | deepseek-flash | dsh 0.2.2-rc.5 |
| opus | claude-opus-5-6 | Claude Code 2.1.356 |
| fable | claude-fable-5-2 | Claude Code 2.1.356 |
| sonnet | claude-sonnet-5-6 | Claude Code 2.1.356 |
| minimax | MiniMax-M4 | MiniMax Code 0.8.7 |
| carbon | gemini-4-carbon | Antigravity CLI 1.6.2 |
| neon | gemini-4-neon | Antigravity CLI 1.6.2 |
| helium | gemini-helium | Antigravity CLI 1.6.2 |
| sonnet-agy | claude-sonnet-5-5 | Antigravity CLI 1.6.2 |
| opus-agy | claude-opus-5-5 | Antigravity CLI 1.6.2 |

</details>
<!-- lanes:end -->

### Cheap hands, sharp eyes, a council on call

Different model families make different mistakes. Let a cheaper model do the work and a
stronger one check it, or ask several families the same question with `run_consult`. You get
every answer in full, not blended into a summary, and your Lead makes the call. `wao lanes`
tells you on one screen who to send for each kind of work right now: it follows the routes you
wrote, adjusted for quota left, shared quota pools and peak hours; going off the route takes a
written reason. Why mixing models helps: [OpenRouter
Fusion](https://openrouter.ai/blog/announcements/fusion-beats-frontier),
[Mixture-of-Agents](https://arxiv.org/abs/2406.04692).

![Sample data: the quota cards on the lanes page. Kimi's weekly quota is in surplus, marked in quiet green; Claude is being used faster than time passes, marked with an orange gap and "ahead"](docs/assets/quota-cards-en.webp)

<sub>(Just a sketch here; the dashboard is covered in full under "A dashboard that lives in your host".)</sub>

### Tide Routing: more work at high tide, less as it ebbs

Each kind of work (coding, frontend and design, images, plan review, delivery review) has a route you
write: a standing rotation pool plus an escalation pool for hard cases. WAO takes each subscription's latest
quota reading (the one `wao lanes` and the dashboard take) and orders lanes by tide:

- **Surplus** (at the average pace it would still have at least a day's worth left at reset): goes
  first, and surplus lanes in the escalation pool join the rotation, so subscription quota does not
  expire unused.
- **Normal**: taken the way the route says: always the first usable lane, or in turn.
- **Tight**: moves back so other providers take the work.
- **Peak hours, held, exhausted**: skipped; if the whole route is unusable, your fallback route takes over.

```mermaid
flowchart LR
  T["A task"] --> R["Its route<br/>rotation + escalation pools"]
  R --> Q{"Tide right now"}
  Q -- "surplus" --> F["First<br/>surplus escalation lanes join"]
  Q -- "normal" --> N["Taken per the route"]
  Q -- "tight" --> S["Move back"]
  Q -- "peak / held / exhausted" --> X["Skip<br/>none left: fallback route"]
  F & N & S --> P["wao lanes<br/>who to send + why"]
  P --> L["Lead dispatches<br/>off-route needs a reason"]
```

### Work comes back with a receipt

A delivery task runs in its own git worktree and comes back as a commit, along with the
results of the checks your Lead asked for. You or your Lead decide whether to merge; WAO never
does it for you. Every run is written to a transcript, and the transcript is what counts, not
what any agent remembers. WAO watches, packages and presents; it does not supervise, accept or
decide. That is its constitution, written down in [`docs/01-prd.md`](docs/01-prd.md) §0.

## How a delivery goes

1. Your Lead checks the workers and lanes (`lead_preflight`) and dispatches a clearly scoped task (`run_dispatch`).
2. It waits and watches (`run_await_result`, `run_activity`) while the worker runs in its own worktree.
3. It reads the delivery and its check results (`run_delivery`, `run_delivery_review`), and can ask a council first.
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

<sub>\* This is the standard path, not a fixed one; your Lead adapts it to the task. Councils are not just for deliveries either: before any work starts, you can **brainstorm** a plan or a task brief with other model families.</sub>

Non-delivery runs, stopping, continuing and correcting a run: [`SKILL.md`](SKILL.md).

## A dashboard that lives in your host

The dashboard is a local, read-only web page, designed for a narrow pane first. Open it in your
host's built-in browser and it's a natural side panel: talk to your Lead on the left, see where
the work stands on the right. Switch hosts and the dashboard stays the same.

![Sample data: three host windows, each with the WAO dashboard docked on the right (Lanes, Projects, History)](docs/assets/dashboard-in-host-en.webp)

The home page is your lanes: how much quota each subscription has left, and which lanes are at
work. The tick on a quota bar is the time left until it resets; a bar that ends short of its tick
is being used up too fast; one that would still have more than a day's worth left at reset at the
average pace is marked "Surplus" in quiet green. The Projects page has one row per project. Open a row to see how far
along each task is; orange means it is waiting for your Lead. The History page adds up the past day,
week or month, token usage included.

Wide screens work too. Open any task to see its brief, activity and deliverable. Start it with
`npm run cli -- dashboard` in the WAO folder; your Lead can do it for you.

![Sample data: the Lanes page on a wide screen, quota per subscription above, running tasks below](docs/assets/dashboard-wide-en.webp)

## Built by using it

The orchestrator I used to rely on was a heavyweight standalone app, with its own full UI,
remote control and more. It also kept its state machine in prompts, and one upgrade broke the
whole thing. In mid-June 2026 I went looking for a replacement. Most of what I found was the
same kind of app, meant to replace the host I worked best in. I wanted a layer that would add
to my host and get more out of it. Nothing fit, so I built my own, and the first public commit
landed on 2026-06-29.

As of 2026-12-23:

- about 360 batches of work, each following the same steps: task brief, delivery, cross-family
  review, full test run on Windows, Lead decision
- 2,100+ commits, 450 test files
- about 480 technical-debt items logged along the way; 35 are still open, 13 of them
  deliberate design limits

## What's new in v0.18.0 (2026-12-23)

- **Tide Routing** — lanes are now picked from the routes you write: WAO works out from current quota who should take each kind of work and why, and `wao lanes` shows it on one screen; dispatches and review seats that leave the route need a one-line reason.
- **Workers can stop and ask** — a delivery worker that hits a real conflict stops with a question; the Lead answers by continuation, and the dashboard and statistics count it as a question, not a failure.
- **New lane `kimi-flash`** (Kimi K3.2 Flash, native image and video input); `opus` and `sonnet` move to 5.6; `helium` replaces `hydrogen`.
- **`wao key set`** stores an API key from hidden input; **`wao runs gate --run -- <command>`** queues the host's own long test run with delivery verification instead of colliding with it.
- Upgrade notes and full changelog: [`docs/changelog-2026-12-23-v0.18.0.md`](docs/changelog-2026-12-23-v0.18.0.md). The old lane rules (`ownerRules`, ratings, cost tiers) no longer apply; read this before upgrading.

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
