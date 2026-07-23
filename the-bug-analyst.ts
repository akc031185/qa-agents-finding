/**
 * The Bug Analyst  —  Agent 02
 * Rolls every bug under a feature into a computed status report — fix rate, time-to-fix, hotspots, per-assignee load — with zero manual tallying.
 *
 * Walks a feature (or an explicit story list) down to its child Bug work
 * items, enriches each with a computed days-to-fix, aggregates the whole set
 * in memory, and emits a shareable report set: JSON, Markdown, a multi-sheet
 * Excel workbook, and optionally Word. Replaces the
 * afternoon-in-spreadsheets with a single deterministic pass.
 *
 * Category : Finding & reporting problems (Section 01)
 * Source   : bug-intelligence-agent.ts
 * Catalog  : https://akc031185.github.io/qa-agents/agents/the-bug-analyst.html
 *
 * This file is the annotated source walkthrough for this agent — the real
 * implementation, genericized (no client names, no secrets). Each section
 * below is one step of how the agent works, with the actual code behind it.
 */

// ──────────────────────────────────────────────────────────────────────────
// Step 1
// Given a feature or story list, walks each story's hierarchy and collects
// its child Bug work items.
// fn: gatherBugs()
//
// The hierarchy walk that feeds everything downstream. For each storyId it
// fetches the work item with its relations (a normal fetch omits them),
// captions it (falling back to Story #<id> when the title is blank), then
// pulls only the outbound Hierarchy-Forward links via extractRelationIds —
// that direction means *children*, so a bug's own parent link is never
// mistaken for a child. Empty child sets continue early to skip a pointless
// batch call, and getWorkItemsBatch requests a fixed field projection (not
// the whole work item) in one round-trip per story, keeping ADO calls down.
// The child.fields?.['System.WorkItemType'] === 'Bug' guard drops sibling
// Tasks/Test-Cases so only Bugs are enriched.
// ──────────────────────────────────────────────────────────────────────────

private async gatherBugs(parentIds: number[]) {
  const allBugs: EnrichedBug[] = [];
  const storyTitles = new Map<number, string>();

  for (const storyId of parentIds) {
    // Fetch WITH relations — a plain getWorkItem omits the link graph we need
    const wi = await this.client.getWorkItemWithRelations(storyId);
    // Blank titles happen on partially-created items; keep a usable caption
    const storyTitle = wi.fields?.['System.Title'] || `Story #${storyId}`;
    storyTitles.set(storyId, storyTitle);

    // Hierarchy-Forward = OUTBOUND links = children (Reverse would be the parent)
    const childIds = this.client.extractRelationIds(wi.relations || [], 'System.LinkTypes.Hierarchy-Forward');
    if (childIds.length === 0) continue; // no children — skip the batch round-trip

    // One batched call per story, projecting ONLY the fields the report reads
    const children = await this.client.getWorkItemsBatch(childIds, [
      'System.Id', 'System.Title', 'System.WorkItemType', 'System.State',
      'Microsoft.VSTS.Common.Severity', 'Microsoft.VSTS.Common.Priority',
      'System.AssignedTo', 'System.CreatedDate', 'Microsoft.VSTS.Common.ResolvedDate',
    ]);

    for (const child of children) {
      // Children include Tasks/Test-Cases too — keep only Bugs
      if (child.fields?.['System.WorkItemType'] === 'Bug') {
        allBugs.push(this.enrichBug(child, storyId, storyTitle));
      }
    }
  }
  return { bugs: allBugs, storyTitles };
}

// ──────────────────────────────────────────────────────────────────────────
// Step 2
// Normalizes each raw work item into a typed EnrichedBug with a computed
// days-to-fix.
// fn: enrichBug()
//
// The normalization boundary — every downstream aggregate reads EnrichedBug,
// never raw ADO JSON. daysToFix is derived only when both resolvedDate and
// createdDate are present; the ms delta is converted to days
// (1000*60*60*24), Math.round(x*10)/10 snaps it to 0.1-day resolution, and
// Math.max(0, …) clamps negatives — a real defense, since ADO's ResolvedDate
// can predate CreatedDate after a bug is edited or re-imported, which would
// otherwise poison the mean. Unresolved bugs deliberately keep daysToFix =
// null (not 0) so the aggregator can exclude them rather than average in a
// fake zero. The raw.id ?? f['System.Id'] ?? 0 chain and every || '' / ||
// 'Unspecified' fallback guarantee a fully-populated typed record even when
// ADO omits a field, and extractDisplayName collapses the AssignedTo
// identity object down to a plain name string.
// ──────────────────────────────────────────────────────────────────────────

