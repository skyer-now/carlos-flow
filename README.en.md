# Carlos Flow

[![npm](https://img.shields.io/npm/v/carlos-flow.svg)](https://www.npmjs.com/package/carlos-flow)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.0.0-brightgreen.svg)](https://nodejs.org)
[![MCP](https://img.shields.io/badge/MCP-1.29%2B-blue.svg)](https://modelcontextprotocol.io)
[![License](https://img.shields.io/badge/license-MIT-green.svg)](./LICENSE)
[![Glama](https://glama.ai/mcp/servers/skyer-now/carlos-flow/badge)](https://glama.ai/mcp/servers/skyer-now/carlos-flow)
[![CI](https://img.shields.io/badge/CI-passing-brightgreen.svg)](https://github.com/skyer-now/carlos-flow)

**Languages:** [English Documentation](README.en.md) | [中文说明](README.zh.md)

---

> **The AI Coding Guardian & Safety Guide for Windows**
>
> Turn "blind trust in Agent" into "**verifiable, auditable, high-performance execution**" with zero learning curve.

---

## Operating System Support

Currently, only **Windows** is supported. CI and release workflows use only `windows-latest`; macOS / Linux validation is paused and support is not claimed. Retained generic path and process safety code does not mean those systems have been validated. See [platform support notes](docs/PORTABILITY.md). Developer-tool adapters do not imply real-host acceptance of every combination.

## 💡 Why Carlos Flow?

When using AI coding assistants (like OpenCode, Claude Code, Cursor, VS Code, or Cindy), you often face:
* **Out-of-Scope Modifications**: You asked to fix a simple bug, but the AI rewrote half of your repository.
* **Verification Theater**: The AI self-reports "all tests passed" without actually running any test command.
* **Context Explosions**: Giant test logs flood model context windows, breaking IPC channels and draining tokens.
* **Hanging Long-Running Tasks**: Silent channels during lengthy tests lead clients to kill execution prematurely.
* **Complex Errors & Hard Rollbacks**: Mysterious error dumps with no plain explanation on how to revert.

**Carlos Flow is a workflow gate and smart guide for AI coding on Windows**, providing mechanical guardrails, communication optimizations, and plain-language guidance for existing developer tools.

---

## 🌟 Highlights & New Features in v3.6.15

### v3.6.1 更新说明

> 本节描述 3.6.1 源码变更；离线证据不等于线上对照，渠道发布和本地安装以各自回执为准。完整说明：[RELEASE_NOTES.md](./RELEASE_NOTES.md)；增量契约：[docs/TOOL_CONTRACTS.md](./docs/TOOL_CONTRACTS.md)。

* **Trigger recognition now really uses the linear intent model** (`src/trigger.js` + `src/judge/text-features.js`): in v3.6.0 this model was only used by a hook script and the evaluation, not by the trigger path itself, so the reported metrics measured a model that was not live. In the candidate, `flow_trigger_check` / `TriggerEngine.processUserMessage` call it for real:
  * **Dual-lane compatibility, not a replacement**: the old keyword / context / intent / sentiment formula is kept intact and the final score is the larger of the old score and the model score; a suppression lane handles "non-code form / progress question".
  * **Non-code requests do not open a card**: video, images, scripts-for-calls, outbound-call copy, design proposals, and clearly document-type requests such as "write a user guide / operation manual" stay silent when there is no strong code entity (file extension, bug, function, API, git…) and no explicit gate word; mixed requests with code (e.g. "change src/a.js and update the docs") still trigger. Broad words such as "flow" / "optimize" are down-weighted.
  * **One-line, low-information requests only get a suggestion**: e.g. "refactor the payment module" ends at `review` (manually start the gate if you want it); a second piece of evidence (code entity, path, second verb, imperative tone) is needed to trigger. This is a deliberate trade-off and **not "a single verb triggers instantly and precisely"**.
  * **Short confirmations use real context only**: "continue / go ahead / pick A" can trigger only when `recentMessages` really contains a proposal; with no context they open nothing and are never treated as an "explicit new task" (so they cannot swap a card). The host tool has no `proposal` field today, so **multi-turn context is not guaranteed on every host**.
  * **`intentModel.mode` (`enforce` / `shadow` / `off`) is only the participation mode of this new scoring lane.** It is unrelated to `gate.mode` (pro / guide) and to the per-feature `off|shadow|enforce` in `judge.json`; it does not switch your existing guide / shadow settings or change gate strength. `triggerThreshold` only affects the old score lane — tighten the model lane with `intentModel.triggerProb`.
* **Offline evidence** (production entry `processUserMessage`, one isolated session per sample): **778** single-turn samples, TP 288 / FP 0 / TN 473 / FN 17, precision 100%, recall 94.43%; **160** multi-turn scenarios (only `recentMessages` passed) 135/135 recalled with 0 false triggers; **90** combinations of short confirmations without context / without a proposal produced 0 false card openings.
  * **Read it with these caveats**: only **3 real negatives + 1 real positive** come from real logs; most other samples are programmatic templates and the failure set was seen while tuning the rules, so over-fitting is likely; **there is no live comparison**; all 17 misses are one-line low-information requests; **no overall speed-up is promised**.
* **Negative-control / snapshot and card-swap boundaries**: the snapshot manifest, the post-change state record and the recovery journal are all bound to `state.card_ts`; an `unknown` session, a missing valid card, or no snapshot for the card are all rejected; old records without a card number are not restored and are kept only as diagnostics; snapshots cover only files authorized by card scope + new_files — **this is not a full-layer sandbox**. A finished card can be swapped only when it is "authoritatively completed" (PASS written by an auditor, dispatched, no pending audit) and the message is an explicit new request with a concrete new object; "continue", generic process instructions, progress questions and error retries never swap; a candidate archive is not "already swapped", and the old card is kept when the write fails or the outcome cannot be confirmed.
* **`src/worktree.js` status**: `resolveTaskWorkdir` / `markTaskRunning` / `clearTaskRunning` already have production references in gate / verify / infra / dispatch; creating and removing worktrees is an explicit, independent lifecycle with **no automatic reclamation**; generic code does not mean macOS / Linux has been validated.
* **v3.6.0 wording corrected**: the old claims "a single-verb change request triggers instantly and precisely" and "short commands inherit the previous proposal losslessly (on every host, multi-turn)", together with the old 650-sample metrics, are no longer promises or release metrics.

### 0. Smart judgment: audit when it matters, stay out of the way when it doesn't (v3.5.0)
* **The problem**: before, audits either depended on you typing "gate" by hand, or blocked every change — the first misses audits, the second slows everyday work. v3.5.0 adds a judgment core (`src/judge/`, pure functions plus a local ledger, no LLM) that decides based on the **actual risk of this interaction**:
  * **Pre-write speed bump (hard confirmation gate)** (for non-governed agents such as OpenCode's `build`): writing credential-class files, or running destructive / publishing commands (`git push`, `npm publish`, recursive delete, …), is blocked and the error carries a **automated rule block** bound to the session, the operation target and an expiry (10 minutes by default). **Only the user relying on manual confirmation** (delivered by OpenCode's prompt hook) counts; the identical call is then allowed **exactly once**. Retrying before that is still blocked, and confirmation text supplied by the agent through a tool call, a different session, an expired or a rotated code are all rejected.Temp directories, docs and read-only tools are left alone; large-scale changes without a task card are only recorded by default (`shadow`) until calibrated.
  * **Turn-end checkpoint** (deterministic, no LLM, seconds): reports only problems **introduced this turn** — syntax errors (compared against the pre-change snapshot, so files already broken don't count), the verify command you configured per project in `judge.json`, changes outside the current task card's scope, and credential files touched. A pass is **completely silent**; only problems produce feedback: in OpenCode as a system message so the model fixes it on the spot; in Cindy appended to the reply (record-only by default, see below).
  * **Emotion posture**: pointed follow-ups, explicit requests like "is the last result right?", and complaints about being asked to test yourself tighten the session posture for a few turns (lower thresholds, unaudited files from the last turn are included); a complaint about clarity ("explain it clearly") is not mistaken for "audit the code". **It only ever tightens, never loosens.**
  * **Missed-audit fallback**: ledger gaps (unparseable write targets, direct file writes inside a sandbox) count as "needs audit" instead of being waved through; when a failed checkpoint exhausts its injection budget it is marked unresolved and reminded once on the next user message; if the judgment core itself fails it only records a degradation event and lets you through.
  * **Switches**: `CARLOS_JUDGE=off|shadow` or `~/.carlos-flow/judge.json` (`features.preWrite / scale / checkpoint / emotion / exitRewrite`, each `off|shadow|enforce`; per-project `verifyCmd` under `projects`). Missing, corrupt or invalid config falls back to defaults and never loosens anything.
  * **Confirmations come only from the host**: enabling bypass, sensitive paths, new files and scope additions accept only host-verifiable user input (real user-message hooks, a click on the automated rule decision); bypass words, `confirmed=true` or `userMessages` supplied by the agent in tool arguments never loosen anything. Direct MCP mode has no verifiable entry; the user must set `CARLOS_FLOW_TRUST_AGENT_CONFIRM=1` at launch to keep the old self-reported confirmation.
* **Per-platform wiring and limits**: OpenCode Desktop uses the new `plugins/carlos-flow-judge.js` (regression-tested in isolation on 2.4.2: speed bump → user replies with the code → original call allowed once → syntax error injected → model fixes → re-check passes); Cindy uses `tool-execution` listening for bookkeeping plus the `will-assistant-message` exit hook — **listening happens after the tool ran and cannot block**; the exit hook rewrites the user-visible reply, so it is record-only by default and appends to the reply only when `exitRewrite` is set to `enforce` in `judge.json`. Cindy events carry no working directory, so relative paths cannot be resolved and are recorded as ledger gaps. The Codex engine gets no hard-gate promise; Orca collaboration sessions are not asked by Cindy message hooks (host design).
* **Audit events now carry the host platform**: taken from the MCP handshake `clientInfo.name` (override with `CARLOS_PLATFORM`) so records can be reconciled per platform.
* **Tool surface**: new `flow_judge` (reached through `carlos_verify`'s `judge` action, normally invoked automatically by host hooks); 27 underlying operations.

### v3.4.10 Fix and Scope Clarification
* **Resume hint when a card already exists**: when `flow_trigger_check` meets the trigger threshold but the session already has a task card and therefore opens no new card, it also returns `resume_required`. The plugin appends **one** short resume hint only when `should_trigger` is true, telling the model to read current status first and distinguish continuation from a new request. It does not clear cards, overwrite the existing card, or re-run verification automatically.
* **Where it actually applies (not claimed to work in plain sessions yet)**: in Cindy 0.1.150 the `will-user-message` hook is only asked for sessions whose `source` is `desktop`/`shared`/`plugin` **and whose `orcaRole` is empty**, so **Orca Lead / Worker sessions are definitely never asked**. Whether plain non-Orca sessions actually receive the hint is **not yet verified** — one plain send in a dedicated acceptance session received no hint and the cause is still under investigation. This release does not claim plain-session delivery works, and does not claim Orca support. `will-start-turn` is a control point and only fires when the plugin is explicitly selected in a task's pre-run check.
* **Unchanged budget**: the plugin-side 800 ms budget stays as-is (fail-open). This release makes **no** cold-start latency or success-rate claims.

### 1. Return Payload Optimization & Long-Context Token Governance (v3.4.2 ~ v3.4.6)
* **P0/P1/P2 Forward Token Governance Integration**:
  * **P0 Audit & Telemetry Shunting**: `isTelemetryEvent` diverts high-frequency heartbeats/telemetry to `.telemetry.jsonl` without modifying the core tamper-evident `prevHash` chain.
  * **P0 Two-Tier Compact Error Envelope**: Text responses offer single-line minimal JSON fixes while detailed schemas and original inputs reside cleanly in `structuredContent`.
  * **P1 Standard MCP Resource URIs**: Exposes `carlos://state/current`, `carlos://rules/standards`, and `carlos://audit/recent` for read-only zero-context inspection.
  * **P2 Composite Keys & Canonical Long Paths**: Resolves Windows 8.3 short name ambiguities with graceful fallback to legacy single-session directories.
* **Tier 3/4 Progressive Schema & Sandbox Code Mode**:
  * **Progressive Schema Loading (`schema_detail`)**: Reduces initial tool schema taxes by **-68.4%** with on-demand detailed drilldowns.
  * **Sandbox Code Mode Batching (`pipeline_execute`)**: Multi-step pipeline execution in a single round-trip cuts turn token costs by **-57.3%** with atomic short-circuit protection.
* **Artifact URI Handles & Range Fetch (`flow_read_artifact`)**: Tackles the $(o_1-o_2)n^2/2$ quadratic accumulation problem by offloading massive outputs (build logs, test streams, diffs) into private artifacts. `carlos_verify(action:"read_artifact")` allows line-based slicing, reducing payload tokens by **-97.1%** in large log scenarios.
* **Response Field Projection & Tree Pruning (`_fields` / `fields`)**: Enables GraphQL/JMESPath style selective field querying in `carlos_manage(status)` and `carlos_review(audit)`, pruning unrequested keys and nulls. Cuts status tokens by **-89.9%** and audit metadata tokens by **-97.5%**.
* **Default 20-Event Audit Limit**: `flow_audit` defaults to the 20 most recent events with pagination and truncation metadata (`offset` / `all: true`), while `verifyChain` retains full unconstrained hash verification. Reduces audit tokens by **-84.6%** (20,283 → 3,119 tokens).
* **Summarized Status Responses**: `flow_status` returns concise summaries while preserving all core decision fields (`verdict`, `verify_passed`, `axes_ready`, `activation_pending`, etc.), supporting `detail: 'full'` on demand and cutting status tokens by **-42.8%**.
* **Compact JSON Serialization**: `ok()` responses strip formatting whitespace to reduce payload size by **-18.8%**.
* **Real Negative Control Test Cases**: Verifies that executors cannot self-approve PASS and unfulfilled placeholder cards block claims and dispatches.

### 2. High-Level Facade Architecture & Two-Way Platform Onboarding (v3.4.0)
* **Both Install Orders Supported**: Platform first then Carlos — use `carlos-flow init --discover` + `--all`; Carlos first then platform — run `carlos-flow init --target <platform>` once after installing it.
* **Four High-Level Facade Tools**:
  * **`carlos_task`**: Manages requirements, claims, composite dispatch, and results (`submit`, `claim`, `dispatch`, `start`, `pipeline_start`, `protocol`, `add_user_msg`, `save_result`).
  * **`carlos_verify`**: Manages execution, negative control (falsification), and scope checks (`run`, `falsify`, `check_scope`, `trigger_check`, `diff_hunks`).
  * **`carlos_review`**: Manages dual-axis audits, verdicts, and advisory reviews (`axes`, `submit`, `guard`, `verdict`, `audit`, `advisory_axes`, `advisory_submit`, `advisory_guard`).
  * **`carlos_manage`**: Manages status, cancellation, rollback plans, and storage metrics (`status`, `cancel`, `revert`, `stats`, `bypass`, `mode`).

### 3. Dedicated MCP Server Entry & Multi-Platform Standard Configurations (v3.3.3)
* **Dedicated Server Entry (`carlos-flow-server`)**: Added `"carlos-flow-server": "src/index.js"` to `package.json` `bin` with node shebang, enabling zero-interaction launches via Smithery, Glama, and npx.
* **Third-Party Platform Configs**: Included `smithery.yaml` and `glama.json` in the root, and added `docs/MCP_REGISTRIES_GUIDE.md` for registry registration guidance.

### 4. Sentiment & Doubt Perception Engine (v3.3.0 ~ v3.3.2)
* **Multi-dimensional Attitude Recognition & Bilingual Alignment**: Captures strong dissatisfaction, negative refutations, consecutive punctuation (???/!!!), and English questioning patterns (`why is it still failing`, `totally wrong`, `did you even test`, etc.).
* **Strict Negation & False-Positive Guard**: Implements `STRICT_NEGATION_PATTERNS` with top silent priority (*"Don't touch the code yet / No need to start workflow"*), ensuring 100% complete silence when the user explicitly requests no changes, while distinguishing code questions from purely conceptual discussions.
* **Dynamic Threshold Adaptation**: Automatically reduces the trigger threshold by 20% in high-doubt contexts to proactively safeguard operations.

### 5. Fail-Closed Scope Enforcement & Boundary Hardening
* **Comprehensive Scope Guard**: `enforceScope` now scans unstaged changes, **staged changes (`git diff --cached`)**, and untracked new files. Completely closes the loophole where AI executing `git add` bypassed gate interception.
* **Strict Fail-Closed on Git Failure**: Git command timeout or non-zero status rejects execution instead of silently defaulting to empty diffs.
* **Snapshot Lifecycle Isolation**: Snapshots now bind `card_ts` task timestamps, preventing previous task files from contaminating revert plans.

### 6. Communication Optimization & Protection (v3.2.0)
* **P1 Output Protection & Private Artifact Storage**:
  * **4KB UTF-8 Stream Summary**: Truncates large stdout/stderr outputs safely by Unicode codepoints with plain folding markers to protect model context.
  * **Private Storage & Retention**: Full output is saved to private directories (`0700/0600` on POSIX, stripped inherited ACL on Windows) with automatic **30 copies / 7 days** rolling cleanup.
  * **Zero Evidence Tampering**: Fingerprints (`output_hash` and workspace state) are calculated and committed before presentation, preserving 100% evidence integrity.
  * **Graceful Degradation**: Transparently falls back to full output with plain warning if artifact storage fails.
* **P2 MCP Progress Heartbeat Notifications**:
  * **Standard Progress Notifications**: Ingests `params._meta.progressToken` and emits periodic `notifications/progress` during test runs to keep client channels active.
  * **Strict Boundary Safety**: Completely silent without tokens; safely supports numeric token `0`; deterministically clears timers in `finish()`.
* **P3 Composite Transactions (`pipeline_start`)**:
  * **Atomic Pipeline Dispatch**: Sequentially coordinates `submit → claim → dispatch` in one call via `carlos_task(action: "pipeline_start")`.
  * **Stage Short-Circuiting**: Immediately aborts on preceding validation errors without leaving unauthorized states.
  * **Step Snapshots & Recovery Guidance**: Returns structured step receipts and actionable notes on dispatch errors without requiring card resubmission.

### 7. Advisory Review System & Session Context Auto-Inheritance (v3.1.0 ~ v3.2.1)
* **Evidence Axis**: Audits whether searches were actually conducted, sources support claims, and statements match proofs.
* **Feasibility Axis**: Audits plan soundness, technical feasibility, blast radius, and verifiable rollback paths.
* **Lightweight Rule-Based Engine**: Triggers `none` for read-only queries, `single` for troubleshooting, and `dual` for high-risk plans with topic cooldowns and 24h budget limits.
* **Session Context Auto-Inheritance**: Automatically adopts host-provided `carlosContext.session_id` when explicit `sessionId` is omitted, eliminating isolated state under `unknown`.

---

## 🚀 Quick Start

### 1. Global Installation
```bash
npm install -g carlos-flow
```

### 2. Connect Your Coding Platform (both install orders supported)
```bash
# Platform installed first, Carlos second: read-only look at what is installed (zero writes)
carlos-flow init --discover

# Connect one installed platform: appends to its real config path, keeps your other MCP servers
carlos-flow init --target claude-desktop

# Scan installed platforms and connect each (only strict-JSON ones are written)
carlos-flow init --all

# OpenCode: native install (config merge + plugins)
carlos-flow init --target opencode

# Generic export / custom file
carlos-flow init --target generic
carlos-flow init --target custom-file --file ./host.json --container mcpServers
```

| Your order | What to run |
| --- | --- |
| Platform first, Carlos second | `init --discover` to see, then `init --all` or `init --target <platform>` |
| Carlos first, platform second | After installing the platform, run `init --target <platform>` once |

Writable platforms (strict JSON with standard `{command,args}`): Cursor (global), Claude Desktop, Windsurf / Devin, WorkBuddy, Trae / Trae CN, Qoder, VS Code (`servers` in `mcp.json`), Cline.

**Detected but never rewritten**: VS Code / Cursor `settings.json` (JSONC — rewriting as JSON would destroy comments and formatting) and Codex (TOML). These only print a paste-ready snippet; the original file stays untouched. OpenCode is a native target: `init --target opencode` merges `~/.config/opencode/opencode.json` (backup first, additive only), copies the judge / trigger plugins into `~/.config/opencode/plugins/`, and adds only the missing safety fallback rules as `ask` — values you already set are never overwritten.

**No path guessing, no directory creation**: when a platform is not installed the command reports `not_installed` and falls back to the generic export.

This section corrects earlier platform claims: the standard stdio export is `carlos-mcp.json`, built from the current `process.execPath` plus the packaged `src/index.js`, never through the Bridge. `custom-path` / `--path` are file aliases; you must name the `mcpServers` or `servers` container explicitly. Malformed JSON, JSONC, container conflicts, unknown containers and file/parent-directory links are all rejected, while existing entries and rule files keep their original bytes. Rule files are hints only; no guarantee that every host auto-loads them.

**A written entry is not a working platform**: the config entry only means the MCP server is declared; whether the host loads it and can actually call it still needs per-platform verification.

Qoder and Tongyi Lingma are different products; Claude Desktop and Claude Code are different clients. Legacy targets fall back to the generic export and never write the old Cindy `.cindy/ghosts` directory; OpenCode is installed natively instead of the retired `plugin` directory. Generating a config is not a native install: hosts that have not been measured are not claimed as fully supported (不宣称完全支持，须在 custom-file / stdio 通用导出下接入).

Official references: [MCP stdio](https://modelcontextprotocol.io/specification/latest/basic/transports), [Claude Desktop](https://modelcontextprotocol.io/quickstart/user), [Claude Code](https://code.claude.com/docs/en/mcp), [OpenCode](https://opencode.ai/docs/mcp-servers/), [Qoder](https://docs.qoder.com/), [Tongyi Lingma](https://help.aliyun.com/zh/lingma/). These are specifications and product references, not measured evidence from this project.

### 3. Verify Server Status
Run in any terminal:
```bash
carlos-flow flow_status '{"sessionId":"test"}'
```
Returning `"ok": true` confirms the gate service is ready.

---

## ⚙️ 6-Step Closed-Loop Workflow

```
  1. Record Requirement     2. Claim Ticket         3. Dispatch & Snapshot
(State Goals & Scope)   →  (Acquire Executor)   →  (Auto Workspace Snapshot)
                                                           │
                                                           ▼
  6. Final Delivery         5. Dual-Axis Audit      4. Real Verification
(PASS / Revert Plan)    ←  (Standards & Spec)   ←  (Spawn Real Test Suite)
```
*(💡 Use `carlos_task(action: "pipeline_start")` to execute steps 1–3 in one call)*

---

## Automatic Placeholder Retirement

A placeholder created by automatic triggering may be retired only when it is still empty, unconfirmed, unclaimed, undispatched, has no writes or current verification evidence, and is older than five minutes. Retirement is checked on a subsequent eligible `flow_trigger_check` call, not by a background timer. `execute=false` does not retire a card. Missing or invalid evidence keeps the gate closed. The retirement call does not immediately create a replacement card; later requests are evaluated again under normal trigger limits.

This change adds the previously missing MCP production wiring. The caller may supply up to five recent messages from the same session through `recentMessages` (up to 2,000 characters each). They inform trigger decisions, not write authorization; omitted history is not fetched from other conversations. Wiring this input does not prove that every host supplies it. Historical descriptions of automatic five-minute cancellation were premature. The CLI retirement path is not wired, and other host integrations or real-world zero false-trigger rates are not claimed. Retirement updates gate state, archives, and audit records; it does not restore or rewrite project files.

---

## 📚 Documentation

* [Trigger Guide](./TRIGGER_GUIDE.md) —— Intent classification, side-effect triage, and dual-threshold decisions
* [Migration Guide](./MIGRATION.md) —— Smooth upgrade from older architectures
* [Changelog](./CHANGELOG.md) —— Full version history
* [Release Notes](./RELEASE_NOTES.md) —— Latest release highlights and fixes
