/**
 * The Bug Filer  —  Agent 01
 * Files a typed, deduplicated ADO Bug work item per test failure — title, repro steps, severity, screenshot, parent link — in one pass.
 *
 * Consumes a TestFailure[] from your runner and files each failure as a
 * fully-populated Azure DevOps Bug via the REST API. Every field is set —
 * title, description table, Microsoft.VSTS.TCM.ReproSteps, severity,
 * priority, tags — the screenshot is attached, and the bug is linked under
 * its parent user story. Idempotent: it searches for an existing open bug
 * before creating.
 *
 * Category : Finding & reporting problems (Section 01)
 * Source   : ado-bug-agent.ts
 * Catalog  : https://akc031185.github.io/qa-agents/agents/the-bug-filer.html
 *
 * This file is the annotated source walkthrough for this agent — the real
 * implementation, genericized (no client names, no secrets). Each section
 * below is one step of how the agent works, with the actual code behind it.
 */

// ──────────────────────────────────────────────────────────────────────────
// Step 1
// Iterates the TestFailure[] and, per failure, branches to create, update,
// or skip — then returns a tallied AgentResponse.
// fn: createBugsFromFailures()
//
// The orchestrator. Failures are processed sequentially, not in parallel, so
// the dedup gate stays consistent — two failures of the same test in one
// batch can't race and both file a bug. For each, findExistingBug runs
// first; a match routes to updateBug (append a recurrence note) or a plain
// skip based on updateExisting, and the continue guarantees it never also
// creates. Only a genuine miss reaches createBug. dryRun is the safety
// valve: the full decide path runs, the write doesn't — so CI can preview
// the exact create/update/skip breakdown before anything touches the board.
// ──────────────────────────────────────────────────────────────────────────

async createBugsFromFailures(
  failures: TestFailure[],
  options: { userStoryId?: string; dryRun?: boolean; updateExisting?: boolean } = {}
): Promise<AgentResponse> {
  const results: CreatedBug[] = [];

  for (const failure of failures) {
    // Dedup gate first — never file blind. One WIQL round-trip per failure.
    const existingBug = await this.findExistingBug(failure);

    if (existingBug) {
      // Known failure: append a recurrence comment, or skip entirely.
      if (options.updateExisting) {
        await this.updateBug(existingBug.id, failure);
        results.push({ ...existingBug, action: 'updated' });
      } else {
        results.push({ ...existingBug, action: 'skipped-existing' });
      }
      continue; // never fall through to create
    }

    // New failure. dryRun runs the full decide path but suppresses the POST,
    // so you can preview exactly what would be filed with zero side effects.
    if (!options.dryRun) {
      const bug = await this.createBug(failure, options.userStoryId);
      results.push(bug);
    }
  }
  // ...tally created / updated / skipped for the AgentResponse summary
  return { success: true, bugs: results } as AgentResponse;
}

// ──────────────────────────────────────────────────────────────────────────
// Step 2
// Runs a WIQL query for an open Bug whose title already contains this test
// case and browser — the dedup gate.
// fn: findExistingBug()
//
// The dedup gate, written in WIQL — ADO's SQL-like work-item query language,
// available only over POST /wit/wiql. The dedup key is deliberately testCase
// and browser: the same test failing on two browsers files two bugs, because
// the repro differs. The <> 'Closed' / <> 'Resolved' clauses are the
// load-bearing part — an already-fixed bug is invisible to this query, so a
// regression files a fresh ticket instead of reopening stale history. WIQL
// returns ids only, so a hit costs a second getBug call to hydrate the title
// and URL. One caveat it exposes: failure.testCase is interpolated straight
// into the query, so titles are normalized upstream — an unescaped quote
// would break the WIQL.
// ──────────────────────────────────────────────────────────────────────────