private enrichBug(raw: any, parentStoryId: number, parentStoryTitle: string): EnrichedBug {
  const f = raw.fields || {};
  const createdDate = f['System.CreatedDate'] || '';
  const resolvedDate = f['Microsoft.VSTS.Common.ResolvedDate'] || null; // null while still open

  let daysToFix: number | null = null; // stays null for unresolved bugs — NOT 0
  if (resolvedDate && createdDate) {   // need both endpoints to compute a span
    const diff = new Date(resolvedDate).getTime() - new Date(createdDate).getTime();
    // ms -> days, rounded to 0.1; clamp >= 0 because ADO dates can go backwards after edits
    daysToFix = Math.max(0, Math.round(diff / (1000 * 60 * 60 * 24) * 10) / 10);
  }

  return {
    id: raw.id ?? f['System.Id'] ?? 0, // id lives at top level OR in fields depending on the API
    title: f['System.Title'] || '',
    state: f['System.State'] || 'Unknown',
    severity: f['Microsoft.VSTS.Common.Severity'] || 'Unspecified',
    assignedTo: this.client.extractDisplayName(f['System.AssignedTo']), // identity object -> plain name
    createdDate, resolvedDate, daysToFix,
    parentStoryId, parentStoryTitle,
    // ... plus description, repro steps and tags
  } as EnrichedBug;
}

// ──────────────────────────────────────────────────────────────────────────
// Step 3
// Single-pass aggregation: totals by severity/state, fix rate, mean
// days-to-fix, per-assignee workload.
// fn: buildReport()
//
// The single-pass aggregator — one for loop over bugs buckets everyone into
// assigneeMap, with bug.assignedTo || 'Unassigned' so null-assignee bugs
// still count somewhere instead of vanishing. Note that FIXED_STATES
// (Resolved/Closed) and OPEN_STATES (New/Active) are not exhaustive — a bug
// in a custom state like Removed increments neither counter, which is why
// open + fixed can be less than total and the numbers stay honest rather
// than force-fitting every state. fixRate divides fixedBugs by the full
// bugs.length (with a > 0 guard against divide-by-zero on an empty feature),
// while avgDaysToFix first filters to daysToFix !== null so unresolved bugs
// never drag the mean toward zero — an all-open feature yields null, not 0,
// again snapped to 0.1-day precision. Every metric comes from this one
// in-memory sweep — no second ADO query.
// ──────────────────────────────────────────────────────────────────────────

private buildReport(bugs: EnrichedBug[], storyTitles: Map<number, string>, input: BugIntelInput) {
  const FIXED_STATES = ['Resolved', 'Closed'];
  const OPEN_STATES = ['New', 'Active']; // note: not exhaustive — custom states count as neither
  const assigneeMap = new Map<string, { total: number; open: number; fixed: number }>();

  for (const bug of bugs) {
    const aName = bug.assignedTo || 'Unassigned'; // keep null-assignee bugs in the tally
    if (!assigneeMap.has(aName)) assigneeMap.set(aName, { total: 0, open: 0, fixed: 0 });
    const a = assigneeMap.get(aName)!;
    a.total++;
    if (FIXED_STATES.includes(bug.state)) a.fixed++;
    if (OPEN_STATES.includes(bug.state)) a.open++;
  }

  const fixedBugs = bugs.filter(b => FIXED_STATES.includes(b.state)).length;
  const fixRate = bugs.length > 0 ? fixedBugs / bugs.length : 0; // guard empty feature

  // Only resolved bugs have a daysToFix — exclude nulls so open bugs don't skew the mean to 0
  const daysArr = bugs.filter(b => b.daysToFix !== null).map(b => b.daysToFix!);
  const avgDaysToFix = daysArr.length > 0
    ? Math.round((daysArr.reduce((a, b) => a + b, 0) / daysArr.length) * 10) / 10 // 0.1-day precision
    : null; // no resolved bugs yet -> null, not 0

  // ... plus counts by severity, priority, and per-story breakdowns
}

// ──────────────────────────────────────────────────────────────────────────
// Step 4
// Emits threshold-triggered insight strings — hotspot story, sub-50% fix
// rate, an assignee with ≥ 3 open bugs.
// fn: generateInsights()
//
// Deterministic, threshold-fired commentary — no LLM, so the same stats
// always produce the same lines. It relies on perStory already being sorted
// descending by bug count, so perStory[0] is by definition the hotspot; the
// hotspot.bugCount > 0 guard suppresses the line on a clean feature. The
// fix-rate warning is gated on < 0.5 and totalBugs >= 3 together — the
// minimum-sample guard stops a single unfixed bug (a 0% rate over one item)
// from reading as a systemic problem. For load, perAssignee.find(a =>
// a.openBugs > 0) takes the first entry with open work (the list is
// pre-sorted, so that's the most-loaded person), and the >= 3 cutoff means
// only a genuine pile-up surfaces. Each line is pushed conditionally, so
// insights can legitimately come back empty — silence means nothing crossed
// a threshold.
// ──────────────────────────────────────────────────────────────────────────

