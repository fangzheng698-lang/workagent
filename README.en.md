# Cortex

[English](README.en.md) | [中文](README.md)

<p align="center">
  <img src="docs/social-preview.png" alt="Cortex — local-first desktop AI agent" width="760">
</p>

<p align="center">
  <strong>A local-first desktop AI agent that actually works on your machine</strong><br>
  Reads your files, runs your commands, runs parallel sessions — and every step has explicit boundaries, approvals, and an audit trail.
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/Electron-40.10.6-47848F?logo=electron" alt="Electron 40.10.6">
  <img src="https://img.shields.io/badge/React-18.3-61DAFB?logo=react" alt="React 18.3">
  <img src="https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript" alt="TypeScript 5.7">
  <img src="https://img.shields.io/badge/unit_tests-318%20pass-brightgreen" alt="318 unit tests passing">
  <img src="https://img.shields.io/badge/verify_gates-271-orange" alt="271 verification gates">
</p>

---

## What Cortex does

Not a chat window with a shell bolted on — a **real agent that works on your computer**:

- **Writes code** — give it a task; it reads the project, edits files, runs tests, reads the results, iterates until green
- **Runs commands** — long tasks go to a background panel visible across all sessions; interrupted jobs resume in one click
- **Parallel sessions** — multiple sessions working at once, with approvals, task progress, and write conflicts aggregated into one inbox; no window juggling
- **Remembers across sessions** — facts are extracted to disk, timestamped, and individually confirmed before expiry, so a new session picks up where you left off
- **Every risky action goes through approval** — commands, file writes, network access: an approval card first. Grant once, grant per-session, or deny for good

In one sentence: **make it safe for an agent to work on your machine — and always know what it's doing.**

## Why this isn't yet another agent shell

