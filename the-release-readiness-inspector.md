# The Release-Readiness Inspector

**Agent 03 · Finding & reporting problems**

> Replays every fixed bug's repro in a headless-capable Playwright browser, P1-first, and returns a pass-rate go/no-go verdict.

Pulls the Closed/Resolved bugs under the features being released, runs a deterministic testability analysis to decide which can be automated, then drives a real Chromium session through each repro against your environment. Returns a release-readiness report — overall pass rate and a separate P1 pass rate — plus a screenshot per bug, most-critical first.

## The chore it removes

Every release, a tester is supposed to re-open each fixed bug, read the repro, and manually click through to confirm it holds and nothing adjacent regressed. Across dozens of bugs under time pressure it gets rushed, and the urgent ones don't reliably get checked first.

## What you get instead

An automated re-check in a real browser, priority-ordered (P1 before P2/P3/P4), with a PASS/FAIL and screenshot per bug — plus an explicit SKIP list of what a browser genuinely cannot verify and why.

## Why it matters

A fix that quietly regressed erodes trust fast. This catches those regressions pre-ship, and the P1 pass rate is a hard go/no-go number a pipeline can gate on.

## How it works

1. **`fetchBugsByFeatures()`** — Collects Closed/Resolved bugs under the release features and sorts them P1-first.
   The two-level walk that assembles the re-check queue: features → their story IDs, then each story → its child work items. Because two release features can legitimately share a story, Array.from(new Set(storyIds)) dedups before the child walk — otherwise a shared story's bugs would be tested (and counted) twice, distorting the pass rate. The inner guard keeps only items that are WorkItemType === 'Bug' and in Closed/Resolved — the point is to re-verify *fixed* bugs, so still-open ones are irrelevant. The final sort is what makes the gate meaningful under a --limit: a.priority - b.priority orders ascending (P1 = 1 first), and .localeCompare on severity only breaks ties within the same priority — so when only N bugs can run, the most critical ones are guaranteed to be the ones that do.

2. **`analyzeTestability()`** — Per bug, a deterministic testability gate decides automatable vs skip — and records the skip reason.
   The honesty gate — it decides what a browser *can* truthfully verify, and everything it rejects gets a concrete reason rather than a silent pass. All four text sources are concatenated into one combined haystack so a disqualifying keyword is caught wherever it appears (title, repro, description, or tags). The three exits are ordered by cost: findSkipReason first rules out genuinely browser-impossible checks (microphone, visual-design judgment); then the >= 20 content gate rejects repro text too thin to build reliable steps from — an || so either repro or description clearing the bar is enough; only then does detectMode attempt to map the bug to a known flow, skipping if it can't. Critically, a SKIP is not a FAIL — it returns automatable: false with actions: [], which keeps it out of the pass-rate denominator downstream. It's pure keyword matching, so no bug text ever leaves the machine.

3. **`buildActions()`** — Compiles the detected mode into a typed ActionStep[] — navigate, newChat, sendMessage, uploadFile, assertions.
   The compiler from an abstract mode to a concrete, replayable ActionStep[]. Every plan is bookended the same way — it always front-loads navigate + newChat so each bug starts from a known clean state (a stale session is a classic source of false failures), and always ends with a screenshot so there's visual evidence whether the run passes or throws. Inside a mode, sub-cases are chosen by keyword: lower.includes('quiz') appends the canonical send → wait → assert triple, where assertResponseLength with minLength: 50 is the actual verification — it treats an empty or near-empty reply as a failure, catching a silently-broken feature that would otherwise look fine. The steps are plain data objects (type + optional payload + description), not calls — nothing touches the browser here; executeAction interprets them later.

4. **`executeAction()`** — Dispatches each ActionStep to a real Playwright command against the target environment.
   The interpreter that turns each data-only ActionStep into real Playwright calls. sendMessage resolves the input with .first() (defends against a selector that matches more than one node) and waitFor({ state: 'visible', timeout: 10000 }) before typing — so a slow-rendering input surfaces as a clean 10s timeout, not a confusing fill-on-detached error. waitForResponse is the interesting one: rather than a fixed sleep, it polls the thinkingText indicator against a 90s deadline, and the moment thinking is false it waits one more 1500ms settle beat and breaks — adapting to however long the app actually takes. The .catch(() => false) on isVisible() is deliberate: if the indicator element has already been removed from the DOM the check throws, and swallowing that to false correctly reads as 'not thinking / done' instead of crashing the whole bug run.

5. **`executeBugTest()`** — Runs a bug's full action sequence in a reset page and records PASS/FAIL with a screenshot and duration.
   The per-bug harness, and the whole thing is try/catch-shaped because any thrown action means the fix didn't hold — a failed assertResponseLength, a waitFor timeout, a missing element all funnel to the same FAIL. It calls resetPageState(appUrl) first so each bug is isolated from the last one's residue, then awaits the actions in order (sequential, not parallel — order is the test). Reaching the end without throwing is the only PASS path. Two robustness details in the catch: takeScreenshot(...).catch(() => undefined) so that if even the failure screenshot fails, the result still returns rather than throwing out of the handler; and (err.message || String(err)).slice(0, 250) normalizes non-Error throws and caps the message at 250 chars to keep the report readable. durationMs is computed off the same start on both branches, so timing is recorded even for failures.