private generateInsights(summary, perStory, perAssignee): string[] {
  const insights: string[] = [];

  // Hotspot story — perStory is pre-sorted desc by bug count, so [0] is the worst offender
  const hotspot = perStory[0];
  if (hotspot && hotspot.bugCount > 0) { // suppress on a clean feature
    insights.push(
      `Story #${hotspot.storyId} (${hotspot.storyTitle}) is a hotspot with ${hotspot.bugCount} bugs (${hotspot.openCount} still open)`,
    );
  }

  // Fix rate commentary — require >=3 bugs so a lone unfixed bug (0%) isn't flagged as systemic
  const pct = Math.round(summary.fixRate * 100);
  if (summary.fixRate < 0.5 && summary.totalBugs >= 3) {
    insights.push(`Bug resolution is behind — only ${pct}% resolved. Consider allocating more dev time`);
  }

  // Assignee with the most open bugs — first with open work = most-loaded (list is pre-sorted)
  const topAssignee = perAssignee.find(a => a.openBugs > 0);
  if (topAssignee && topAssignee.openBugs >= 3) { // only a real pile-up trips the warning
    insights.push(`${topAssignee.name} has ${topAssignee.openBugs} open bugs — check if support is needed`);
  }

  return insights; // may be empty — nothing crossed a threshold
}

// ──────────────────────────────────────────────────────────────────────────
// Step 5
// Derives actionable recommendations from the same stats — prioritize
// Critical/High, triage backlog, flag untested stories.
// fn: generateRecommendations()
//
// The action-oriented sibling of generateInsights — same deterministic
// threshold style, but each line is a *thing to do*. critHigh sums the 1 -
// Critical and 2 - High buckets off bySeverity with || 0 fallbacks so a
// missing severity key reads as zero instead of NaN, and any non-zero total
// recommends prioritizing before sprint end. The zero-bug filter inverts the
// usual hotspot logic — a story with bugCount === 0 is treated as
// suspicious, likely *untested* rather than genuinely clean, so it nudges
// you to confirm test execution actually started; the offending IDs are
// joined into one readable line. Finally openBugs >= 5 recommends a formal
// triage session — a higher bar than the per-assignee >= 3 insight because
// this is about the whole feature's backlog. Like insights, recs can return
// empty when nothing qualifies.
// ──────────────────────────────────────────────────────────────────────────

private generateRecommendations(summary, perStory): string[] {
  const recs: string[] = [];

  // || 0 so a missing severity bucket reads as 0, not NaN, in the sum
  const critHigh = (summary.bySeverity['1 - Critical'] || 0) + (summary.bySeverity['2 - High'] || 0);
  if (critHigh > 0) {
    recs.push(`Prioritize fixing ${critHigh} Critical/High severity bugs before sprint end`);
  }

  // Zero bugs is treated as SUSPICIOUS (untested), not clean — the inverse of a hotspot
  const zeroBugStories = perStory.filter(s => s.bugCount === 0);
  if (zeroBugStories.length > 0) {
    const ids = zeroBugStories.map(s => `#${s.storyId}`).join(', ');
    recs.push(`Stories ${ids} have no bugs — verify test execution has started`);
  }

  // Feature-wide backlog threshold — higher than the per-assignee >=3 cutoff
  if (summary.openBugs >= 5) {
    recs.push(`Schedule a bug triage session to review ${summary.openBugs} open bugs`);
  }

  return recs; // empty when nothing qualifies
}

// ──────────────────────────────────────────────────────────────────────────
// Step 6
// Serializes the report to a multi-sheet Excel workbook (plus
// JSON/Markdown/Word alongside).
// fn: generateExcel()
//
// The serialization step — xlsx is required lazily inside the function, not
// imported at module top, so a --dry-run that never writes files pays
// nothing for the dependency. It builds the workbook as an array-of-arrays
// (aoa_to_sheet): each inner array is one row, an empty [] renders a blank
// spacer row, and the ['Metric','Value'] row acts as a header. Two
// presentation choices matter — s.fixRate (a 0–1 float) is multiplied by 100
// and suffixed % for a human-readable cell, and s.avgDaysToFix ?? 'N/A' uses
// ?? (not ||) so a legitimate zero average survives while only
// null/undefined become 'N/A'. Each sheet is appended by name via
// book_append_sheet, and writeFile flushes the whole .xlsx to outputPath in
// one call.
// ──────────────────────────────────────────────────────────────────────────

private generateExcel(report: BugIntelReport, outputPath: string): void {
  const XLSX = require('xlsx'); // lazy require — dry-run never loads the writer
  const wb = XLSX.utils.book_new();
  const s = report.summary;

  // Array-of-arrays: each row is an array; [] is a blank spacer row
  const summaryRows: any[][] = [
    ['Bug Intelligence Summary'],
    [],
    ['Metric', 'Value'],
    ['Total Bugs', s.totalBugs],
    ['Open Bugs', s.openBugs],
    ['Fixed Bugs', s.fixedBugs],
    ['Fix Rate', `${Math.round(s.fixRate * 100)}%`], // 0..1 float -> "81%"
    ['Avg Days to Fix', s.avgDaysToFix ?? 'N/A'],    // ?? keeps a real 0; only null/undefined -> N/A
  ];
  const summaryWs = XLSX.utils.aoa_to_sheet(summaryRows);
  XLSX.utils.book_append_sheet(wb, summaryWs, 'Summary'); // sheet tab name

  // ... plus 'All Bugs', 'Per-Story', and 'Severity x State Pivot' sheets

  XLSX.writeFile(wb, outputPath); // flush the whole workbook to disk in one call
}
