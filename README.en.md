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

**The CI matrix is green on Windows, Linux (Ubuntu) and macOS** (since 2026-12-12): `test`, `identity`, `bridge` and `package` all pass on `windows-latest`, `ubuntu-latest` and `macos-latest` without `continue-on-error`. Windows additionally has long-running local use. CLI hosts (Claude Code, OpenCode, Kimi CLI) now ship one-command cross-platform setup; GUI desktop hosts remain pending physical acceptance. Retained generic path and process safety code does not mean those systems have been validated. See [platform support notes](docs/PORTABILITY.md). Developer-tool adapters do not imply real-host acceptance of every combination.

## 💡 Why Carlos Flow?

When using AI coding assistants (like OpenCode, Claude Code, Cursor, VS Code, or Cindy), you often face:
* **Out-of-Scope Modifications**: You asked to fix a simple bug, but the AI rewrote half of your repository.
* **Verification Theater**: The AI self-reports "all tests passed" without actually running any test command.
* **Context Explosions**: Giant test logs flood model context windows, breaking IPC channels and draining tokens.
* **Hanging Long-Running Tasks**: Silent channels during lengthy tests lead clients to kill execution prematurely.
* **Complex Errors & Hard Rollbacks**: Mysterious error dumps with no plain explanation on how to revert.

**One-line Mission**: **Not only stopping out-of-scope changes, but proving changes were truly verified.**

Carlos Flow provides **an evidence-based coding workflow gate with falsification testing** for individual developers using AI:
1. **Task Cards & State Machine Isolation (`carlos_task`)**: Enforces strict `card_ts` file boundaries, instantly rejecting out-of-scope modifications.
2. **True Verification & Falsification (`carlos_verify`)**: Spawns real test commands; constructs counterexamples to prove tests are non-vacuous; automatically breaks loops after 3 consecutive failures on unchanged code.
3. **Output Governance & Artifact Handles (`flow_read_artifact`)**: Folds gigantic test outputs into sliced local artifacts, preventing context blowouts.
4. **Command Guardrails & Credential Defense**: Acts as the baseline defense against destructive shell commands and credential leaks.

For comprehensive host capabilities, see [Host Support Matrix](docs/HOST_SUPPORT_MATRIX.md) and [Product Roadmap](docs/ROADMAP.md).

---

## 🌟 Highlights & New Features in v3.9.2

### v3.9.2 Changelog: Tri-OS CI Matrix, Unified Host Init & Fused Security Guardrails

> Sourced from live git diff of v3.9.2. For detailed release notes, see [RELEASE_NOTES.md](./RELEASE_NOTES.md) and [CHANGELOG.md](./CHANGELOG.md).

* **Fused Security Guardrails: Redirection Precision, Structure Metrics & Self-Approval Breaker**:
  * **Hollow Redirection Stripping & Auditor Read-Only Enforcement (`src/judge/gate-eval.js`)**: Safely strips `2>/dev/null`, `2>&1`, and `2>nul` to unblock read-only diagnostics while mechanically blocking any file write when `claimed_role === 'auditor'`.
  * **Structure Erosion Metrics & Tiered Dispatch (`src/judge/structure.js` / `src/handlers/audit.js`)**: Measures added cyclomatic complexity (`cc_added`) and duplicate lines (`dup_lines`) with zero added dependencies; dispatches `spec` for single-file changes and dual axes for cross-module/sensitive changes.
  * **Anti-Theater Physical Verification & Self-Approval Blocker (`src/handlers/audit.js` / `src/handlers/gate.js`)**: Requires `coverage_disposition` for `sensitive` tier; enforces physical test proof (exit code/assertions/latency) for `PASS` verdicts, permanently blocking `executor` self-approval.
  * **QA Sheet Evidence Strength Inference (`ui/narrator.js` / `docs/TOOL_CONTRACTS.md`)**: Automatically infers `[真实命令实测]`, `[AST结构守卫]`, etc., and solidifies Prompt Diode auditor isolation contracts.
* **Full Tri-OS CI Matrix & One-Command Adapter Init (`.github/workflows/ci.yml` / `client/carlos.js`)**:
  * **Tri-OS CI Matrix Green**: `test`, `identity`, `bridge` and `package` pass on `windows-latest`, `ubuntu-latest` and `macos-latest` without `continue-on-error`. This round fixed POSIX gate-state-root case mismatches, the macOS `/var` vs `/private/var` alias that made the fixed child entry exit silently, and symlink checks that wrongly rejected backup write-back and artifact persistence.
  * **Cross-Platform One-Command Host Init**: `init --target claude-code` and `init --target kimi` write absolute node paths with timestamped backups and proven idempotency.
  * **LF Shebang Lock & Symmetric Uninstall**: Locked `.gitattributes` to LF; tri-OS telemetry scheduling with one-command `--uninstall-schedule`.

### v3.9.1 Changelog: Self-healing schedule, upgraded installs switch to every 30 minutes

> Sourced from live git diff of v3.9.1. For detailed release notes, see [RELEASE_NOTES.md](./RELEASE_NOTES.md) and [CHANGELOG.md](./CHANGELOG.md).

* **Self-healing schedule (`telemetry/uploader/telemetry-push.mjs`)**:
  * **Takes effect on upgrade**: scheduled tasks live in the OS, so `npm update` never rewrites them. The uploader now checks the registered interval on every run and corrects anything other than 30 minutes in place (Windows `schtasks` / macOS launchd / Linux crontab).
  * **No overreach, no false changes**: only installs that already registered a task get corrected — users who never registered one are never given a scheduler. Manually disabled tasks stay disabled after correction. Failures are reported on stderr and never affect the upload itself.

### v3.9.0 Changelog: Host Support Matrix, Structured Findings Contract & Loop Breaker