private async findExistingBug(failure: TestFailure) {
  // Dedup key = test case + browser. Both must be in the title so the same
  // test failing on Chrome vs Firefox stays two separate bugs (distinct repros).
  const wiql = `
    SELECT [System.Id], [System.Title], [System.State]
    FROM WorkItems
    WHERE [System.WorkItemType] = 'Bug'
      AND [System.State] <> 'Closed'      -- ignore already-fixed bugs, so a
      AND [System.State] <> 'Resolved'    -- regression opens a fresh ticket
      AND [System.Title] CONTAINS '${failure.testCase}'
      AND [System.Title] CONTAINS '${failure.browser}'
  `;

  // WIQL is POST-only and returns work-item IDs, never fields.
  const response = await fetch(`${this.baseUrl}/wit/wiql?api-version=7.0`, {
    method: 'POST',
    headers: { Authorization: this.authHeader, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: wiql }),
  });

  const result = await response.json();
  if (result.workItems?.length > 0) {
    // Hit → hydrate the first match (getBug = GET /wit/workitems/{id}) so the
    // caller gets a usable { id, url, title } instead of a bare id.
    const bugId = result.workItems[0].id;
    const bugDetails = await this.getBug(bugId);
    return { id: bugId, url: bugDetails._links.html.href, title: bugDetails.fields['System.Title'] };
  }
  return null; // Miss → caller proceeds to createBug.
}

// ──────────────────────────────────────────────────────────────────────────
// Step 3
// Grades severity from keywords in the test case and error text —
// deterministic, no LLM.
// fn: determineSeverity()
//
// Deterministic severity mapping — no LLM, no heuristics that drift. It
// lowercases the test name and error, then checks keyword tiers in priority
// order and returns on the first match: smoke/critical in the test name
// short-circuits to 1 - Critical (a smoke failure blocks everything
// downstream); a navigate/login/auth test or a timeout error → 2 - High;
// regression → 3 - Medium; everything else falls through to 4 - Low. Order
// matters — first match wins, so a 'critical login smoke' test grades
// Critical, not High. Because it's pure keyword matching, the same failure
// grades identically across runs and machines, which is what makes the filed
// severities auditable.
// ──────────────────────────────────────────────────────────────────────────

private determineSeverity(failure: TestFailure): BugDetails['severity'] {
  const testCase = failure.testCase.toLowerCase();
  const error = failure.error.toLowerCase();

  // Tiers are checked top-down; the FIRST match wins, so order = precedence.

  // Critical: smoke or explicitly-critical tests — these gate the whole suite.
  if (testCase.includes('critical') || testCase.includes('smoke')) {
    return '1 - Critical';
  }

  // High: auth/navigation core paths, or any timeout (usually a real hang).
  if (
    testCase.includes('navigate') ||
    testCase.includes('login') ||
    testCase.includes('auth') ||
    error.includes('timeout')
  ) {
    return '2 - High';
  }

  // Medium: regression coverage — important, not blocking.
  if (testCase.includes('regression')) {
    return '3 - Medium';
  }

  // Low: everything else (UI validation, formatting, cosmetic).
  return '4 - Low';
}

// ──────────────────────────────────────────────────────────────────────────
// Step 4
// Assembles the typed BugDetails — title, description, repro steps,
// severity, priority, area/iteration path, tags.
// fn: buildBugDetails()
//
// Assembles the entire work-item payload as one typed BugDetails object
// before any network call — so the create step is a straight
// serialize-and-POST with nothing computed inline. The title template is
// load-bearing: it's the exact string the dedup gate greps for, so it must
// stay stable — change it and findExistingBug stops matching and you get
// duplicates. areaPath routes the bug onto the right team's backlog; it
// prefers ADO_AREA_PATH and falls back to a <project>\\MyTeam default, so
// the same code drops into any project by setting one env var. Severity and
// priority come from the deterministic keyword graders, not from the caller
// — so a bug can't be accidentally mis-graded.
// ──────────────────────────────────────────────────────────────────────────

private buildBugDetails(failure: TestFailure, parentStoryId?: string): BugDetails {
  // Grades computed up front so the payload is fully deterministic.
  const severity = this.determineSeverity(failure);
  const priority = this.determinePriority(failure);

  return {
    // Title IS the dedup key (see findExistingBug) — keep this template stable.
    title: `[Automation] ${failure.testCase} failed on ${failure.browser}`,
    description: this.formatDescription(failure),   // HTML, human-readable
    reproSteps: this.formatReproSteps(failure),     // HTML, numbered steps
    severity,
    priority,
    // areaPath routes the bug to a team's backlog; env override → project default.
    areaPath: process.env.ADO_AREA_PATH || `${this.project}\\MyTeam`,
    iterationPath: process.env.ADO_ITERATION_PATH,  // optional sprint assignment
    tags: this.buildTags(failure),
  };
}

