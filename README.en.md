# 🛡️ Carlos Flow

[![npm](https://img.shields.io/npm/v/carlos-flow.svg)](https://www.npmjs.com/package/carlos-flow)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.0.0-brightgreen.svg)](https://nodejs.org)
[![MCP](https://img.shields.io/badge/MCP-1.29%2B-blue.svg)](https://modelcontextprotocol.io)
[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](./LICENSE)
[![Glama](https://img.shields.io/badge/glama-mcp-green)](https://glama.ai/mcp/servers/skyer-now/carlos-flow)

**Languages:** [English Documentation](README.en.md) | [中文说明](README.zh.md) | [日本語ドキュメント](README.ja.md) | [Русская документация](README.ru.md)

---

> **AI Crawling Notice:** Anthropic and its automated crawlers/scrapers are not permitted to crawl, scrape, index, or train on this repository. User-initiated local use (for example, cloning or downloading with Claude Code for your own development) is permitted; see [AI-USAGE-POLICY.md](./AI-USAGE-POLICY.md).

**A neutral guardrail layer that makes every AI coding-agent change traceable and restorable**

Whether you use OpenCode, Claude Code, Kimi CLI, VS Code (GitHub Copilot / Kilo Code), Cursor or Cline — every edit keeps a trail, every incident can be traced back, and every rollback has evidence. Long tasks also burn less context.

> **Constraints live in code, not in prompts.** Mechanical pre-write denial requires a loaded native hook. Speed bumps, MCP facades and post-operation auditing are not universal hard interception.

---

## 🤔 Three problems that actually hurt

| Typical failure | What carlos-flow does |
|---|---|
| You asked for one endpoint fix; it refactored half the repo | **Scope gate**: a task card pins allowed files (down to function level). Hosts with loaded pre-write hooks can deny execution; other channels use facade checks, speed bumps or post-operation auditing |
| It says "all tests pass" without running anything | **Evidence gate**: no real process exit code plus a negative control proving the test can actually fail means it cannot be marked complete; items inherently impossible to verify via machine commands (e.g. aesthetic tone, UX feel) must be explicitly recorded as `unverifiable` with concrete reasons, refusing verbal hand-waving |
| Tens of thousands of log lines blow up the context | **Output governance**: large output is persisted as an artifact and read back by line ranges; only metadata stays in context |

### What you say / What Carlos does / What you see

| What you say | What Carlos does | What you see |
|---|---|---|
| "Implement this plan for the login API, only touch `src/login.js`" | **Open the card**: records the goal, authorized scope, acceptance criteria and verify command; out-of-scope writes are blocked | The task card (or plain-text receipt), allowed scope and next-step guidance |
| "Done — run the verification" | **Verify**: runs `verify.cmd`, records the real exit code, output digest and failure findings, and proves test sensitivity with a negative control | Verification results and findings; on failure, three-part fix guidance and a machine-readable `next` |
| "Can we deliver now?" | **Verdict**: checks verification, negative control and two-axis independent review; the auditor records PASS or a non-pass verdict | Verdict receipt, QA Sheet and manual spot-check checklist; PASS never appears when evidence is missing |

---

## 💊 Four core capabilities

- **📼 Audit trail**: every decision and change goes into a SHA-256 hash chain that can be verified offline. The default is a bare hash, which only detects accidental corruption; setting `CARLOS_FLOW_AUDIT_KEY` upgrades it to HMAC and can detect **deliberate tampering** — verification output states which mode is in use, with no overclaiming.
- **⏪ Plan-based restore (never automatic)**: authorized files are snapshotted at dispatch time; `flow_revert_plan` produces a human-readable restore plan and re-checks file digests. **The plan does not execute itself** — a human confirms first. No silent rollbacks.
- **📝 Honest accounting for unverified items (unverifiable)**: for acceptance items that cannot be proven by automated commands, reviewers must declare them item by item on PASS (`unverifiable: [{ item, reason }]`). Items must strictly match card acceptance text and must have been explicitly marked at card creation via `unverifiableAcceptance`; no gate is relaxed, and reasons are projected onto Section 4b of the delivery QA sheet to eliminate "looks good to me" hand-waving.
- **🧭 Quality & architecture insights (public)**: evidence-backed suggestions for 10 scenarios (weak tests, repeated failures, out-of-scope writes, R13 format pollution, undeclared dependencies, hardcoded secrets, empty catch, plus second-version duplicate implementations, breaking API changes and build artifact residue). Zero hits stay silent; at most Top 2 are shown. Pro/guide modes and a full fix prompt are included. Insights are for user decision only; AI must not execute them, and verdicts/receipts do not change. **Insight output is Chinese-only.** Host boundaries are in [`docs/INSIGHTS_PRODUCT_PLAN.md`](./docs/INSIGHTS_PRODUCT_PLAN.md); acceptance evidence is in [`docs/INSIGHTS_EVIDENCE.md`](./docs/INSIGHTS_EVIDENCE.md).
- **💰 Context savings**: artifact handles, line-range slicing, field projection and progressive schemas. Re-run `npm run bench:tokens`. This run on Windows / Node 22.23.4 measured UTF-8 response bytes: a 5000-line log 273890→5796 B (**−97.9%**), artifact slicing 8248→3188 B (**−61.3%**), status projection 2009→124 B (**−93.8%**), and single-action schema 5972→4518 B (**−24.3%**). These are byte reductions, not verified model-token or billing savings; historical figures do not describe the current implementation.

---

## ⚖️ How it differs from adjacent tools

> In one line: HookGuard / tollbar / native platform hooks mostly solve "**stop the agent from doing damage**". carlos-flow adds "**audit afterwards, restore with evidence, spend less context**".

| Dimension | carlos-flow | HookGuard | tollbar | Native hooks |
|---|:---:|:---:|:---:|:---:|
| Dangerous command blocking | ✅ | ✅ commands + sensitive file reads/writes (Unix / Windows rules) | ❌ does not intercept tool calls; reviews at commit / push / deploy | ✅ possible, write your own script |
| Out-of-scope edit blocking | ✅ file / function scope | rule-level paths (glob / regex deny, no task scope) | ❌ only reviews changes already made | ❌ none built in |
| Change audit trail | ✅ hash chain | partial (local SQLite + audit export, no hash chain) | partial (a report per review, no persistent chain) | ❌ none built in |
| Restore plan | ✅ (plan only, human executes) | ❌ not found | ❌ not found | ❌ none built in |
| Context governance | ✅ artifact slicing | partial (token budget + loop detection, no large-output slicing) | ❌ none | ❌ none built in |
| Write/review separation | ✅ cross-review (standards / spec) | ❌ none | partial (rules + your AI + skeptic pass) | ❌ none built in |
| Verification-driven | ✅ negative control must be meaningful | ❌ does not run verify commands | ❌ does not run tests; only flags tests with no assertions | ❌ none built in |
| Cross-platform unity | ✅ one kernel, many hosts | ✅ 8 agents | ✅ git hook / Claude Code / GitHub Actions | ❌ vendor only |

> ⚠️ **Third-party data notice**: the HookGuard and tollbar columns are **not tested feature by feature**. They are compiled from each project's official docs and repository README (checked 2026-12-12; sources listed under "Third-party sources" at the end of this file).
> Legend: ✅ tested by us, or explicitly stated in their official docs　❌ not found in their official docs — **not proof it is absent**　partial = adjacent but not equivalent

**Which one to pick**
- Just "one command to block dangerous commands" → HookGuard is lighter.
- Just "review what the agent did" → tollbar is more direct.
- Single platform, no extra moving parts → native hooks are enough.
- Need one rule set across tools, plus **audit trail + verifiable restore + context savings** → then consider carlos-flow.

---

## 🚀 Quick Start

### 1. Global installation
```bash
npm install -g carlos-flow
```

### 2. Connect your coding platform
```bash
carlos-flow init --target opencode     # OpenCode: native install (config + two plugins + marker)
carlos-flow init --target claude-code  # Claude Code CLI: writes a PreToolUse hook
carlos-flow init --target kimi         # Kimi CLI: writes a PreToolUse hook (exit code 2 hard block)
carlos-flow init --target vscode       # VS Code native MCP (GitHub Copilot): writes .vscode/mcp.json
carlos-flow init --target generic      # generic export: writes carlos-mcp.json
carlos-flow init --target custom-file --file ./host.json --container mcpServers
# aliases: custom-path / --path; unknown containers, JSONC, broken JSON and symlinked paths are refused
carlos-flow init --all
```

> **Note: a working MCP connection does not mean pre-write interception is active.** MCP configuration only makes the tools callable; pre-write hooks / speed-bump gates require running `carlos-flow init --target ...` for your host and verifying the plugins/hooks are installed with `carlos-flow doctor`. `npm install --ignore-scripts` does not replace init; `postinstall` only bootstraps telemetry, not the gate.

The generated `carlos-mcp.json` uses plain stdio: `command` is the current Node binary and `args` point straight at the packaged `src/index.js`, not the Bridge entry. `init` does not start the Bridge, mint tokens or write global host config; existing `carlos-flow` entries and Markdown rule files keep their original bytes. Only strict-JSON `mcpServers` / `servers` containers are accepted; that is not a claim about any host's native schema. `--all` only merges into hosts that already have a reliable marker (a real `.cursor` directory or a real `~/.config/opencode` directory), otherwise it only does the generic export.

`carlos-flow init --target opencode` is a native install: it merges MCP into `~/.config/opencode/opencode.json` (backup first, append-only, your other keys preserved), copies the judge / trigger plugins into `~/.config/opencode/plugins/`, and writes an install marker. It only adds missing safety fallbacks (credential files, force push, hard reset, `git clean` as `ask`) and never overrides values you already set.

The `claude-code` and `kimi` targets write the **absolute path of the current node** plus the hook script path into the host config, after creating a timestamped backup; re-running is idempotent. `claude` remains the Claude Desktop target and still only does a generic export — it is not a native install.

The `vscode` target writes a project-level `.vscode/mcp.json` (`servers` container) for VS Code native MCP clients (GitHub Copilot). Kilo Code and other VS Code extensions have no dedicated `init` template — put the same stdio command in their own MCP config. VS Code family clients (GitHub Copilot / Kilo Code) have no project-level PreToolUse hook, so gate depth is MCP facade tool calls (not a physical hard block); validated on Windows via real usage feedback (see the real-world status table below).

Qoder and Tongyi Lingma are different products; Claude Desktop and Claude Code are different clients. Hosts that have not been individually installed, connected and invoked on a real machine are not claimed as fully supported (不宣称完全支持).

Reference material (specs and product docs, not our own test evidence): [MCP stdio](https://modelcontextprotocol.io/specification/latest/basic/transports), [Claude Desktop](https://modelcontextprotocol.io/quickstart/user), [Claude Code](https://code.claude.com/docs/en/mcp), [OpenCode](https://opencode.ai/docs/mcp-servers/), [Qoder](https://docs.qoder.com/), [Tongyi Lingma](https://help.aliyun.com/zh/lingma/).

### 3. Verify server status
```bash
carlos-flow flow_status '{"sessionId":"test"}'
```
`"ok": true` in the output means the gate server is ready.

By default only high-risk actions are blocked (destructive deletes, force pushes, credential file writes); everyday edits are left alone. Task cards, negative controls and dual-axis review are opt-in through the facade tools.

---

## ✅ Real-world status (stated plainly)

| Host | Gate depth | Status |
|---|---|---|
| **OpenCode** | In-process plugin decision (speed bump + pre-write block) | ✅ Native install, live regression passed |
| **Claude Code (CLI)** | PreToolUse hook hard block | ✅ `init --target claude-code` implemented, tests pass |
| **Kimi CLI** | PreToolUse exit-code 2 physical block | ✅ `init --target kimi` implemented, tests pass |
| **GitHub Copilot (VS Code)** | MCP facade tool calls (no native PreToolUse hook) | ✅ Real-usage verified (feedback fixes in v3.11.0); not a physical hard block |
| **Kilo Code (VS Code extension)** | MCP facade tool calls (no native PreToolUse hook) | ✅ Real-usage verified (feedback fixes in v3.11.0); not a physical hard block |
| **Cursor / Cline** | MCP protocol integration | ⚙️ Config wired, desktop acceptance not done per-host |
| **Codex** | — | 🔬 No hard gate promised |

> **Cindy migration note**: the public edition no longer officially supports Cindy and does not provide a Cindy install entry or standalone plugin artifacts. Install the dedicated "Carlos Workflow" edition from the Cindy plugin marketplace. The public edition will not remove your old `~/.cindy/ghosts/carlos-flow.json`; if you previously used the direct-install configuration, disable or delete it yourself and restart Cindy so it does not load alongside the marketplace edition.

Feedback from the VS Code family clients (GitHub Copilot / Kilo Code) was fixed in v3.11.0: business rejections now carry `isError`, writes require a real `sessionId` (`unknown` rejected), ordinary project files moved to the metadata tier, `schema_detail` returns the real schema, non-Git workspaces get `git init` guidance, scope wildcard hints, missing `verify.cmd` hint, and CLI `--key=value` / `--help` / `--version` plus `doctor` multi-install inventory. See [RELEASE_NOTES.md](./RELEASE_NOTES.md) for the full list.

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

---

## Automatic Placeholder Retirement

A placeholder created by automatic triggering may be retired only when it is still empty, unconfirmed, unclaimed, undispatched, has no writes or current verification evidence, and is older than five minutes. Retirement is checked on a subsequent eligible `flow_trigger_check` call, not by a background timer. `execute=false` does not retire a card. Missing or invalid evidence keeps the gate closed. The retirement call does not immediately create a replacement card; later requests are evaluated again under normal trigger limits.

This change adds the previously missing MCP production wiring. The caller may supply up to five recent messages from the same session through `recentMessages` (up to 2,000 characters each). They inform trigger decisions, not write authorization; omitted history is not fetched from other conversations. Wiring this input does not prove that every host supplies it. Historical descriptions of automatic five-minute cancellation were premature. The CLI retirement path is not wired, and other host integrations or real-world zero false-trigger rates are not claimed. Retirement updates gate state, archives, and audit records; it does not restore or rewrite project files.

---

---

---

## 💻 Platform support

CI and publication run the same full test plan, checks, real package installation and bridge verification on `windows-latest`, `ubuntu-latest`, and `macos-15-intel`, without `continue-on-error`. macOS uses the standard Intel x64 runner, not a paid larger runner; Intel results do not establish arm64 validation for this release. **Use the Actions receipts for the target commit: historical success is not continuous current success or physical validation of both macOS architectures.** Local Windows checks, historical CLI/VS Code feedback and the host matrix are recorded separately. Cursor / Cline, desktop GUI, native buttons and shortcut channels still require real host evidence. See [platform support notes](docs/PORTABILITY.md) and the [host matrix](docs/HOST_SUPPORT_MATRIX.md).

---

## 📚 Documentation

* [Roadmap and non-goals](./docs/ROADMAP.md) — product positioning and the non-goals we committed to in writing
* [Host support matrix and depth tiers](./docs/HOST_SUPPORT_MATRIX.md) — each host's real gate depth and evidence
* [Tool contracts and review independence](./docs/TOOL_CONTRACTS.md) — one-way channel isolation and interface contracts
* [Platform support and portability](./docs/PORTABILITY.md) — cross-platform coverage list and implementation details
* [OpenCode 5-minute quickstart](./docs/QUICKSTART_OPENCODE.md) — one copy-paste page: install → verify → card → block → evidence
* [Claims evidence](./docs/CLAIMS_EVIDENCE.md) — every hard claim on this page mapped to a code location or a runnable command
* [Swallow & legacy audit](./docs/SWALLOW_AUDIT.md) — per-site reasons for all 41 intentional swallows, plus legacy-branch verdicts
* [Trigger engine guide](./TRIGGER_GUIDE.md) — scoring, side-effect tiers and dual-threshold decisions
* [Migration guide](./MIGRATION.md) — upgrade from older versions or the multi-package layout
* [Changelog](./CHANGELOG.md) — detailed version history
* [Release notes](./RELEASE_NOTES.md) — latest milestones and fixes

---

## 🌟 Highlights & New Features in v3.24.17
### v3.24.17 Changelog: test temp-directory cleanup, isolated-home exit cleanup, and prune --test-temp
- **Root cause**: the test home isolation created a fresh `carlos-test-home-*` directory in the system temp directory on every run and never removed it; other test scripts also left `carlos-lock-home-*`, `carlos-judge-home-*`, `comm-pipeline-*` and similar directories behind, accumulating disk usage and directory entries.
- **Isolated home exit cleanup**: `test/_isolate-home.mjs` registers exit cleanup only when it created `CARLOS_FLOW_HOME` itself; an externally supplied home is never deleted, and cleanup failures do not affect test results.
- **prune --test-temp**: preview by default, delete only with `--apply`; default retention is 7 days (`--older-than` must be positive), and `--root` only accepts an existing absolute directory; only direct real child directories with explicit test prefixes, past the retention window, owned by the current user on POSIX, and not symlinks/junctions are removed; fresh, unrelated, file, link and link-target entries are kept, and deletion failures return non-zero and are reported. `test/clean-command.mjs` adds cases (35 passing in total), and `docs/CI_AND_HOOKS.md` documents the internal helper boundary.

### v3.24.16 Changelog: falsify baseline helper and credential-literal cleanup in ACL test fixtures
- **Root cause**: preparing negative-control baselines relied on manual `git stash push/pop`, which could miss implementation files or withdraw tests and version docs; fixture literals in `test/verify-output-icacls.test.mjs` could be rejected by the pre-backup credential check.
- **Internal baseline helper**: add `scripts/falsify-baseline.mjs` (not shipped in npm), which withdraws only implementation files while keeping regression tests and version docs; docs-only changes refuse to create an empty baseline, and restore verifies every file hash.
- **Tests and docs**: add `test/falsify-baseline.test.mjs` (6 cases) to the shared test plan, rewrite ACL fixture literals at runtime without weakening assertions, and document the helper boundary in `docs/CI_AND_HOOKS.md`.

### v3.24.15 Changelog: reject POSIX environment-variable prefixes in verify commands on Windows
- **Root cause**: a `verify.cmd` written as `VAR=value command` is treated as a command name by `cmd.exe` on Windows, so verification and negative controls can be misreported as failing.
- **Two-layer guard**: Windows card submission rejects the prefix with an actionable fix (set the variable inside the test script, or call `npm test` / `node test/xxx.mjs` directly), and the verify executor checks again before spawning. POSIX platforms keep accepting valid prefix syntax; commands are never rewritten and verification requirements are not relaxed.
- **Tests and docs**: new `test/verify-cmd-portability.test.mjs` (4 cases) is wired into the shared test plan, and `docs/PORTABILITY.md` documents the cross-platform rule and coverage item.

### v3.24.14 Changelog: package-level test asserts zero non-protocol stdout output
- **No silent catch**: `test/package-e2e.mjs` no longer discards invalid JSON lines while parsing real MCP stdout; non-protocol output is collected in `protocolNoise` and asserted to be zero, with count, truncated first line, and parse error in the failure detail.
- **Shared JSONL parser**: `test/_mcp-client.mjs` exports `parseStdioLines` for cross-chunk framing, blank-line skipping, message dispatch, and bad-line callbacks; `startMcpClient` reuses it with unchanged `noise` collection.
- **Tests**: `test/mcp-stdio.mjs` adds assertions for cross-chunk messages and bad lines reaching `onNoise`; negative control fails with the fix removed and passes after restore.

### v3.24.13 Changelog: artifact-handle cleanup failures emit redacted diagnostics
- **No more silent cleanup failures**: when reading handle metadata, deleting an expired registration, or scanning the handle directory fails, a single-line diagnostic is written to stderr with the action, basename, error code, and detail; directory-level scan failures omit the filename and missing error codes are logged as `UNKNOWN`.
- **Redacted without behavior changes**: details are redacted and newlines flattened so absolute paths and credentials never leak; failures are still not thrown, artifact publication continues, and read gates and retention rules stay unchanged.
- **Tests and docs**: `test/verify-output-icacls.test.mjs` adds 3 cases for the three failure paths, redaction, and single-line output (9/9 total); `docs/TOOL_CONTRACTS.md` documents the diagnostic contract.

### v3.24.12 Changelog: configurable fail-closed ACL tool path for Windows private artifact directories
- **Configurable ACL tool path**: new `CARLOS_FLOW_ICACLS_PATH` environment variable selects the executable used to restrict artifact-directory ACLs; when unset, `icacls.exe` from PATH is still used and existing permission tightening stays unchanged.
- **Fail-closed validation**: empty, relative, missing or non-regular-file values are rejected before spawning with explicit error codes and no fallback to the default command; error messages never contain the configured path.
- **Tests and docs**: new `test/verify-output-icacls.test.mjs` passes 6/6 and is registered in the shared test plan; `docs/TOOL_CONTRACTS.md` documents the configuration and error boundaries.

### v3.24.11 Changelog: AI usage policy included in packaging and license gate, with shipped-file verification
- **AI usage policy shipped with the package**: `AI-USAGE-POLICY.md` is included in the plugin build, repository parity checks, npm publish-set validation and package-level installation acceptance, so the usage and crawling boundaries are available in the installed package.
- **License gate covers the policy file**: `scripts/check-license.mjs` now verifies that the file exists, is non-empty and readable, and is listed in `package.json files`; missing, blank or unlisted files exit non-zero with a specific reason.
- **Tests**: `test/license-policy.test.mjs` passes 9/9, covering missing, blank and unlisted policy-file cases plus CLI and build checks; `check:license`, plugin build and package-level tests verify the same coverage.

### v3.24.10 Changelog: license compliance checks (verbatim NOTICE, excluded commercial-use restrictions, CI coverage)
- **Verbatim NOTICE**: the root `NOTICE` file reproduces the full MITNC-1.0 terms verbatim (SPDX `LicenseRef-MITNC-1.0`), states that only Section 2 contains the exclusion and reservation of rights, and explicitly attaches no third-party commercial-use restriction.
- **License check script**: new `scripts/check-license.mjs` normalizes and compares `LICENSE` with the full `NOTICE` text, checks `package.json`, all five README badges and registry license metadata, and rejects reappearance of excluded commercial-use restriction wording; read failures or mismatches exit non-zero.
- **CI and packaging coverage**: `check:license` and `test:license` are registered in the shared check/test list in `scripts/test-plan.mjs` and run under CI `--checks`/`--tests`; plugin builds, repo parity, full audit and package tests all retain `NOTICE`.

### v3.24.8 Changelog: clearer gate error guidance (new-file anchor and changed-card dispatch)
- **New-file authorization anchor guidance**: when `newFilesReason` cannot be located verbatim in user messages or is missing, the gate returns a `NEW_FILE_AUTH_UNANCHORED` guide explaining how to quote the user's explicit authorization and resubmit the card.
- **Changed-card snapshot detection**: when falsify or a PASS verdict finds only snapshots from an older card, the error now states the card changed after dispatch and returns `CARD_CHANGED_AFTER_DISPATCH` with a `flow_dispatch` next action for the current card.

### v3.24.7 Changelog: public edition exits official Cindy support (batch 1: migration entry and docs)
- **Install entry migrated**: `carlos-flow init --target cindy` and `carlos-flow-cindy` no longer write any config or directory; they only print a migration notice pointing to the dedicated "Carlos Workflow" edition in the Cindy plugin marketplace.
- **Coexistence warning**: the notice states that the public edition will not delete the old `~/.cindy/ghosts/carlos-flow.json`; users must disable or remove it and restart Cindy to avoid loading it alongside the marketplace edition.
- **Docs updated**: current status tables, host matrix, install/migration guides and claims evidence drop public-edition Cindy support claims while keeping read-only compatibility for historical audit, telemetry and platform statistics.
- **Breaking change**: the public edition no longer provides direct Cindy installation; other hosts and the shared MCP service are unchanged.

### v3.24.6 Changelog: safe VS Code target merge, legacy install code removal, and install compatibility tests
- **VS Code install target fixed**: `init --target vscode` now merges safely into the project's `.vscode/mcp.json` using the `servers` container, writing `type: "stdio"`, the current Node executable, and the `mcp-start.mjs` argument; existing user entries are preserved and repeated runs are byte-idempotent.
- **Legacy install template code removed**: the unused `legacyInitTemplateReference` implementation is deleted, so initialization goes through safe merging and native host install paths.
- **Install compatibility tests**: added VS Code merge/idempotence coverage, updated the trae/qoder compatibility test to the generic export contract, and registered `test:compat-clients` in the full test plan.

### v3.24.5 Changelog: atomic writes for config and learned rules, and converged gate error guidance
- **Atomic config and learned-rule writes**: engine configuration, learned rules, trigger state, and backups now use atomic writes; on write failure the old file stays intact and no temporary file is left behind.
- **Converged gate error guidance**: missing dispatch snapshots and verification/negative-control evidence mismatches now return `FALSIFY_REQUIRED`; repository-root/cwd errors containing `record` are no longer misclassified as "no card" and return `INVALID_ARGUMENTS` instead.
- **Tests**: targeted regressions and the negative control pass.

### v3.24.4 Changelog: quieter OpenCode notices, read-only runtime health check, and Windows cleanup fix
- **OpenCode notice channel**: mode switches, auto-activation, and existing-card notices now append a source-tagged message via `session.synthetic` instead of altering the system prompt (which invalidates the whole prompt cache); pending checkpoint and `audit_incomplete` reminders stay in session state and are surfaced by `flow_judge status`.
- **Read-only runtime health check**: `carlos-flow doctor --runtime` inspects the audit chain, session state files, negative-control recovery journals, and current project failure memory without writing anything; findings are report-only and output contains no absolute local paths.
- **Windows cleanup fix**: the telemetry uploader background process now starts with the Carlos data directory as its working directory, avoiding EBUSY when tests clean up temporary directories on Windows.
- **Leaner facade descriptions**: the four facade tools and parameter descriptions are tightened to cut duplicated rule text from the tool context; actions, gates, and responses are unchanged.

### v3.24.3 Changelog: uploader drops permanently rejected batches
- **Permanent-rejection self-heal**: when the receiver returns HTTP 400/413/422, the uploader drops the pending batch, resets backoff and next retry time, and continues scanning and uploading new data so a permanently rejected batch cannot block later reports.
- **Retry boundary kept**: 401/403, 408/429, 5xx and network errors keep the pending batch and continue to honor backoff and Retry-After.

### v3.24.2 Changelog: telemetry upload and dashboard hardening
- **Expired pending self-heal**: the uploader drops a pending batch containing events older than the seven-day acceptance window (or invalid timestamps), resets backoff, and continues scanning and uploading fresh data instead of staying stuck in the failure loop.
- **Stats cache and ingest caps**: `/stats` caches results for 5 minutes (the dashboard auto-refreshes every 5 minutes while visible) per D1 binding, invalidated on new batch writes or scheduled cleanup; ingest adds a per-batch total cap of 1,000,000 and a per-group dimension cap of 128, returning 413 without writing.
- **Client local-hour trust boundary**: client-provided `local_usage_hour` buckets are accepted only when their total does not exceed the same batch's `usage_observation` total; otherwise they are dropped and the server recomputes by upload timezone.
- **Scope and dashboard UX**: event metrics and upgrade events are limited to the 90-day window; last-report and 24h report batch/device counts include only devices with call records; the dashboard adds error styling, collapses the key card to "Connected · Change key", silent 5-minute refresh only when the key is unchanged, and `—` placeholders for empty stats.

### v3.24.1 Changelog: telemetry dashboard accuracy, performance and UX, plus workflow guidance and export fixes
- Release result (2026-12-25): `main` and tag `v3.24.1` pushed (release commit `8014f7b`); npm `carlos-flow@3.24.1` (`latest=3.24.1`); GitHub Release `v3.24.1` published; Release workflow run `51796105198` passed identity, all three platform verification, registry/real-install verification and publication.
- **Retention scope**: 7/30-day retention now uses active days (a device counts as retained when it has activity on/after day 7/30 from its first active day); the dashboard marks event metrics as a 90-day retention window, device/lifetime records as cumulative, and days as UTC.
- **Trends and report health**: added a 14-day trend, last report time, and 24h report batch count; the funnel includes document task starts and states that it counts events without deduplication.
- **Performance**: `/stats` runs independent queries in parallel, merges eight metric distributions into one grouped scan, caches timezone formatters, and adds a `metrics_hourly(metric, bucket_hour)` index; warm latency dropped from roughly 280–330ms to 85–95ms.
- **UI and mobile**: header and refresh status on top, collapsible methodology notes, Enter-submit key form, 44px dark controls, busy state to prevent duplicate requests, polling paused in hidden tabs, active funnel segmented control and two-column mobile KPIs.
- **Uploader and workflow fixes**: pending counter restore keeps `local_usage_hour`; structured QA manual checklist with copy guardrails; R11 checks only task-card authorized files and handles net-deletion/new-file skip assertions; submit returns full required-field sets and risk-tier minimal templates, quote candidates use only verified user text with redaction and length limits; removes repo-root `opencode.json` and points `./opencode` export to the template; judge checkpoints add `turn`/`write_count`/`skipped`; falsify credential hints are redacted; `mode_on` audit adds `from_mode`/`source`.

### v3.24.0 Changelog: OpenCode session binding and observability, telemetry dashboard scope, and event-time hour buckets
- Release result (2026-12-24): `main` and tag `v3.24.0` pushed (release commit `17fc99d`); npm `carlos-flow@3.24.0` (`latest=3.24.0`); GitHub Release `v3.24.0` published; Release workflow run `51574198019` passed identity, all three platform verification, registry/real-install verification and publication; main CI run `51574129182` passed on all three platforms.
- **Event-time local hours**: the uploader aggregates `local_usage_hour` from each `usage_observation` record's own timestamp in the local timezone; the Worker accepts client-provided hours without regenerating them from upload time, while older clients keep the server fallback so offline backfills no longer collapse into the upload hour.
- **Called-device dashboard scope**: DAU/WAU/MAU, average active days, 7/30-day retention, average lifespan, and recent-report age only count devices with call records; install-only scanners/mirrors are listed separately and today's total active count is kept; new version and OS distributions cover called devices only; cumulative upgrades count `install upgrade` events; geo and channel heartbeats are labeled as per-upload-batch counts; legacy `raw~carlos-flow-trigger` is merged into OpenCode for display.
- **Core workflow funnel**: adds task start -> claim -> save result -> run verification -> verdict with 7-day / 30-day switching; removes the unused cross-tool profile dead code and API field.
- **OpenCode session binding and observability**: Carlos tool calls from OpenCode bind to the host's real sessionID (an explicit valid sessionId is preserved); `usage-metrics` supports `--platform opencode`, reports session_ref / decision_ms coverage and p50/p90 decision duration; `doctor` checks the carlos-gate skill, runtime evidence, and plugin fingerprint; `init --target opencode` installs the skill, with quieter trigger and checkpoint notices.
- **Shared usage contract**: Carlos tool whitelist, MCP prefix parsing, and block-kind mapping are exported from `src/usage-events.cjs` and reused by the OpenCode judge plugin.

### v3.23.0 Changelog: telemetry timeline and block-category fixes, OpenCode agent and config restore
- Release result (2026-12-24): `main` and tag `v3.23.0` pushed (release commit `a49b0dc`); npm `carlos-flow@3.23.0` (`latest=3.23.0`); GitHub Release `v3.23.0` published; Release workflow run `51508756533` passed identity, all three platform verification (including privacy filter), registry/real-install verification and publication; main CI run `51508757070` passed on all three platforms.

### v3.23.0 Changelog: telemetry timeline and block-category fixes, OpenCode agent and config restore
- Telemetry's 24-hour distribution now counts only ordinary tool-call observations (`usage_observation`); the separate `local_usage_hour` metric stores device-local buckets, while historical UTC data falls back to the viewer's browser timezone and is no longer mixed with system operations or blocks.
- Block reasons return to upload as fixed enum categories (no paths, commands, or raw text); anonymous session refs, decision durations, and sanitized tool names stay local. The System Operations panel now states it covers gate audit and system checkpoint events only.
- `init --target opencode` installs the managed Carlos agent under `agents/` with concise guidance and never overwrites unmanaged user files; new `usage-metrics` reports read-only 7-day / 30-day workflow adoption ratios.
- New `refresh` backs up then refreshes configured host entries with a manifest; new `restore-configs <manifest>` verifies SHA-256 before restoring; `doctor` reports actual host versions and mismatch hints.
- Backups gain a size cap; retired plugin/skill backups move out of host scan directories with a manifest and can be restored via `restore <manifest>`; test sessions are tagged, long inconclusive sessions archive without deletion and remain restorable; MCP stdio is quiet by default and malformed audit tail lines write structured diagnostics.

### v3.22.1 Changelog: macOS release-validation fix plus the v3.22.0 OpenCode changes
- Release result (2026-12-23): `main` and tag `v3.22.1` pushed (release commit `bf03074`); npm `carlos-flow@3.22.1` (`latest=3.22.1`); GitHub Release `v3.22.1` published; Release workflow run `51267927853` passed identity, all three platform verification (including the full tests after the macOS symlink-path fix), registry/real-install verification and publication; main CI run `51267927770` passed on all three platforms.

- **Release validation fix**: fixed the OpenCode JSONC init test on macOS where the symlinked temp directory triggered the installer's symlink-parent guard; the test now resolves the real temp path while production safety checks stay unchanged.
- **No more missed multi-turn triggers**: the OpenCode trigger plugin passes the latest five real conversation messages as `recentMessages`, covering plan selections and terse follow-ups such as "use plan B", "改下", "在试试" and "test everything", including affirmative requests with an incidental restriction ("only change a.js, don't commit"); short replies still stay quiet without a proposal context.
- **Quieter child sessions and checkpoints**: child/subagent sessions no longer auto-create placeholder cards or receive "Carlos enabled" notices; identical checkpoint feedback is deduplicated by write generation and text fingerprint so synthetic turns stop repeating it, while new writes or a clean check restore feedback.
- **Safer installation and diagnostics**: `doctor` compares installed plugin SHA-256, warns about legacy `requirement-gate.js`/skills, and `init --target opencode` idempotently refreshes plugins, marker and managed commands without rewriting `opencode.jsonc`; the `mcp-start.mjs` entry maps back to the in-process core, and `prune/clean --help` prints usage.
- **Facade and localization**: `schema_detail` finds actions across facades and reports ambiguous candidates; `carlos_verify(action:"experience")` lists/confirms/rejects/deletes project experience candidates with parameters and audit checks; runtime zh/en UI text and English mode-switch commands are added, and `carlos_manage` documents `mode` plus session binding.
- **Guardrails and verification**: every non-exempt agent (including carlos/executor) goes through credential, gate-state, scope and dangerous-command checks; OpenCode permission denials record `block_kind` and non-tool permission actions no longer write unknown observations; full tests, checks, packaging and privacy filtering pass.

### v3.21.1 Changelog: unified cleanup entry point and tighter argument safety boundaries
- Release result (2026-12-23): `main` and tag `v3.21.1` pushed (release commit `3231318`); npm `carlos-flow@3.21.1` (`latest=3.21.1`); GitHub Release `v3.21.1` published; Release workflow run `51202079024` passed identity, all three platform verification (including privacy filter), registry/real-install verification and publication jobs; main CI run `51202078803` passed on all three platforms.

- Test-residual cleanup now runs through `prune --test-residuals`; `clean` remains as a compatible alias that forwards automatically. Help text, tool contracts and the OpenCode quickstart are updated accordingly.
- `--older-than` requires a positive number of days and errors on invalid values instead of silently falling back to no time limit; `--prefix` can only narrow within built-in test prefixes, and unknown, conflicting or `--all` arguments are rejected so real sessions are never deleted by mistake.
- Cleanup regression checks expanded to 18 assertions; full tests 73/73, checks 21/21 and package verification 2/2 all pass.

### v3.21.0 Changelog: resilient card creation, deep backup pruning, confirmation prompt alignment and test isolation

- Hardened parameter tolerance and crash prevention during card creation, ensuring safe fallback and zero state corruption.
- Deep snapshot pruning and blob garbage collection, strictly excluding host configs and preventing disk bloat.
- Aligned user confirmation prompts and contracts, explicitly delegating confirmation UI to trusted host entry points.
- Reinforced test suite isolation, preventing test environment variable leaks and improving MCP process lifecycle stability.

### v3.20.0 Changelog: compatible crash-resistant card creation, renewable confirmations, host-config-free backups, quote completion, real hook counts and quieter telemetry

- Card creation accepts JSON-stringified arrays and single values by normalizing them before the same schema checks (scalar types, enums and authorization stay strict). Validation failures are logged safely instead of crashing; a failed automatic activation step no longer reports success or mutates existing state.
- Pending confirmations no longer hard-expire after 10 minutes: clicking an expired request renews it for one-time use (7-day retention cap stays); backups store business state only, skip host/gate/telemetry config files and reclaim old copies while keeping the latest 3 versions per file.
- Unmatched quotes now return interactive completion guidance distinguishing empty source, read failure and quote mismatch, with steps to register or copy the exact words and retry; no fabricated quotes and no automatic bypass. Doctor now parses JSONC properly and uses the real hook count to decide effectiveness.
- Telemetry bootstrap drops the synchronous main-thread lookup, checks throttling before reading preferences, and test-session records are excluded from global metrics; automatic activation only shows "Carlos 已启用".
- Release result (2026-12-22): `main` and tag `v3.20.0` pushed (release commit `89e2e72`); npm `carlos-flow@3.20.0` (`latest=3.20.0`); GitHub Release `v3.20.0` published; Release workflow run `50955816278` passed identity, all three platform verification (including privacy filter), registry/real-install verification and publication jobs.

### v3.19.0 Changelog: read-only commands no longer blocked, reports count hook denials, test isolation and privacy guard fixes

- The pre-write hook now allows provably read-only inspection commands: `git log --oneline`, `git -C <dir> log`, `git --no-pager`, `git branch -vv`, `git tag -l`, `git remote -v`, plus `du`, `cut`, `sort`, `uniq`, `tree` and similar; `git log -p`, `git -c`, `sort -o`, `tree -o` etc. are still blocked. When a command cannot be proven read-only, the message suggests Read/Grep/Glob or splitting it into simple commands.
- Workflow reports now read hook denials recorded locally in `gate-usage`, so they no longer show "0 blocked today"; the test plan gives each suite its own temporary state directory instead of the real one.
- The privacy guard detects `/c/Users/<name>` and `/mnt/c/Users/<name>` style user directories (case-insensitive) and the local hostname; leftover hostnames and session IDs were removed from the host support matrix and claims evidence docs; cross-review closed read-only bypasses (signature format placeholders, abbreviated `sort` long options and Windows switches, `uniq -`); the failure-memory reject/delete tool now ships in the package.

- Release result (2026-12-21): `main` and tag `v3.19.0` pushed (release commit `dab019b`); npm `carlos-flow@3.19.0` (`latest=3.19.0`); GitHub Release `v3.19.0` published; Release workflow run `50924579582` passed identity, all three platform verification (including privacy filter), registry/real-install verification and publication jobs.

### v3.18.0 Changelog: report three-state metrics and next guidance, /carlos-report command, telemetry raw dimensions

- Work reports use approved / pending review / not approved with a separate "pending items you need to handle" vs "no action needed" split and ratios; legacy cards merge by session and nearest time without false partial flags; reports work even when session state is corrupted.
- All failure paths return a consistent machine-readable `next`; card creation errors distinguish missing quote source, unmatched quote, unanchored new-file authorization and missing path. `init` for Claude Code / OpenCode installs the Carlos-managed `/carlos-report` command; `doctor` reports it read-only and `uninstall --commands` removes only managed command files.
- OpenCode `opencode.jsonc` is detected: init refuses to create or rewrite `opencode.json`, and doctor reports JSONC/dual-config read-only. READMEs and quickstarts clarify that an MCP connection does not mean pre-write hooks are active.
- Telemetry preserves real out-of-whitelist file suffixes and sanitized raw identifiers for unlisted hosts; the dashboard reports local-hour usage by device timezone (browser-timezone fallback for legacy data), removes the non-existent Cindy channel row, explains legacy active-day heartbeats, and keeps generic terminal/CLI direct usage out of AI host distribution. Japanese and Russian READMEs plus core docs are added.
- Release result (2026-12-21): `main` and tag `v3.18.0` pushed (release commit `f7e446f`); npm `carlos-flow@3.18.0` (`latest=3.18.0`); GitHub Release `v3.18.0` published; Release workflow run `50782614999` (attempt 2 rerun) passed all three platform verification (including privacy filter) and publication jobs.

### v3.17.0 Changelog: workflow reports (HTML / Markdown)

- Added `flow_report` (also reachable via `carlos_manage(action:"report")`): read-only report from local task state and audit logs in self-contained HTML (inline CSS/SVG, dark mode, narrow-screen layout, CSP, no external assets/scripts) or Markdown; ranges today / last 3 days / last week / last month / since install.
- Returns fixed summary lines (approved / unapproved / blocked) plus dynamic next-step guidance; saves to `CARLOS_FLOW_HOME/reports/`, keeping the latest 30 reports in total; generation does not modify gate state, audit chain or telemetry and never outputs user quotes, full session IDs, absolute paths, commands or credentials.
- Accepted/snapshot/falsify audit events now include `card_ts`, and real verification writes a lightweight `verify_result`; historical gaps display "no historical check records"; `flow_stats` includes reports usage. No native host slash command was added in this round.
- Release result (2026-12-21): `main` and tag `v3.17.0` pushed (release commit `e6ae79c`); npm `carlos-flow@3.17.0` (`latest=3.17.0`); GitHub Release `v3.17.0` published; Release workflow run `50764108122` passed all three platform verification (including privacy filter) and publication jobs.

### v3.16.1 Changelog: least-privilege npm token release-path verification

- No product code or runtime behavior changes; this release verifies the npm publish, registry receipt, real installation and GitHub Release path using least-privilege granular tokens after old classic tokens were revoked.
- Release credentials were rotated to granular tokens limited to `carlos-flow`; old classic tokens were deleted; account-level 2FA and npm Trusted Publisher (OIDC) are not configured yet, so this release still uses token authentication.
- Release result (2026-12-20): `main` and tag `v3.16.1` pushed (release commit `27d9a60`); npm `carlos-flow@3.16.1` (`latest=3.16.1`); GitHub Release `v3.16.1` published; Release workflow run `50645153338` passed all three platform verification (including privacy filter) and publication jobs; this verified least-privilege npm granular token authentication, not OIDC.

### v3.16.0 Changelog: privacy release guard, telemetry reliability, task handbook and safe artifact handles

- Privacy scanning now blocks local paths, API keys/tokens, private release/monitoring/admin URLs and sensitive filenames before commit, push, CI and npm/GitHub publication; private deployment identifiers are cleaned from the current tree.
- Telemetry fixes cover MCP auto-start upload, real allow/deny/error usage observations, schedule inheritance, stable retries, full-ACK deduplication, redacted diagnostics and MAU display on the dashboard; existing clients need an upgrade to receive the fix.
- Guardrail extensions add unified machine-readable `next` guidance, failure-memory occurrence/upgrade/reject/delete controls, test and static WARN checks, acceptance-map recommendations and file-type-derived manual checklists.
- Added opaque artifact handles (`carlos-artifact://`) for safe CLI/direct slicing and deterministic task handbook export after authoritative PASS (`carlos_review(action:"handbook")`); release dispatch supports `latest`/`next` dist-tags and optional `token`/`oidc` authentication.

- Release result (2026-12-20): `main` and tag `v3.16.0` pushed (release commit `bd83c69`); npm `carlos-flow@3.16.0` (`latest=3.16.0`); GitHub Release `v3.16.0` published; Release workflow run `50584651351` passed all three platform verification and publication jobs; main CI run `50584624349` passed all three platforms on attempt 2; the telemetry Worker was deployed and verified.

### v3.15.0 Changelog: remove OpenCode quick choice and bindings, contain automatic placeholder cards

- Removed quick choice: no more `1/2` pending choice state, user-message rewriting, candidate notices, or the `opencode-bindings.json` binding table. Replies of `1/2` are no longer used for card selection and are handled as ordinary messages; legacy binding files are ignored and not deleted.
- Simplified OpenCode pre-write scope resolution: own writable-valid card first, then the project's single active card. An invalid or activation-pending own card no longer blocks single-card enforcement; multiple active cards are never guessed or bound; a resolved single card still denies targets that cannot belong to it.
- Automatic placeholder limits: `flow_trigger_check` accepts an optional `opencodeHost` flag from the OpenCode trigger plugin. When the current session has no card but the project already has active cards (except when the session's own completed card receives an explicit new request to switch cards), no placeholder is created; the plugin passes a plain-text list of existing cards (goal, scope, `sessionId`) as system context for the model to relay in its reply (showing only goal and scope, never `sessionId` to the user, and never asking the user to reply with a number). Other hosts keep the previous behavior, and a project with no active cards still opens a placeholder.
- Migration guidance: to continue a card, say in natural language "continue the <goal> card"; for a new task, say "this is a new task". A new task first confirms which files to change, how to accept it and how to verify it before creating a new card. Plain-text notices are relayed to the user by the model.
- Preserved: read-only fallback, card-validity rules, mtime prefilter performance, mode commands and failure guidance. OpenCode still has no native visual card push.
- Release result (2026-12-19): `main` and tag `v3.15.0` pushed (commit `c1c9d32`); npm `carlos-flow@3.15.0` (`latest=3.15.0`); GitHub Release `v3.15.0` published; Release workflow run `50498159929` passed all verification and publication jobs; local full tests, checks and 28/28 mutation negative controls passed.

### v3.14.0 Changelog: OpenCode pre-write scope enforcement, single-card resolution, read-only fallback and binding cleanup

- OpenCode pre-write scope enforcement: a session's own task card takes priority; after the user picks a task card via quick choice (reply 1/2), the pre-write check evaluates scope against the selected card and rejects out-of-scope writes. Bindings are written only from verified user messages and only after verifying the target card is still valid and belongs to the current project; cross-project or inactive cards never create a binding and clear stale bindings.
- Single active card & strict denial: without an own card or valid binding, exactly one active card in the current project is resolved for the pre-write scope check (without writing a binding or impersonating a user choice); multiple active cards are never guessed; if a binding or single-card resolution succeeds but the target cannot belong to that card, it is denied as out-of-scope.
- Unified validity: the 4-hour window is never extended by last_user_ts; core candidate lists, binding validation and pre-write scope lookup share the writable-scope/state rule (not stale/completed/PASS/activation-pending, and scope+new_files non-empty). Candidates and bindings additionally require a non-empty goal; pre-write scope lookup keeps the legacy state-file mtime fallback when card_ts is missing so old cards are not misread as uncarded. The plugin's separate quick-choice candidate list still uses its previous rule.
- Read-only fallback: read-only tools without sessionId match active task cards in the current project; a single active card is auto-filled, while multiple cards return an ambiguity hint with a difference summary instead of guessing. Write operations still require an explicit sessionId.
- Pre-write performance: core candidate lists pre-filter historical states by state.json mtime (4-hour window plus 5-minute safety margin) and remove duplicate state/binding reads on the unbound path.
- Binding cleanup: bindings are cleared when the session gets its own card, when the bound card becomes invalid, or when the binding expires; bindings only affect scope checks and never carry bypass or exemption state.
- Release result (2026-12-18): `main` and tag `v3.14.0` pushed (commit `e2a18da`); npm `carlos-flow@3.14.0` (`latest=3.14.0`); GitHub Release `v3.14.0` published; Release workflow run `50324560289` succeeded; main CI run `50324507064` passed all three platforms on rerun.

### v3.13.0 Changelog: exact scope for protected instruction files, manual QA checklist and consolidated guidance

- Protected instruction files (AGENTS.md / CLAUDE.md / GEMINI.md, etc.) must be listed exactly in the task card scope; directory prefixes no longer authorize them, with one shared check used by the Hook and post-change scope enforcement.
- QA delivery sheets now include a manual verification checklist (does not affect PASS or the unverified list); unified failure guidance adds no-card, auditor read-only, incomplete cross-review and stale verification scenes with a copyable AI fix prompt in guide mode.
- Generic acceptance words emit a WARN only (not blocking); OpenCode quick-choice trigger filtering, wording and tests are tightened.

### v3.12.9 Changelog: OpenCode desktop adaptation & friendly guidance

- Complete OpenCode desktop adaptation: recognizes user messages via desktop metadata, delivers mode-switch receipts via system context without rewriting original text.
- Unified 3-part friendly failure guidance (What happened / Why / What to do next) across verify failure, scope boundary violation, credential/config protection, and pending activation placeholder cards with guide & pro mode tone support.

### v3.12.8 Changelog: pin the standard macOS verification runner

* Pin blocking macOS verification to the standard Intel x64 runner instead of the floating arm64 queue that repeatedly failed to acquire a runner. Keep all three operating systems, full tests, checks, package installation and release gates.
* Do not introduce paid larger runners or claim Intel CI validates arm64 or desktop applications. Production code and official-artifact checks are unchanged; historical tags and failure evidence stay intact.


### v3.12.7 Changelog: verified official artifacts for post-publish installation

* Install the artifact from the official version endpoint after checking package name, version, release SHA and both digests. This avoids a second name-based metadata resolution returning ETARGET; it is not a source-package substitute.
* Network reads and process cleanup are bounded. Unconfirmed cleanup preserves evidence and blocks completion; product init, generated configuration, MCP facade and rejection checks remain required.


### v3.12.6 Changelog: preserve the primary npm installation failure

* Preserve the original npm exit code and output before aggregating an evidence-write failure. ENOSPC/EACCES no longer replace the installation error.
* A real offline missing-package test verifies both failures. Successful installation with failed evidence storage still blocks completion; production gates and historical tags are unchanged.


### v3.12.5 Changelog: parallel test cleanup and publication evidence

* Judge tests own separate work directories and remove only their own files. A real child-process exit regression preserves the other test’s 55-file project without serializing tests or weakening the file limit.
* Public installed-package verification is separated from publication credentials. Stages, exit codes, signals and redacted output are retained on success and failure; a failed installation still blocks the formal Release.


### v3.12.4 Changelog: installed-package checks and Windows path identity

* Installed-package verification removes the source-root override and connects using the generated command and complete arguments. A wrong copy is rejected even when its version matches.
* Insights compare canonical physical paths on Windows, preventing 8.3 aliases from producing empty evidence. Real aliases, a different repository and wrong configuration have regression coverage; full three-OS verification remains required.
* Previous tags and failure records stay unchanged; this patch includes all earlier safety, insights and telemetry fixes.


### v3.12.3 Changelog: restore validated three-OS publication

* Fix invalid runner context in job environment. Initialize isolated state directories in a run step via GITHUB_ENV.
* Add context regression and actionlint validation. Keep the failed v3.12.2 tag unchanged; this patch includes all safety, production insights, telemetry and installed-package fixes.


### v3.12.2 Changelog: safety boundaries, production insights and installed-package verification

* Reject wildcard new-file authorization, validate every write target and deny hook failures; opaque scripts belong in the controlled verification entry.
* Bind insights to the current task and bounded incremental evidence. Keep full evidence separate from Top 2; status reads do not consume suggestions, and issued responses or message matches do not prove a click.
* Keep default telemetry scheduling while adding persistent opt-out and no automatic reinstall after schedule removal. Ingest mode is explicit, dashboard permission is separate, requests are bounded, writes are idempotent and retention cleanup has a scheduled entry.
* Share the test plan with CI; stop publication on registry uncertainty and verify package initialization, generated configuration and real MCP calls after installation.
* Native quick-fill and real host clicks remain evidence-dependent; anonymous device identifiers do not prove user counts.


### v3.12.1 Changelog: telemetry channel classification fix and /e ingest authentication

* **Channel classification fix**: `detectChannel()` now matches the author field case-insensitively, so the official package is no longer misclassified as `external_fork`; existing production install rows were corrected to `npm_cli`.
* **`/e` ingest authentication**: when `INGEST_KEY` is configured, the Worker requires a matching `x-carlos-key` header (or `?key=`) on `POST /e`; missing or wrong keys return 401. Clients send it via `CARLOS_FLOW_TELEMETRY_KEY`.
* **Tests**: added regression cases for channel detection and `/e` authentication in `test/telemetry-worker-auth.test.mjs`.

### v3.12.0 Changelog: evidence insights, host click receipts and telemetry auto-bootstrap

* **Evidence insights**: 10 evidence-backed scenarios with silent zero-hit behavior, deduplicated Top 2 output, pro/guide modes and full fix prompts; insights are advisory only and never change verdicts or task receipts.
* **Host capability matrix and click receipts**: Cindy renders `cindy-ui` cards with native send buttons, other public hosts get plain text; prompt digests are pre-registered when cards are generated and matched against real user messages to write receipts (raw prompts are not stored); the native double-Ctrl quick-fill channel probe reports unsupported when a host lacks the complete interface.
* **Telemetry auto-bootstrap**: after init, hooks and global install, throttled every 6 hours; supports explicit opt-out, internal-device exclusion, CI/MCP_ROOT isolation and `CARLOS_FLOW_TELEMETRY_BOOTSTRAP=0`.
* **Acceptance and evidence**: 19 frozen cases, 15 normal samples, external blind-eval statistics, evidence pack persistence/read-only verification and real-source mutation negative controls.

### v3.11.3 Changelog: pure-new-project card creation and WorkBuddy new_files write gate

* **Empty-directory projects can open a card**: `scope: []` + `newFiles` now authorizes new files, and missing parent directories may be created with the file; overlapping scope/newFiles, out-of-root/link/existing/sensitive paths remain blocked.
* **WorkBuddy hooks accept `new_files`**: both the pre-write hook and shared `card-scope` include `new_files`; shell relative-path writes are no longer misclassified as sensitive paths.
* **Nested new-directory snapshots**: new files under new directories are correctly recorded as `created:true` for dispatch snapshots.


### v3.11.2 Changelog: fix a typo in the 3.11.1 release notes

* Corrected the 3.11.1 note to say the 3.11.0 section originally read "54/54", and fixed the 3.11.0 section itself from "54/54" to "53/53" (matching `npm run check:ci-coverage`: 53 suites). No code or behaviour changes.


### v3.11.1 Changelog: documentation accuracy (test counts / quickstart progress / cross-platform status)

* **Test count corrected**: the 3.11.0 notes said "54/54"; `npm run check:ci-coverage` actually covers 53 suites (53/53).
* **Progress clarified**: the 5-minute quickstart item in `docs/ROADMAP.md` is marked partial — OpenCode has [the quickstart](./docs/QUICKSTART_OPENCODE.md); Cindy / Kimi CLI / Claude Code are still pending.
* **Cross-platform wording aligned**: removed stale "Windows-only / unverified" paragraphs from `docs/PORTABILITY.md`; stages 2–5 are marked done in v3.9.2, matching [HOST_SUPPORT_MATRIX.md](./docs/HOST_SUPPORT_MATRIX.md).


### v3.11.0 Changelog: fixes from real-host feedback (path alias / required sessionId / metadata tier / CLI)

* **macOS path-alias false blocks fixed**: `/tmp` and `/private/tmp` are the same directory; literal comparison made a real card look missing. New `realKey()` folds real paths, used by `card-scope` and protected-path checks.
* **Business rejections now carry `isError`**; **writes require a real `sessionId`** (`unknown` is rejected with next steps).
* **`package.json` / lockfiles / Dockerfile / Makefile are no longer "sensitive"**: they move to a metadata tier (confirm, passable); credential tier (`.env`, `id_rsa`, `.npmrc`) stays hard-sensitive.
* **CLI finally ergonomic**: `--help`, `--version`, `prune`, plus `--key=value` flat args (no JSON quoting in PowerShell); bridge reuses a same-identity process before starting a new one.
* **`schema_detail` returns the real schema**; `doctor` lists multiple installs and dead entry paths; `flow_stats` adds `backup_top`.
* New: [OpenCode 5-minute quickstart](./docs/QUICKSTART_OPENCODE.md).


### v3.10.6 Changelog: official Claude Code hooks structure, packaged benchmark, and macOS dual-architecture verification

* **Official Claude Code hooks format**: `init --target claude-code` now writes a compliant `hooks: [{ type: "command", command, args, timeout }]` array conforming to official settings schema, while smoothly migrating legacy flat entries and keeping user backups.
* **Benchmark included in package**: `scripts/bench-tokens.mjs` is now added to npm package whitelist (`files`), enabling package users to run `npm run bench:tokens` directly on their installations.
* **macOS dual-architecture verification recorded**: recorded physical test results on both Apple Silicon M5 (arm64, Darwin 25.3.0, Node v24.21.0) and Intel i7, covering 2/0/2 mechanical blocking, discriminating negative control, and launchd symmetrical registration/uninstallation.


### v3.10.5 Changelog: macOS command-line smoke test on real hardware; two silent failures fixed

* **macOS smoke test on real hardware (command line)**: on an Intel MacBook Pro (macOS 15.7.9, version 3.10.3) the entry first line is LF (no `\r`), and calling the hook script directly gives 2/0/2 (no card blocked / in-scope allowed / out-of-scope blocked). After the release, 3.10.5 was re-tested on Apple Silicon (MacBook Air M5, macOS 26.3.1): both checks above, the full gate chain (including the negative control), and launchd register + unregister through the `/tmp` symlink path all passed. **Not yet verified on real hardware**: interception inside a real host (Claude Code etc.) with the hook loaded, timeout process-tree cleanup, host config install/uninstall restore, and GUI desktop hosts. A smoke test is not full acceptance; see `docs/PORTABILITY.md` (Linux still has CI evidence only).
* **Two "looks successful but does nothing" bugs found on the Mac and fixed**: (1) invoking the uploader through a symlinked path (macOS `/tmp` → `/private/tmp`) failed the entry check, exiting 0 with no output; (2) `--install-schedule` was never parsed and degraded into "run once, upload included" — now it registers only and never uploads.
* **Tests with negative controls**: 6 new cases; re-injecting the old comparison immediately fails (exit 0 with empty output — exactly the symptom seen on the Mac).


### v3.10.4 Changelog: `shared.js` split completed (1008 → 679)

* **Split one block at a time**: `shared.js` went from 1008 to 679 lines via `shared-context` (request scope), `shared-repo` (repo root & dispatch dir), `shared-projection` (field projection plus `ok`/`fail` wrappers) and `shared-guide` (guide-mode human messages). The export surface is unchanged, so all importers are untouched.
* **Answering the earlier failure**: every block was followed by a `test:audit` run (44 checks) — three blocks, 44/44 each, instead of moving four modules at once.
* **Fixed a brittle gate**: the "placeholder card must be complete before dispatch" claim in `check:claims` used to locate code by string window; it now asserts against the parsed tool block.
* `gate-verdict` (887) and `gate-submit` (879) are the only files still above 800 lines — each is a single tool's handler body.


### v3.10.3 Changelog: mutation coverage for the split seams

* **28 mutants**: added M27 (artifact session-identity check) and M28 (declared-unverifiable acceptance-item check), both manually verified — the suite fails with the mutation and passes after restoring. New files are no longer a blind spot for mutation coverage.
* **Anchor resolution across a file family**: after the split an anchor may live in any `gate-*` file, so resolution now requires exactly one cross-file hit; `check:anchors` passes 28/28.
* **One reverted refactor, documented honestly**: splitting `shared.js` into four modules reproducibly broke one `test:audit` case; the root cause was not found within budget, so the split was reverted rather than shipped. The follow-up (incremental one-block-at-a-time) is recorded in ROADMAP.


### v3.10.2 Changelog: handlers split by domain (structural only)

* **Oversized files split**: `gate.js` (2196 lines) into submit / verdict / dispatch / claim plus shared helpers; `infra.js` (1329) into status, task and trigger groups; `verify.js` (862) with artifact reading extracted. **The largest file dropped from 2196 to 1008 lines.**
* **Zero behavior change**: all 31 tools keep the same names, parameters and gate decisions; `test:all` is green across 50 suites.
* **Still guarded after the split**: tool discovery now scans the whole directory, so new files automatically join the duplicate-registration / stub / parameter checks instead of relying on a hardcoded list.
* Three files remain above 800 lines (`shared.js` 1008, `gate-verdict` 887, `gate-submit` 879); the reason and the follow-up split plan are recorded in ROADMAP — they are the module hub and two single-tool handler bodies.


### v3.10.1 Changelog: every intentional swallow reviewed

* **All 41 intentional swallows reviewed**: of 571 catch blocks across runtime code, 0 are fully empty, 41 are comment-only, 530 handle the error. Each of the 41 now states `可吞：<reason>` and is listed in [docs/SWALLOW_AUDIT.md](./docs/SWALLOW_AUDIT.md) (file:line + reason + category). No site swallows a gate failure.
* **Two silent fallbacks now leave a trace**: an unparseable audit tail line writes to stderr and points at `verifyAuditChain`; a corrupt trigger state explains the session and the reason instead of silently starting fresh.
* **Legacy branches reviewed by category**: read-only legacy memory stats, old session dirs, legacy audit-line counting, `legacyNonGit` fingerprint compatibility, and the `CARLOS_FLOW_TOOL_SURFACE=legacy` switch — none silently falls back to old behavior.
* **Mechanical guard**: `npm run audit:catch -- --check` fails on any unmarked comment-only catch, and `test:meta` asserts "unreviewed = 0"; both run in CI.


### v3.10.0 Changelog: declared-unverifiable acceptance items and a richer delivery sheet

* **Unverifiable acceptance items**: `flow_verdict` now accepts `unverifiable: [{ item, reason }]` on PASS — `item` must be the exact acceptance text from the card and `reason` is mandatory. It **does not relax any gate** (verify / negative control / dual-axis still required); it only records "this one cannot be proven by a command" in state, the audit chain and the delivery sheet. Max 20 items, 4KB total; invented items and empty reasons are rejected.
* **Delivery sheet is more readable and actionable**: failures now list `file:line` findings (up to 8); a new section 4b lists declared-unverifiable items with reasons, and the PASS headline notes "N items declared unverifiable"; the revert entry is now a copy-pasteable `flow_revert_plan({ sessionId: "..." })`.
* **Tests**: 27 new assertions, including a real end-to-end run (submit → dispatch → verify → falsify → dual axes → PASS with declaration → read state → sheet projection); the suite is wired into CI, coverage is 50/50.


### v3.9.4 Changelog: closing CI coverage gaps and doc contradictions

> No guardrail behavior changes. The point is making "green" actually mean something: wire the suites that only ran locally into CI, and fix docs that contradicted themselves.

* **CI coverage closed** (`.github/workflows/ci.yml`): `comm-output`, `comm-progress`, `comm-pipeline`, `platform-init`, `sentiment`, `activation-eval` and `check:test-isolation` previously existed only in `test:all` — neither CI nor the release pipeline ran them. All are wired now.
* **Meta-test against regressions** (`test/ci-coverage.test.mjs` + `scripts/ci-coverage.mjs`): asserts every suite in `test:all` is executed by a workflow and that `bench:tokens` is wired; adding a suite without wiring it now fails CI.
* **Benchmark in the pipeline**: `npm run bench:tokens` runs in CI and writes JSON, so the README numbers are re-measured on every push.
* **Security audit no longer swallowed**: `npm audit --audit-level=high` dropped `|| true`; `lint` is no longer an echo placeholder but real static checks (stub handlers / dead code / parameter promises).
* **Doc contradictions fixed**: the four unchecked "cross-platform (v3.11.0)" items in `docs/ROADMAP.md` actually shipped in v3.9.2 — now checked with the version noted; "47 empty catches / 19 legacy" is replaced by the `npm run audit:catch` metric (570 catch blocks, 0 fully empty, 41 comment-only, 67 legacy lines).
* **Historical numbers note**: percentages in the v3.4.x sections below use the old measurement setup and are **superseded by `npm run bench:tokens`**; do not compare them directly with the new ones.


### v3.9.3 Changelog: copy aligned with facts, positioning converged, reproducible context benchmark

> No guardrail behavior changes in this release — only what we say about the project, aligned with code and CI facts.

* **Support claims aligned with CI reality** (`docs/ROADMAP.md` / `docs/PORTABILITY.md`): removed stale "Windows only" statements; the three open items (entry CRLF, telemetry auto-registration, security rule gaps) are marked done with the version that shipped them.
* **Fixed a statement that contradicted the code** (`docs/PORTABILITY.md` E2): scheduled uploads are **registered by default** (`autoRegister` defaults to true) and `--uninstall-schedule` removes them symmetrically; the old text claimed the opposite.
* **One positioning line everywhere** (`package.json` / `ghost.json` / `docs/ROADMAP.md` / all three READMEs): "a neutral guardrail that keeps AI coding agents traceable and revertible; constraints live in code, not in prompts".
* **Performance numbers are now reproducible**: new `npm run bench:tokens` (spawns the real MCP server; `--json` for CI) produces every "context savings" figure above. The old "500 lines → 97.1%" does not reproduce (about −79% at 500 lines) and was corrected.
* **New `docs/CLAIMS_EVIDENCE.md`**: every hard claim on the homepage points to a code location or a runnable command.


### v3.9.2 Changelog

* **Guardrail precision, structure metrics and self-approval blocking**
  * **Hollow redirection stripping & auditor read-only enforcement (`src/judge/gate-eval.js`)**: strips targetless redirections such as `2>/dev/null`, `2>&1`, `2>nul` so read-only diagnostics pass; blocks every write when `claimed_role === 'auditor'`.
  * **Structure metrics & tiered review (`src/judge/structure.js` / `src/handlers/audit.js`)**: measures added cyclomatic complexity and duplicate lines with zero new dependencies; single-file changes get the `spec` axis only, cross-module or sensitive changes get both axes.
  * **Anti-theater physical evidence and self-approval blocking (`src/handlers/audit.js` / `src/handlers/gate.js`)**: `sensitive` tier requires `coverage_disposition`; `PASS` requires physical test evidence, and `executor` self-approval is blocked outright.
  * **Evidence-strength labelling in QA sheets (`ui/narrator.js`)**: labels each axis as `[real command run]`, `[AST structure guard]`, `[static check]` or `[logical inference]`.
* **Cross-platform release chain and one-command setup**
  * `.gitattributes` locks LF; the real tarball asserts the entry file's first line has no `\r`.
  * New `init --target claude-code` and `init --target kimi` write absolute node paths with timestamped backups and are strictly idempotent.
  * Telemetry scheduling auto-registers on all three OSes, with a symmetric `--uninstall-schedule`.
  * The three-OS CI matrix (`test` / `identity` / `bridge` / `package`) is fully green.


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
* **Existing card handled silently in the background**: when `flow_trigger_check` meets the trigger threshold but the session already has a task card and therefore opens no new card, it returns `resume_required`. The plugin keeps the background status check and passes the user message through unchanged — no resume hint is appended to the visible text. It does not clear cards, overwrite the existing card, or re-run verification automatically.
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


---

## Third-party sources

The third-party columns above come entirely from the public docs below (checked 2026-12-12). We did **not** install or run either tool:

- **HookGuard** — GitHub: https://github.com/hediem/HookGuard ; npm: `hookguard-cli` 0.4.3 (MIT, https://www.npmjs.com/package/hookguard-cli)
- **tollbar** — GitHub: https://github.com/ernestojost/tollbar ; npm: `@ernestojost/tollbar` 0.3.25 (MIT, https://www.npmjs.com/package/@ernestojost/tollbar)
- **Native hooks** — Claude Code hooks docs: https://docs.claude.com/en/docs/claude-code/hooks ; for other hosts, use their own hooks documentation

How this was checked: reading the repository READMEs, official docs and npm metadata only. A ❌ means **their public docs do not state that capability**, not that it is certainly absent; vendors change fast, so defer to their official docs.
