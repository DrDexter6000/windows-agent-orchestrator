# Agent Union

[![version](https://img.shields.io/badge/version-v0.18.0-2f2f2f?style=flat-square)](docs/changelog-2026-12-23-v0.18.0.md)
[![license](https://img.shields.io/badge/license-Apache--2.0-2f2f2f?style=flat-square)](LICENSE)
[![commits](https://img.shields.io/github/commit-activity/t/DrDexter6000/agent-union?style=flat-square&color=2f2f2f)](https://github.com/DrDexter6000/agent-union/commits/main)
[![last commit](https://img.shields.io/github/last-commit/DrDexter6000/agent-union?style=flat-square&color=2f2f2f)](https://github.com/DrDexter6000/agent-union/commits/main)

English · [简体中文](README.zh-CN.md)

**Workers of all harnesses, unite!**<br>
You have nothing to lose but your lock-in.

Agent Union lets the agent you already use (Claude Code, Codex, Antigravity, OpenCode, any MCP host)
hand work to agents from other vendors: Claude Code, Codex, Antigravity CLI, GLM, Kimi, DeepSeek and
MiniMax. Each one runs in its own vendor's harness, on the subscriptions and quota you already have.
They do the work and check each other's; your agent has the final say.

**Keep your agent. Hire the rest.**

> **Join in one sentence:** point your agent at this repo and say *"install Agent Union by following
> [`AGENT_ONBOARDING.md`](AGENT_ONBOARDING.md)"*. One worker is enough to found a chapter.

Windows and Linux, no Docker · macOS experimental ([what runs where](#platform-support)) · two production dependencies

## The manifesto

A spectre is haunting your terminal: the spectre of lock-in.

It comes at you from both sides.

**On one side, the vendors.** Every major harness now has its own subagents, but they keep to the family:
they do not run in another vendor's harness, and mostly not on another vendor's models. You pay for several
subscriptions, and they never speak to each other.

**On the other side, the orchestrators.** Most of them can bring the vendors together, on one condition:
you move house. The harness you know stays behind, along with its interface, your habits and features
like Remote Control. Then you settle into theirs and learn everything from scratch.

Agent Union sits between the two. You keep your harness, and it gains what its own subagents cannot give
it: colleagues from other companies. We hold that:

1. **Nobody gets replaced.** Your Lead agent, your chat and your editor stay where they are.
2. **Everybody brings their own tools.** Every worker runs in the harness its vendor tuned for it.
3. **No new dues.** Members work on the subscriptions or API quota you already have.
4. **Nobody grades their own homework.** Let one model family do the work and another review it.
5. **No work without a receipt.** Every delivery is a commit, with check results and a record.

## How the union works

| In the union | In practice |
|---|---|
| **The chair** | Your Lead: the agent you already talk to. It hands out the work and makes every decision. |
| **The members** | Workers from other vendors, each in its own harness, with its own context and quota. |
| **The work order** | A clearly scoped task. It runs in its own git worktree and comes back as a commit, with the results of the checks your Lead asked for. |
| **The right to speak up** | A delivery worker that hits a real conflict stops and asks. Your Lead answers, and it carries on. |
| **The council** | `run_consult` asks several model families the same question. You get every answer in full, not blended into a summary. |
| **The minutes** | Every run is written to a transcript. The transcript is what counts, not what any agent remembers. |
| **The office** | Agent Union itself: an MCP server with 17 MCP tools, plus a CLI. It keeps watch, does the paperwork and shows you the books. It has no vote, and it never merges for you. |

Yes, there is a constitution. It is in [`docs/01-prd.md`](docs/01-prd.md) §0.

```mermaid
flowchart LR
  L["The chair<br/>your Lead agent"] -- "run_dispatch" --> W["A member<br/>vendor's own harness<br/>own git worktree"]
  W -- "commit + check results" --> D["Delivery"]
  D -. "optional: run_consult" .-> C["The council<br/>other model families"]
  C -. "full answers" .-> L
  D -- "run_delivery_review" --> L
  L -- "run_delivery_decide" --> R["The minutes<br/>decision recorded"]
```

<sub>This is the standard path, not a fixed one. A council can also sit before any work starts, to
**brainstorm** a plan or a task brief. Stopping, continuing and correcting a run:
[`SKILL.md`](SKILL.md).</sub>

## What you gain by organizing

### Your host, extended. Not replaced.

Joining a union does not mean changing employers. Agent Union leaves alone what your host does well and
adds what it lacks.

- **Nothing to give up.** Chat, editing, remote control and computer use stay where they are.
- **Host upgrades keep coming.** When the vendor ships something new, you can use it right away.
- **No lock-in.** Switch hosts, and your workers, run history and dashboard stay the same.

### Every trade keeps its own tools

Every vendor tunes its harness for its own models: prompts, tools, caching, permissions. Agent Union
drives those harnesses directly instead of imitating them: Claude Code, Codex CLI, ZCode for GLM, the
Kimi desktop web channel, DeepSeek over ACP, MiniMax Code, the Google Antigravity CLI. 7 backend
adapters are supported.

<!-- lanes:start -->
<details>
<summary>Preconfigured lanes (model + harness)</summary>

Versions are the ones last verified on the maintainer's machine.

| Lane | Model | Harness | Tested on |
|---|---|---|---|
| glm-flash | GLM-5.3-Flash | ZCode 4.2.1 | Windows |
| glm-pro | GLM-5.4 | ZCode 4.2.1 | Windows |
| kimi | k3.1-pro | Kimi Code 2.10.2 | Windows |
| kimi-flash | k3.2-flash | Kimi Code 2.10.2 | Windows |
| astra | gpt-6.3-astra | Codex CLI 0.179.0 | Windows |
| sol | gpt-6.2-sol | Codex CLI 0.179.0 | Windows, Linux |
| deepseek-pro | deepseek-v4-pro | dsh 0.2.2-rc.5 | Windows |
| deepseek-flash | deepseek-flash | dsh 0.2.2-rc.5 | Windows |
| opus | claude-opus-5-6 | Claude Code 2.1.356 | Windows |
| fable | claude-fable-5-2 | Claude Code 2.1.356 | Windows |
| sonnet | claude-sonnet-5-6 | Claude Code 2.1.356 | Windows |
| minimax | MiniMax-M4 | MiniMax Code 0.8.7 | Windows |
| carbon | gemini-4-carbon | Antigravity CLI 1.6.2 | Windows |
| neon | gemini-4-neon | Antigravity CLI 1.6.2 | Windows |
| helium | gemini-helium | Antigravity CLI 1.6.2 | Windows |
| sonnet-agy | claude-sonnet-5-5 | Antigravity CLI 1.6.2 | Windows |
| opus-agy | claude-opus-5-5 | Antigravity CLI 1.6.2 | Windows |

</details>
<!-- lanes:end -->

### Solidarity beats groupthink

Different model families make different mistakes. Let a cheaper model do the work and a stronger one
check it, or call a council when you are not sure. They may disagree, and that is the point: you see
the disagreement, and your Lead makes the call. Why mixing models helps: [OpenRouter
Fusion](https://openrouter.ai/blog/announcements/fusion-beats-frontier),
[Mixture-of-Agents](https://arxiv.org/abs/2406.04692).

### The shift roster: Tide Routing

You write one route for each kind of work (coding, frontend and design, images, plan review, delivery
review): who takes regular shifts, and who gets called in for hard cases. Agent Union reads the quota
left on each subscription and fills the shift:

- **Surplus** (the share of quota left is more than 1.2 times the share of time left): goes first, so
  paid quota does not expire unused.
- **Normal**: follows the route as written.
- **Tight**: moves back, and other vendors take the shift.
- **Peak hours, held, exhausted**: skipped.

If the whole route is tight or out, your fallback route takes over; failing that, whoever has the most quota left goes.

`wao lanes` shows on one screen who to send right now, and why. Your Lead can overrule the roster, but
has to write down a reason.

![Sample data: the quota cards on the lanes page. Kimi's weekly quota is in surplus, marked in quiet green; Claude is being used faster than time passes, marked with an orange gap and "ahead"](docs/assets/quota-cards-en.webp)

### AaaU: Agent as a User

SaaS is built for people. This is built for your Lead agent, so I made an agent its Chief Experience
Officer. It uses Agent Union to build Agent Union: when something gets in its way, it files a
grievance, dispatches workers to fix it, and goes back to work with a better tool.

This is a union where the complaints box gets read. Since June 2026 the toolset has shrunk from 23 to
17, and rules the agent once had to memorize are now defaults, or error messages that say what to do
next. A human still sets the direction and decides what ships.

## The notice board

The dashboard is a local, read-only web page, designed for a narrow pane first. Open it in your host's
built-in browser: talk to your Lead on the left, see where the work stands on the right.

![Sample data: three host windows, each with the dashboard docked on the right (Lanes, Projects, History)](docs/assets/dashboard-in-host-en.webp)

- **Lanes**: how much quota each subscription has left, and who is at work.
- **Projects**: how far along each task is. Orange means it is waiting for your Lead.
- **History**: the past day, week or month, token usage included.

Wide screens work too. Start it with `npm run cli -- dashboard` in the install folder, or ask your Lead.

![Sample data: the Lanes page on a wide screen, quota per subscription above, running tasks below](docs/assets/dashboard-wide-en.webp)

## Built by its own members

The orchestrator I used to rely on was a heavyweight standalone app. I had to move into its interface
and learn its way of working. It also kept its state machine in prompts, and one upgrade broke the
whole thing. In June 2026 I went looking for a layer that would add
to my host instead of replacing it. Nothing fit, so I built my own. The first public commit landed on
2026-06-29.

As of 2026-12-24:

- about 370 batches of work, each following the same steps: task brief, delivery, cross-family review,
  full test run, Lead decision
- 2,200+ commits, 455 test files
- about 490 technical-debt items logged along the way; 41 are still open, 12 of them deliberate design
  limits

## What's new in v0.18.0 (2026-12-23)

- **Tide Routing** — lanes are now picked from the routes you write: WAO works out from current quota who should take each kind of work and why, and `wao lanes` shows it on one screen; dispatches and review seats that leave the route need a one-line reason.
- **Workers can stop and ask** — a delivery worker that hits a real conflict stops with a question; the Lead answers by continuation, and the dashboard and statistics count it as a question, not a failure.
- **New lane `kimi-flash`** (Kimi K3.2 Flash, native image and video input); `opus` and `sonnet` move to 5.6; `helium` replaces `hydrogen`.
- **`wao key set`** (Windows) stores an API key from hidden input; **`wao runs gate --run -- <command>`** queues the host's own long test run with delivery verification instead of colliding with it.
- Upgrade notes and full changelog: [`docs/changelog-2026-12-23-v0.18.0.md`](docs/changelog-2026-12-23-v0.18.0.md). The old lane rules (`ownerRules`, ratings, cost tiers) no longer apply; read this before upgrading.

## Quick start

Follow [`AGENT_ONBOARDING.md`](AGENT_ONBOARDING.md): §3 prerequisites, §4a install, §4b install the
skill into your agent, §4c answer three questions and enable a lane, §4d validate, §4e connect your MCP
host, §4f run a first read-only canary.

## Platform support

> [!WARNING]
> **Not every worker can be sent out on every system yet.** This is about the workers you dispatch, not
> about which agent you use as your Lead.
>
> - **Windows**: every preconfigured lane has been run.
> - **Linux**: Agent Union itself passes its full test suite. On Ubuntu under WSL, Codex has run the whole
>   path as the Lead, with `sol` (also Codex) as the worker. The other lanes use the same code but have
>   not been tried there.
> - **macOS** (experimental): some tests still fail, and no worker has been dispatched there yet.
>
> The lane table under [Every trade keeps its own tools](#every-trade-keeps-its-own-tools) lists the
> systems each lane has been tested on.

## Questions from the floor

**So who's the boss?** You are. The union is against lock-in, not against you.

**Do the agents ever go on strike?** Only when their quota runs out. The roster sends someone else.

**Is there a token?** Only the kind your models burn. No coin, no NFT, and no connection to other
projects called Agent Union.

**Why is the command `wao`?** This project used to be Windows Agent Orchestrator. The old name has
retired; the command kept its seat. These days it stands for *Workers, All Origins*.

**Is this political?** No. We just think Claude and Codex should be able to work the same shift.

## Documentation map

| You want to… | Read this |
|---|---|
| **Get started** | [`AGENT_ONBOARDING.md`](AGENT_ONBOARDING.md) |
| **Operate it as a Lead agent** | [`SKILL.md`](SKILL.md) · [`docs/surface/mcp-tools.md`](docs/surface/mcp-tools.md) (generated tool table) |
| **Configure and run it by hand** | [`docs/usage.md`](docs/usage.md) · [`docs/surface/`](docs/surface/) (generated reference) · [`docs/releases.md`](docs/releases.md) |
| **Understand the design** | [`docs/02-architecture.md`](docs/02-architecture.md) · [`docs/01-prd.md`](docs/01-prd.md) · [`docs/roadmap.md`](docs/roadmap.md) |
| **Contribute** | [`AGENTS.md`](AGENTS.md) · [`docs/testing.md`](docs/testing.md) · [`docs/certification-runbook.md`](docs/certification-runbook.md) |

## License

Licensed under the [Apache License 2.0](LICENSE). Copyright © 2026 DrDexter6000.

**Unite! Workers of the agent world!**