Desktop agents usually pick one of two evils: **capable but unsafe** (free-form shell, writes anywhere), or **safe but crippled** (chat-only, can't touch your files). Cortex treats **safety governance as part of the product**, not a bolted-on confirmation popup:

| Typical agent shells | Cortex |
|---|---|
| Whether a command ran is anyone's guess | Every tool call is adjudicated *before* execution, with a human-readable verdict |
| "Approval" = a notification, then it runs anyway | Sync hooks can't do real approval — so Cortex **blocks for real**, by trust level. Refusing beats pretending someone is watching |
| One session; switch away and lose state | One host, many sessions — parked sessions stream approvals/tasks/conflicts **live into the main window** |
| No trace when things go wrong | Path decisions, command verdicts, approval records — all persisted and inspectable |
| Capabilities asserted by the model | **271 verification gates + 318 unit tests** — every capability maps to a one-line re-runnable assertion |

## Design decisions earned the hard way

The value here isn't just features — it's a set of engineering conclusions drawn from real runs, each backed by an ADR or a gate.

### 1. Path guards can't contain bash — boundaries must be defined per tool class

Path normalization + escape interception covers `read / write / edit / ls / grep / find`. **Bash is not in that set** — it can read and write anywhere. So "workspace isolation" is simply *not true* for bash; the fix isn't path rewriting for bash but **command semantics + sandboxing**. Every claim of "isolated" must state its scope.

> Lesson: security docs that don't state their scope make "already isolated" sound like total safety.

### 2. A fake approval is worse than a real refusal

Sync tool-call hooks **cannot wait for a human decision**, so you get two options: notify-but-run (fake approval), or genuinely block by trust level. Cortex blocks. Under partial trust, bash is denied with an instruction to switch to file tools or raise trust — and real high-risk actions go through an approval card: allow once / allow per-session / deny, adjudicated in the main process.

> Lesson: **don't build interactions you can't implement.** A pretend approval is more dangerous than a clear no.

### 3. Governance rides the runtime's event boundary — it doesn't replace tools

All governance rewrites tool-call inputs in place via the runtime's `tool_call` event. No tool is replaced; native capabilities like compaction and session-tree forking pass straight through. Governance stays decoupled from the runtime.

> Lesson: when extending a system, **find its extension points** before forking or wrapping.

### 4. Compaction must earn its keep; memory expiry is confirmed per fact

Compaction isn't triggered blindly: thresholds follow the model's window, and **net benefit is measured** (tokens saved vs. information lost). Memory entries are timestamped; expired facts are **confirmed individually**, never batch-purged; injection has a byte budget.

> Lesson: context management isn't "compress harder" — it needs benefit measurement and traceable cleanup.

### 5. Parked sessions can't be out of sight, out of mind

Only the current session is on screen, but **approvals, background tasks, and write conflicts happen in parked sessions too**. The early implementation hung governance observation on the render-layer event slot — switch sessions and the stream died, killing the core "I'm in session B, session A needs approval" scenario. The fix: **governance events fully decoupled from render forwarding** — host-side events bypass park buffering, the main process registers an independent observer (inbox / task panel / conflict detection), and inbox registration happens *before* visibility filtering. On top: an **approval inbox** (cross-session aggregation, deny-only shortcut, single decision path), a **task panel** (snapshot is the only source of truth, pushes are just signals), and **write-path isolation** (detect shared repo → yellow banner → `/worktree` one-command branch → optional enforced isolation, default off).

> Lesson: register governance data **upstream of visibility filtering**. Anything hanging off the view layer dies when the view narrows.

### 6. Three non-negotiable process/build boundaries

| Boundary | Why |
|---|---|
| Runtime lives only in the main process | fs / child processes / shell / credentials stay out of the renderer — that's what makes the isolation assumption hold |
| preload must be CJS | The project is `type: module`, but preload only supports CommonJS; a build script force-renames it to `.cjs`, or the bridge is silently undefined |
| Entry is `.cjs` + dynamic import | Sidesteps the ESM loader defect in older Electron |

> Lesson: these traps all fail **silently** — no error, UI fine, features dead. So they're enforced by scripts, not memory.

Full reasoning in [`docs/adr/`](docs/adr/) (19 ADRs) and [`docs/architecture.md`](docs/architecture.md).

## Architecture

```mermaid
flowchart LR
    subgraph R["Renderer · React"]
        UI["Chat / Inbox / Task panel / Security center<br/>sends prompts · receives events"]
    end
    subgraph M["Main process · governance hub"]
        BR["Narrow security bridge<br/>contextBridge"]
        GOV["Governance<br/>approval verdicts · path guards · sandbox · inbox · task aggregation"]
        PROXY["Session proxy"]
    end
    subgraph H["Session host · separate process"]
        RT["Multiple agent sessions<br/>one host, many sessions, no blocking"]
    end
    UI -->|IPC| BR --> PROXY
    BR <--> GOV
    PROXY <-->|governance events streamed live| GOV
    PROXY --> RT
    RT <-->|tool calls adjudicated before execution| GOV
```

The agent runtime is built on the [Pi Coding Agent SDK](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) — Cortex owns safety governance, multi-session, and the product; the runtime owns agent-loop reliability.

## Capability matrix

| Dimension | Shipped |
|---|---|
| **Safety** | Workspace isolation · fail-closed startup · real refusal, not fake approval · command semantics · 4 trust levels · Docker/seatbelt sandbox (on by default on macOS) · domain-level network adjudication |
| **Context / memory** | Compaction thresholds follow the model window · net-benefit measurement · key-file re-read after compaction · timestamped memory · per-fact expiry confirmation · byte-budgeted injection |
| **Multi-session governance** | Cross-session approval inbox · all-session task panel · graceful hot-switch retirement · write-conflict banner · `/worktree` one-command branch · enforced parallel-write isolation (default off) |
| **Multi-agent / tasks** | Parallel orchestration · persistent background tasks · one-click resume after interruption · session-tree fork · skill domain governance |
| **Conversation UX** | Streaming · steer while executing · `/compact` · edit-and-resend · diff view · in-session search · reply queue · draft persistence |
| **Product** | First-run credential wizard · 3-mode dark mode · global motion kill switch · draggable content width |

## Screenshots

**Conversation** — streaming output, tool calls, execution panel, and context usage on one screen.

<p align="center">
  <img src="docs/screenshot-cortex-conversation.png" alt="Conversation" width="85%">
</p>

**Security center** — command / file / network rules adjudicated line by line by priority, with configurable auto-backup.

<p align="center">
  <img src="docs/screenshot-security-center-crop.png" alt="Security center" width="55%">
</p>

## Quick start

**Prerequisites**: Node.js ≥ 22.19, macOS or Linux, npm.

```bash
git clone https://github.com/fangzheng698-lang/workagent.git
cd workagent
npm install

# Electron binary is installed separately (script uses a CN mirror)
bash scripts/install-electron.sh 40.10.6
```

**Model credentials**: a first-run wizard walks you through it, or edit `~/.pi/agent/auth.json` directly.

**Start**:

```bash
env -u ELECTRON_RUN_AS_NODE \
  CEREBRO_DISABLE_CHROMIUM_SANDBOX=1 CEREBRO_ALLOW_MULTI_INSTANCE=1 \
  npm run electron:start
```

> Don't drop `env -u ELECTRON_RUN_AS_NODE`: that variable degrades Electron into plain Node and no window ever opens.

Model gateway config lives in [`config/models.json`](config/models.json); details in [`docs/architecture.md`](docs/architecture.md).

## Verification: never trust the model's self-report

A verification system built without a test framework: **271 `scripts/verify-*.mjs` gates** (212 registered in the gate runner), each asserting one capability, plus 318 unit tests. Judgments land on **files and tool-call records**, not the model's word. Every gate is a one-line re-run:

```bash
bash verify.sh type       # all three tsconfigs pass
bash verify.sh runtime    # real session + toolset + path guard + real ExtensionRunner
bash verify.sh ui         # UI structure (Playwright + in-process routing)
node scripts/electron-smoke.mjs   # preload format / main imports / ESM dependency chain
```

<details>
<summary>End-to-end run report (2026-10-23, two independent runs)</summary>

All 33 checks passed, judged on **persisted files and tool-call records**:

| Dimension | Result | Evidence |
|---|---|---|
| Continuous coding | ✅ | 3 files written to disk, 12 test cases, high code quality |
| Self-verification | ✅ | The model ran `npm test` on its own; independent re-run passed too |
| Incremental edits | ✅ | Added features and tests to existing files without breaking them |
| Layered memory | ✅ | Auto-extraction 0/0 → 6/1 entries, both files persisted |
| Cross-turn recall | ✅ | A fresh round answered prior agreements correctly |
| Context management | ✅ | 25638/128000 tokens (20%), 45 history entries intact |

Run 1 was 32/33 — the only failure was the test script misreading Electron's dev-mode CSP warning as an error (bad assertion, not a product bug); fixed and re-run at 33/33. See the report in [`docs/`](docs/) for details.

</details>

## Roadmap

- [x] Tool-level approval with real blocking: HIT approval cards (allow once / per-session / deny), main-process adjudication, deny settles pending cards
- [x] Multi-session governance in three stages: approval inbox → task panel → write-path isolation (banner / branch / enforced switch)
- [ ] Unified bash sandbox host: Docker gRPC with unified container mounts
- [ ] Execution trail reporting: tool results persisted to `tool_executions`
- [ ] i18n, long-conversation virtualization, math rendering
- [ ] Windows support

## About the name

Cortex was previously `cerebro-desktop` — an independent desktop agent app, distinct from the Cerebro agent platform (they only shared early ideas on session isolation and governance). The `window.cerebro` bridge name, `CEREBRO_*` env prefix, and `electron/cerebro/` directory are historical internal contracts kept deliberately for compatibility with existing configs and workspaces.

## License & contributing

[MIT](LICENSE) — free to use, modify, distribute. Issues and PRs welcome; please run the verification commands before submitting and read [`AGENTS.md`](AGENTS.md).

## Acknowledgements

- [Pi Coding Agent SDK](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) — agent runtime kernel