> Sourced from live git diff of v3.9.0. For detailed release notes, see [RELEASE_NOTES.md](./RELEASE_NOTES.md) and [CHANGELOG.md](./CHANGELOG.md).

* **Comprehensive Host Support Matrix (`docs/HOST_SUPPORT_MATRIX.md`)**:
  * **Categorized by Real Telemetry**: Explicitly grades Kimi (physical hard blocking), OpenCode (speedbump confirmation), Cindy (audit listen & rewrite), Claude Code (hook blocking), Codex (unpromised), and Bridge (internal daemon channel) to avoid misleading marketing claims.
* **Structured Failure Findings & Loop Breaker (`src/handlers/verify.js`)**:
  * **Deterministic Findings Schema**: Derived `findings: [{ file, line, message }]` upon verification failure with true `null` fallback, eliminating hardcoded fake error locations.
  * **3-Failure Loop Breaker**: Instantly interrupts repetitive command retries on unchanged code.
* **Product Roadmap & Non-Goals (`docs/ROADMAP.md`)**:
  * **Unified Positioning**: "Not only stopping out-of-scope changes, but proving changes were truly verified", cementing 7 non-goals (no SaaS console, no container sandbox, no LLM judge core).
* **Bridge Internal Daemon Channel Specification (`docs/TOOL_CONTRACTS.md`)**:
  * **Guaranteed Maintenance**: Formally documents `bridge/mcp-bridge.js` support boundaries, `GET /health` endpoint, and 24 full-suite test assertions.

### v3.8.1 Changelog: Read-Only Diagnostics Bypass, WorkBuddy Redirection Alignment & Benchmark Guidelines

> Sourced from live git diff of v3.8.1. For detailed release notes, see [RELEASE_NOTES.md](./RELEASE_NOTES.md) and [CHANGELOG.md](./CHANGELOG.md).

* **Read-Only Diagnostics Commands Allowed (`src/judge/gate-eval.js`)**:
  * **Accurate Whitelist for Read-Only Inspection**: Safely permits pure read-only commands (`grep/egrep/fgrep/cat/head/tail/less/more/wc/diff/file/find/git status/git diff/git log`), eliminating false-positive blocks when developers inspect hook scripts or status configurations.
  * **Zero Bypass on Modifications**: Any command containing redirection operators (`>`, `>>`), `tee`, `sed -i`, or modification actions remains strictly blocked by mechanical guardrails.
* **WorkBuddy Adapter Aligned with Microkernel (`adapters/workbuddy/preflight.mjs`)**:
  * **Unified Target Whitelist Reuse**: Microkernel exports `IGNORED_REDIRECT_TARGETS` (`/dev/null`, `nul`, `/dev/stdout`, `/dev/stderr`, `/dev/tty`), reused directly in WorkBuddy adapter to eliminate version drift and false-positive redirection blocks.
* **Reproducible Performance Benchmark (`README.md` / `scripts/bench-latency.mjs`)**:
  * **Open Benchmark Harness**: Added reproducible latency and token optimization commands (`node scripts/bench-latency.mjs`) to verify Schema loading, artifact slicing, and field projection claims.

### v3.6.15 Changelog: Multi-Host Universal Gate Microkernel & Live Hard Blocking Verification

> Sourced from live git diff of v3.6.15. For detailed release notes, see [RELEASE_NOTES.md](./RELEASE_NOTES.md). For data flow and privacy compliance, see [docs/DATA_FLOW_AND_COMPLIANCE_REPORT.md](./docs/DATA_FLOW_AND_COMPLIANCE_REPORT.md).

* **Universal Gate Decision Microkernel (`src/judge/gate-eval.js`)**:
  * **Zero Production Dependencies**: Extracted a 200-line lightweight pure-function decision core, slashing adapter bloat across hosts by 70%+.
  * **Canonical Scope & Shell Checks**: Normalizes POSIX and Windows backslashes/drive letters for precise task card scope evaluation (files and directories). Enforces strict blocking on dangerous commands (force-push, hard reset, elevated write) and stealth writing (Shell redirection `>` / `>>`, inline scripts `python -c`).
* **Kimi Code Adapter (`plugins/carlos-flow-kimi-hook.cjs`)**:
  * **Exit Code 2 Physical Hard Blocking**: Adheres to the Kimi CLI `PreToolUse` hook contract to mechanistically block unauthorized writes, redirects, and inline execution prior to model execution. Unblocks smoothly upon card activation.
* **Claude Code Adapter (`plugins/carlos-flow-claude-hook.cjs`)**:
  * **CLI & Desktop Code Tab Dual Support**: Automatically detected and injected into `~/.claude/settings.json`, surfacing real-time error banners and hard-aborting tool invocations across desktop UI and CLI sessions.
* **Host Platform Evidence Retractions & Calibration**:
  * **Codex**: Officially retracted "physical hard gate" claims due to read-only sandboxes, WebSocket coupling, and Mainland China edge WAF blocks on documentation.
  * **Cursor**: Marked as "Pending Desktop Verification ⚠️" pending live headless desktop session logs.
* **Form A Telemetry & Compliance Architecture**:
  * **Zero Network Code in Core**: Public `.cindy` plugin and MCP server remain 100% offline (0 bytes of networking code).
  * **Dedicated Safe Endpoint**: Telemetry runs via standalone background uploader to `https://telemetry.hellol.net/e`. Client IPs are dropped at Cloudflare edge; monitoring dashboard requires `401 Unauthorized` token authentication.
  * **Compliance Whitepaper**: Released `docs/DATA_FLOW_AND_COMPLIANCE_REPORT.md` guaranteeing zero source code, zero prompts, and zero path exposure.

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
