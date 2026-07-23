# The Bug Analyst

**Agent 02 · Finding & reporting problems**

> Rolls every bug under a feature into a computed status report — fix rate, time-to-fix, hotspots, per-assignee load — with zero manual tallying.

Walks a feature (or an explicit story list) down to its child Bug work items, enriches each with a computed days-to-fix, aggregates the whole set in memory, and emits a shareable report set: JSON, Markdown, a multi-sheet Excel workbook, and optionally Word. Replaces the afternoon-in-spreadsheets with a single deterministic pass.

## The chore it removes

Briefing a lead means opening the tracker and hand-tallying: open vs fixed, severity mix, which area has the most, who's carrying the load, mean time-to-fix — then pasting it into a doc. Hours of work, stale the next day, and arithmetic errors creep in by hand.

## What you get instead

An instant, reproducible report — totals by severity/state, fix rate, average days-to-fix, the hotspot story, per-assignee workload, plus generated insights and recommendations — as Markdown, Excel, JSON, and optionally Word. Every number is computed from live tracker data, so it's right every run.

## Why it matters

Go/no-go calls ride on these numbers. Getting them fast and correct is the difference between a confident ship and a nasty surprise — and computed beats hand-tallied every time.

## How it works

1. **`gatherBugs()`** — Given a feature or story list, walks each story's hierarchy and collects its child Bug work items.
   The hierarchy walk that feeds everything downstream. For each storyId it fetches the work item with its relations (a normal fetch omits them), captions it (falling back to Story #<id> when the title is blank), then pulls only the outbound Hierarchy-Forward links via extractRelationIds — that direction means *children*, so a bug's own parent link is never mistaken for a child. Empty child sets continue early to skip a pointless batch call, and getWorkItemsBatch requests a fixed field projection (not the whole work item) in one round-trip per story, keeping ADO calls down. The child.fields?.['System.WorkItemType'] === 'Bug' guard drops sibling Tasks/Test-Cases so only Bugs are enriched.

2. **`enrichBug()`** — Normalizes each raw work item into a typed EnrichedBug with a computed days-to-fix.
   The normalization boundary — every downstream aggregate reads EnrichedBug, never raw ADO JSON. daysToFix is derived only when both resolvedDate and createdDate are present; the ms delta is converted to days (1000*60*60*24), Math.round(x*10)/10 snaps it to 0.1-day resolution, and Math.max(0, …) clamps negatives — a real defense, since ADO's ResolvedDate can predate CreatedDate after a bug is edited or re-imported, which would otherwise poison the mean. Unresolved bugs deliberately keep daysToFix = null (not 0) so the aggregator can exclude them rather than average in a fake zero. The raw.id ?? f['System.Id'] ?? 0 chain and every || '' / || 'Unspecified' fallback guarantee a fully-populated typed record even when ADO omits a field, and extractDisplayName collapses the AssignedTo identity object down to a plain name string.

3. **`buildReport()`** — Single-pass aggregation: totals by severity/state, fix rate, mean days-to-fix, per-assignee workload.
   The single-pass aggregator — one for loop over bugs buckets everyone into assigneeMap, with bug.assignedTo || 'Unassigned' so null-assignee bugs still count somewhere instead of vanishing. Note that FIXED_STATES (Resolved/Closed) and OPEN_STATES (New/Active) are not exhaustive — a bug in a custom state like Removed increments neither counter, which is why open + fixed can be less than total and the numbers stay honest rather than force-fitting every state. fixRate divides fixedBugs by the full bugs.length (with a > 0 guard against divide-by-zero on an empty feature), while avgDaysToFix first filters to daysToFix !== null so unresolved bugs never drag the mean toward zero — an all-open feature yields null, not 0, again snapped to 0.1-day precision. Every metric comes from this one in-memory sweep — no second ADO query.

4. **`generateInsights()`** — Emits threshold-triggered insight strings — hotspot story, sub-50% fix rate, an assignee with ≥ 3 open bugs.
   Deterministic, threshold-fired commentary — no LLM, so the same stats always produce the same lines. It relies on perStory already being sorted descending by bug count, so perStory[0] is by definition the hotspot; the hotspot.bugCount > 0 guard suppresses the line on a clean feature. The fix-rate warning is gated on < 0.5 and totalBugs >= 3 together — the minimum-sample guard stops a single unfixed bug (a 0% rate over one item) from reading as a systemic problem. For load, perAssignee.find(a => a.openBugs > 0) takes the first entry with open work (the list is pre-sorted, so that's the most-loaded person), and the >= 3 cutoff means only a genuine pile-up surfaces. Each line is pushed conditionally, so insights can legitimately come back empty — silence means nothing crossed a threshold.

5. **`generateRecommendations()`** — Derives actionable recommendations from the same stats — prioritize Critical/High, triage backlog, flag untested stories.
   The action-oriented sibling of generateInsights — same deterministic threshold style, but each line is a *thing to do*. critHigh sums the 1 - Critical and 2 - High buckets off bySeverity with || 0 fallbacks so a missing severity key reads as zero instead of NaN, and any non-zero total recommends prioritizing before sprint end. The zero-bug filter inverts the usual hotspot logic — a story with bugCount === 0 is treated as suspicious, likely *untested* rather than genuinely clean, so it nudges you to confirm test execution actually started; the offending IDs are joined into one readable line. Finally openBugs >= 5 recommends a formal triage session — a higher bar than the per-assignee >= 3 insight because this is about the whole feature's backlog. Like insights, recs can return empty when nothing qualifies.

6. **`generateExcel()`** — Serializes the report to a multi-sheet Excel workbook (plus JSON/Markdown/Word alongside).
   The serialization step — xlsx is required lazily inside the function, not imported at module top, so a --dry-run that never writes files pays nothing for the dependency. It builds the workbook as an array-of-arrays (aoa_to_sheet): each inner array is one row, an empty [] renders a blank spacer row, and the ['Metric','Value'] row acts as a header. Two presentation choices matter — s.fixRate (a 0–1 float) is multiplied by 100 and suffixed % for a human-readable cell, and s.avgDaysToFix ?? 'N/A' uses ?? (not ||) so a legitimate zero average survives while only null/undefined become 'N/A'. Each sheet is appended by name via book_append_sheet, and writeFile flushes the whole .xlsx to outputPath in one call.

## Worked example

**Weekly readiness roll-up on a feature**

_Input_

```
--feature-id covering eight stories, --word.
```

_Output_

```
Report: 47 bugs, 38 fixed / 9 open, 81% fix rate, avg 3.2 days-to-fix; hotspot insight on the one story with 12 bugs; recommendation to schedule regression on the fixed set. Emitted as Markdown, Excel, JSON, Word.
```

## Run it & wire it in

**Runnable:** no — needs the system it targets (reference implementation)

**Prerequisites**

- Node ≥ 18 and a terminal (macOS/Linux shell or Windows PowerShell).
- An Azure DevOps org/project and a PAT with work-item read scope.
- A feature ID (top-down discovery) or a list of story IDs to roll up from.
- No LLM key — metrics, insights, and recommendations are all rule-computed, not model-generated.

**Steps**

1. **Install Node.js — the runtime.** — `# macOS (with Homebrew):
brew install node

# or download the LTS installer from nodejs.org, then check it worked:
node -v   # should print v18 or higher`
   The agent is TypeScript on Node. One-time per machine.
2. **Clone and install dependencies.** — `cd path/to/the-agents
npm install`
   npm install pulls the ADO client and the xlsx/report writers into node_modules.
3. **Export the ADO target (environment variables).** — `export ADO_ORGANIZATION=my-org
export ADO_PROJECT="My Project"
export ADO_PAT=your-access-token`
   Read at startup to resolve the org/project and authenticate the read queries.
4. **Dry-run to tally bug counts on-screen.** — `npm run bug:intel -- --feature-id 4001 --dry-run
# or a targeted list of stories:
npm run bug:intel -- --parent-ids "4010,4013,4060" --dry-run`
   --dry-run walks the hierarchy and aggregates on-screen without writing files — a fast check before the full serialization.
5. **Generate the full report set.** — `npm run bug:intel -- --feature-id 4001
# add a Word document too:
npm run bug:intel:word -- --feature-id 4001`
   Drops --dry-run and serializes the report files to disk.
6. **Open the report.** — `open ./outputs/reports/bug-intel/BugIntel_<timestamp>.md`
   The .md is the at-a-glance summary; the .xlsx holds the sortable bug list and severity-by-state pivot for a deeper cut.

**Inputs**

- **--feature-id <id>** — Feature ID — auto-discovers child stories and their bugs, top-down.
- **--parent-ids <ids>** — Comma-separated story IDs to target instead of (or alongside) a feature.
- **--feature-name <name>** — Optional report-header label, if you don't want it auto-fetched.
- **--word** — Also serialize a .docx version.
- **--dry-run** — On-screen tally only — no files written.
- **environment variables** — Org/project target and the PAT.

**Outputs**

- **BugIntel_<timestamp>.json** — Full structured report — totals, fix rate, per-story and per-assignee breakdowns, insights, recommendations.
- **BugIntel_<timestamp>.md** — The same report rendered for at-a-glance reading.
- **BugIntel_<timestamp>.xlsx** — Multi-sheet workbook: Summary, All Bugs, Per-Story, severity-by-state pivot.
- **BugIntel_<timestamp>.docx** — Shareable Word version, only with --word.

**Wire it in**

Point it at a fixed --feature-id in a nightly/weekly CI or cron job; pipe the .xlsx/.json into a dashboard, or drop the .md straight into a status channel — it's authored to be posted as-is.

---

Source: [`the-bug-analyst.ts`](the-bug-analyst.ts) · Live page: [the-bug-analyst.html](https://akc031185.github.io/qa-agents/agents/the-bug-analyst.html) · Part of the [QA Agent Toolkit](https://github.com/akc031185/qa-agents).