6. **`buildReport()`** — Rolls the per-bug results into a ReleaseReport — overall pass rate plus an isolated P1 pass rate.
   The verdict math, and its one crucial decision is what goes in the denominator. tested filters out SKIP before the rate is computed, so passRate = passed / tested.length measures only bugs the browser could actually verify — a mic-only bug that was honestly skipped can't inflate *or* deflate the number. The tested.length > 0 guard returns 0 on an all-skipped run instead of dividing by zero. The P1 rate is computed the same way but over the priority === 1 && status !== 'SKIP' subset, kept separate because it's the hard gate a pipeline blocks on — you can ship with a stray P3 failure, but a failed P1 should stop the release regardless of how healthy the overall rate looks. Note passed + failed need not equal tested.length if any other non-skip status exists, so each count is derived independently rather than inferred.

## Worked example

**P1 upload fix re-verified**

_Input_

```
Closed bug Document upload silently fails on the teaching screen, priority 1.
```

_Output_

```
Playwright navigates, asserts the Upload button visible, uploadFiles a sample, waits for acknowledgement, records PASS with a screenshot and duration. P1, so it runs first.
```

## Run it & wire it in

**Runnable:** no — needs the system it targets (reference implementation)

**Prerequisites**

- Node ≥ 18 and a terminal (macOS/Linux shell or Windows PowerShell).
- An Azure DevOps org/project and a PAT with work-item read scope.
- A reachable running instance of the app under test (a dev/QA URL) and a way past its sign-in (SSO creds, or manual login on first run).
- Playwright's Chromium binary installed — a real browser is driven per check, so this is mandatory.
- No LLM key — testability decisions are deterministic keyword rules, kept fully local (no bug text leaves the machine).

**Steps**

1. **Install Node.js — the runtime.** — `# macOS (with Homebrew):
brew install node

# or download the LTS installer from nodejs.org, then check it worked:
node -v   # should print v18 or higher`
   The agent is TypeScript on Node. One-time per machine.
2. **Install dependencies and the Chromium binary.** — `cd path/to/the-agents
npm install
npx playwright install chromium`
   npm install pulls the ADO client and report writers; playwright install fetches the actual browser binary the agent drives. Skip it and the run fails immediately.
3. **Export the ADO target and (optionally) sign-in (environment variables).** — `export ADO_ORGANIZATION=my-org
export ADO_PROJECT="My Project"
export ADO_PAT=your-access-token
export APP_SSO_PASSWORD=your-password   # optional — omit to log in by hand on first run`
   Read at startup to resolve the board and, if the app's SSO page appears, get past it headlessly without a human at the keyboard.
4. **Dry-run the testability analysis — no browser yet.** — `npm run bug:release:dry -- --feature-ids "4001,4002"`
   --dry-run fetches the closed bugs and runs testability analysis only — reports the automatable-vs-skip split before spending time driving Chromium.
5. **Run the real re-check against your environment.** — `npm run bug:release -- \
  --feature-ids "4001,4002" \
  --app-url https://qa.my-app.example.com \
  --limit 20

# or headless + a Word report in one go:
npm run bug:release:headless -- --app-url https://qa.my-app.example.com --word`
   The actual re-check: drives Chromium, signs in, replays each bug's action sequence P1-first, capped at --limit.
6. **Open the release-readiness report.** — `open ./outputs/reports/bug-release/BugRelease_<timestamp>.md
open ./outputs/reports/bug-release/screenshots/`
   The .md surfaces the overall and P1 pass rates; the screenshots folder holds one image per bug to eyeball anything FAIL or SKIP.

**Inputs**

- **--feature-ids <ids>** — Comma-separated feature IDs to pull Closed/Resolved bugs from.
- **--query-url <url>** — A saved tracker query URL to source bugs from instead of walking features.
- **--app-url <url>** — Target environment to drive directly (overrides --env).
- **--env <dev|qa>** — Named environment to target, if --app-url isn't given.
- **--headless** — Run Chromium with no visible window (for CI).
- **--dry-run** — Testability analysis only — skip driving the browser.
- **--limit <n>** — Cap on automatable bugs actually run, P1 first (default 20).
- **--word** — Also serialize a .docx report.
- **environment variables** — Org/project target, the PAT, and (optionally) an SSO password.

**Outputs**

- **BugRelease_<timestamp>.json** — Full structured report — PASS/FAIL/SKIP per bug, overall pass rate, P1 pass rate.
- **BugRelease_<timestamp>.md** — The same report rendered for a go/no-go read.
- **BugRelease_<timestamp>.docx** — Shareable Word version, only with --word.
- **screenshots/** — One final-state screenshot per checked bug, PASS or FAIL.

**Wire it in**

Wire it as a release gate in CI — headless, against QA, after deploy and before promote-to-prod. Fail the pipeline when the pass rate (or specifically the P1 pass rate) drops below threshold, and archive the screenshots folder as release evidence.

---

Source: [`the-release-readiness-inspector.ts`](the-release-readiness-inspector.ts) · Live page: [the-release-readiness-inspector.html](https://akc031185.github.io/qa-agents/agents/the-release-readiness-inspector.html) · Part of the [QA Agent Toolkit](https://github.com/akc031185/qa-agents).