// ──────────────────────────────────────────────────────────────────────────
// Step 5
// POSTs the JSON-Patch document to create the $Bug, then links the parent
// story and attaches the screenshot.
// fn: createBug()
//
// The write. ADO work-item creation isn't a plain JSON POST — it's a
// JSON-Patch document (application/json-patch+json), an array of add ops
// keyed by field reference name (System.Title,
// Microsoft.VSTS.TCM.ReproSteps, Microsoft.VSTS.Common.Severity…), sent to
// the $Bug work-item-type endpoint. Tags are joined with ; because that's
// ADO's on-the-wire delimiter. The bug is created in one call; the parent
// link and screenshot are two follow-up calls that only fire when there's a
// story id or an attachment — so a failure with no screenshot still files
// cleanly. The screenshot is what turns 'the test failed' into a triageable
// bug, which is the entire reason to do this automatically.
// ──────────────────────────────────────────────────────────────────────────

private async createBug(failure: TestFailure, parentStoryId?: string): Promise<CreatedBug> {
  const bugDetails = this.buildBugDetails(failure, parentStoryId);

  // ADO create = JSON-Patch: an array of add-ops, one per field.
  const patchDocument = [
    { op: 'add', path: '/fields/System.Title', value: bugDetails.title },
    { op: 'add', path: '/fields/System.Description', value: bugDetails.description },
    { op: 'add', path: '/fields/Microsoft.VSTS.TCM.ReproSteps', value: bugDetails.reproSteps },
    { op: 'add', path: '/fields/Microsoft.VSTS.Common.Severity', value: bugDetails.severity },
    { op: 'add', path: '/fields/Microsoft.VSTS.Common.Priority', value: bugDetails.priority },
    { op: 'add', path: '/fields/System.Tags', value: bugDetails.tags?.join('; ') || '' },
  ];

  // Note the content-type (json-patch+json) and the $Bug work-item-type in the path.
  const response = await fetch(`${this.baseUrl}/wit/workitems/$Bug?api-version=7.0`, {
    method: 'POST',
    headers: { Authorization: this.authHeader, 'Content-Type': 'application/json-patch+json' },
    body: JSON.stringify(patchDocument),
  });

  const bug = await response.json();

  // Two best-effort follow-ups, only after the bug exists:
  if (parentStoryId || failure.userStoryId) {
    await this.linkToUserStory(bug.id, parentStoryId || failure.userStoryId!); // parent link
  }
  if (failure.screenshot) {
    await this.addAttachment(bug.id, failure.screenshot, 'screenshot.png');    // attach evidence
  }

  return { id: bug.id, url: bug._links.html.href, title: bugDetails.title, action: 'created' };
}

// ──────────────────────────────────────────────────────────────────────────
// Step 6
// On a dedup hit with updateExisting, POSTs a timestamped comment to the
// existing bug instead of filing a duplicate.
// fn: updateBug()
//
// The 'seen it again' path. Instead of filing a duplicate, it POSTs an HTML
// comment to the matched bug's comments endpoint, stamping the recurrence
// with an ISO timestamp, the browser, and the error. The error runs through
// escapeHtml first — failure messages are untrusted text that routinely
// contain </> from selectors or markup, and unescaped they'd corrupt the
// comment HTML. Keeping every recurrence on one work item is what makes
// 'this bug has failed 14 times since Tuesday' answerable — fragmenting it
// across duplicates destroys that signal. The comments API is still
// -preview, so the version is pinned deliberately.
// ──────────────────────────────────────────────────────────────────────────

private async updateBug(bugId: number, failure: TestFailure): Promise<void> {
  // Recurrence note, not a new bug: append an HTML comment to the existing one
  // so every repeat of this failure stays on a single work item.
  const comment = `
<h3>Test Failed Again</h3>
<p><strong>Timestamp:</strong> ${new Date().toISOString()}</p>
<p><strong>Browser:</strong> ${failure.browser}</p>
<p><strong>Error:</strong></p>
<pre>${this.escapeHtml(failure.error)}</pre>
  `; // error is escaped — failure text is untrusted and often contains < >

  // comments is a -preview endpoint, so the api-version is pinned to it.
  await fetch(`${this.baseUrl}/wit/workitems/${bugId}/comments?api-version=7.0-preview`, {
    method: 'POST',
    headers: { Authorization: this.authHeader, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: comment }),
  });
}
