/**
 * The Release-Readiness Inspector  —  Agent 03
 * Replays every fixed bug's repro in a headless-capable Playwright browser, P1-first, and returns a pass-rate go/no-go verdict.
 *
 * Pulls the Closed/Resolved bugs under the features being released, runs a
 * deterministic testability analysis to decide which can be automated, then
 * drives a real Chromium session through each repro against your
 * environment. Returns a release-readiness report — overall pass rate and a
 * separate P1 pass rate — plus a screenshot per bug, most-critical first.
 *
 * Category : Finding & reporting problems (Section 01)
 * Source   : bug-release-testing-agent.ts
 * Catalog  : https://akc031185.github.io/qa-agents/agents/the-release-readiness-inspector.html
 *
 * This file is the annotated source walkthrough for this agent — the real
 * implementation, genericized (no client names, no secrets). Each section
 * below is one step of how the agent works, with the actual code behind it.
 */

// ──────────────────────────────────────────────────────────────────────────
// Step 1
// Collects Closed/Resolved bugs under the release features and sorts them
// P1-first.
// fn: fetchBugsByFeatures()
//
// The two-level walk that assembles the re-check queue: features → their
// story IDs, then each story → its child work items. Because two release
// features can legitimately share a story, Array.from(new Set(storyIds))
// dedups before the child walk — otherwise a shared story's bugs would be
// tested (and counted) twice, distorting the pass rate. The inner guard
// keeps only items that are WorkItemType === 'Bug' and in Closed/Resolved —
// the point is to re-verify *fixed* bugs, so still-open ones are irrelevant.
// The final sort is what makes the gate meaningful under a --limit:
// a.priority - b.priority orders ascending (P1 = 1 first), and
// .localeCompare on severity only breaks ties within the same priority — so
// when only N bugs can run, the most critical ones are guaranteed to be the
// ones that do.
// ──────────────────────────────────────────────────────────────────────────

private async fetchBugsByFeatures(featureIds: number[]): Promise<ClosedBug[]> {
  const storyIds: number[] = [];
  for (const featureId of featureIds) {
    const ids = await this.adoClient.getStoryIdsByFeature(featureId);
    storyIds.push(...ids);
  }

  // Dedup: two features can share a story — without this its bugs would test/count twice
  const uniqueStoryIds = Array.from(new Set(storyIds));
  const allBugs: ClosedBug[] = [];

  for (const storyId of uniqueStoryIds) {
    const wi = await this.adoClient.getWorkItemWithRelations(storyId);
    const childIds = this.extractChildIds(wi.relations || []);
    const storyTitle = wi.fields?.['System.Title'] || '';

    for (const childId of childIds) {
      const child = await this.adoClient.getWorkItemWithRelations(childId);
      const fields = child.fields || {};
      // Only FIXED bugs — the whole job is re-verifying resolved work, not open tickets
      if (
        fields['System.WorkItemType'] === 'Bug' &&
        (fields['System.State'] === 'Closed' || fields['System.State'] === 'Resolved')
      ) {
        allBugs.push(this.mapToBug(child, storyId, storyTitle));
      }
    }
  }
  return allBugs;
}

// Elsewhere: sort so P1 bugs always run before P2/P3/P4 (matters under --limit)
// priority ascending = P1 first; severity.localeCompare only breaks ties WITHIN a priority
bugs.sort((a, b) => a.priority - b.priority || a.severity.localeCompare(b.severity));

// ──────────────────────────────────────────────────────────────────────────
// Step 2
// Per bug, a deterministic testability gate decides automatable vs skip —
// and records the skip reason.
// fn: analyzeTestability()
//
// The honesty gate — it decides what a browser *can* truthfully verify, and
// everything it rejects gets a concrete reason rather than a silent pass.
// All four text sources are concatenated into one combined haystack so a
// disqualifying keyword is caught wherever it appears (title, repro,
// description, or tags). The three exits are ordered by cost: findSkipReason
// first rules out genuinely browser-impossible checks (microphone,
// visual-design judgment); then the >= 20 content gate rejects repro text
// too thin to build reliable steps from — an || so either repro or
// description clearing the bar is enough; only then does detectMode attempt
// to map the bug to a known flow, skipping if it can't. Critically, a SKIP
// is not a FAIL — it returns automatable: false with actions: [], which
// keeps it out of the pass-rate denominator downstream. It's pure keyword
// matching, so no bug text ever leaves the machine.
// ──────────────────────────────────────────────────────────────────────────

function analyzeTestability(bug: ClosedBug): TestabilityResult {
  // One haystack from all 4 sources — a disqualifying keyword is caught wherever it lives
  const combined = `${bug.title} ${bug.reproStepsText} ${bug.descriptionText} ${bug.tags.join(' ')}`;

  // Exit 1 (cheapest): browser-impossible checks — mic, visual judgment, etc.
  const skipReason = findSkipReason(combined);
  if (skipReason) {
    return { automatable: false, mode: 'skip', skipReason, testDescription: '', actions: [] };
  }

  // Exit 2: too little text to build reliable steps — either field clearing 20 chars is enough
  const hasContent = bug.reproStepsText.length >= 20 || bug.descriptionText.length >= 20;
  if (!hasContent) {
    return { automatable: false, mode: 'skip', skipReason: 'Repro steps too vague (< 20 chars)', testDescription: '', actions: [] };
  }

  // Exit 3: can't map the bug to a known testable flow
  const mode = detectMode(combined);
  if (mode === 'skip') {
    return { automatable: false, mode: 'skip', skipReason: 'Cannot map bug to a testable mode', testDescription: '', actions: [] };
  }

  // Passed all gates -> build the concrete plan (empty actions here would mean a SKIP, not a FAIL)
  const actions = buildActions(mode, bug);
  const testDescription = buildTestDescription(mode, bug);
  return { automatable: true, mode, skipReason: '', testDescription, actions };
}

// ──────────────────────────────────────────────────────────────────────────
// Step 3
// Compiles the detected mode into a typed ActionStep[] — navigate, newChat,
// sendMessage, uploadFile, assertions.
// fn: buildActions()
//
// The compiler from an abstract mode to a concrete, replayable ActionStep[].
// Every plan is bookended the same way — it always front-loads navigate +
// newChat so each bug starts from a known clean state (a stale session is a
// classic source of false failures), and always ends with a screenshot so
// there's visual evidence whether the run passes or throws. Inside a mode,
// sub-cases are chosen by keyword: lower.includes('quiz') appends the
// canonical send → wait → assert triple, where assertResponseLength with
// minLength: 50 is the actual verification — it treats an empty or
// near-empty reply as a failure, catching a silently-broken feature that
// would otherwise look fine. The steps are plain data objects (type +
// optional payload + description), not calls — nothing touches the browser
// here; executeAction interprets them later.
// ──────────────────────────────────────────────────────────────────────────

function buildActions(mode: TestMode, bug: ClosedBug): ActionStep[] {
  const lower = `${bug.title} ${bug.reproStepsText}`.toLowerCase(); // keyword routing, case-insensitive
  const actions: ActionStep[] = [];

  // Always orient first: load the app, start a fresh session — a stale session causes false FAILs
  actions.push({ type: 'navigate', description: 'Navigate to the app and verify page loads' });
  actions.push({ type: 'newChat',  description: 'Start a fresh session' });

  if (mode === 'teacher') {
    actions.push({ type: 'enterTeacherMode', description: 'Enter learning mode' });

    if (lower.includes('quiz')) {
      // Canonical send -> wait -> assert triple
      actions.push({ type: 'sendMessage', payload: { message: 'Give me a quiz on project management.' }, description: 'Request a quiz' });
      actions.push({ type: 'waitForResponse', description: 'Wait for quiz question' });
      // minLength 50: an empty/near-empty reply = FAIL, catching a silently-broken feature
      actions.push({ type: 'assertResponseLength', payload: { minLength: 50 }, description: 'Assert quiz question returned' });
    }
    // ... other sub-cases (summary, history, chapter) follow the same pattern
  }
  // ... 'student' and 'navigation' modes are handled the same way

  actions.push({ type: 'screenshot', description: 'Capture final state' }); // always — evidence for pass OR fail
  return actions; // plain data objects, not calls — executeAction interprets them later
}

// ──────────────────────────────────────────────────────────────────────────
// Step 4
// Dispatches each ActionStep to a real Playwright command against the target
// environment.
// fn: executeAction()
//
// The interpreter that turns each data-only ActionStep into real Playwright
// calls. sendMessage resolves the input with .first() (defends against a
// selector that matches more than one node) and waitFor({ state: 'visible',
// timeout: 10000 }) before typing — so a slow-rendering input surfaces as a
// clean 10s timeout, not a confusing fill-on-detached error. waitForResponse
// is the interesting one: rather than a fixed sleep, it polls the
// thinkingText indicator against a 90s deadline, and the moment thinking is
// false it waits one more 1500ms settle beat and breaks — adapting to
// however long the app actually takes. The .catch(() => false) on
// isVisible() is deliberate: if the indicator element has already been
// removed from the DOM the check throws, and swallowing that to false
// correctly reads as 'not thinking / done' instead of crashing the whole bug
// run.
// ──────────────────────────────────────────────────────────────────────────

private async executeAction(action: ActionStep): Promise<void> {
  const page = this.page!;

  switch (action.type) {
    case 'sendMessage': {
      const message: string = action.payload?.message || 'Hello'; // default so a payload-less step still sends
      const chatInput = page.locator(SEL.chatInput).first(); // .first() guards against a multi-match selector
      // Wait for visibility so a slow render becomes a clean timeout, not a fill-on-detached error
      await chatInput.waitFor({ state: 'visible', timeout: 10000 });
      await chatInput.fill(message);
      await page.keyboard.press('Enter');
      break;
    }

    case 'waitForResponse': {
      const deadline = Date.now() + 90000; // hard 90s cap so a hung response can't stall the run
      while (Date.now() < deadline) {
        // .catch(()=>false): if the indicator was already removed the check throws — treat as "done"
        const thinking = await page.locator(SEL.thinkingText).isVisible().catch(() => false);
        if (!thinking) { await page.waitForTimeout(1500); break; } // done -> one settle beat, then proceed
        await page.waitForTimeout(1000); // still thinking -> poll again in 1s
      }
      break;
    }
    // ... other cases: assertElementVisible, uploadFile, screenshot, etc.
  }
}

// ──────────────────────────────────────────────────────────────────────────
// Step 5
// Runs a bug's full action sequence in a reset page and records PASS/FAIL
// with a screenshot and duration.
// fn: executeBugTest()
//
// The per-bug harness, and the whole thing is try/catch-shaped because any
// thrown action means the fix didn't hold — a failed assertResponseLength, a
// waitFor timeout, a missing element all funnel to the same FAIL. It calls
// resetPageState(appUrl) first so each bug is isolated from the last one's
// residue, then awaits the actions in order (sequential, not parallel —
// order is the test). Reaching the end without throwing is the only PASS
// path. Two robustness details in the catch: takeScreenshot(...).catch(() =>
// undefined) so that if even the failure screenshot fails, the result still
// returns rather than throwing out of the handler; and (err.message ||
// String(err)).slice(0, 250) normalizes non-Error throws and caps the
// message at 250 chars to keep the report readable. durationMs is computed
// off the same start on both branches, so timing is recorded even for
// failures.
// ──────────────────────────────────────────────────────────────────────────

private async executeBugTest(bug: ClosedBug, testability: TestabilityResult, appUrl: string): Promise<BugTestResult> {
  const start = Date.now();
  try {
    await this.resetPageState(appUrl); // isolate this bug from the previous one's residue
    for (const action of testability.actions) {
      await this.executeAction(action); // sequential — order IS the test; any throw = the fix regressed
    }
    const screenshotPath = await this.takeScreenshot(bug.id, 'pass'); // reaching here without throwing = PASS
    return {
      bugId: bug.id, bugTitle: bug.title, priority: bug.priority,
      mode: testability.mode, status: 'PASS',
      screenshotPath, durationMs: Date.now() - start, actions: testability.actions,
    };
  } catch (err: any) {
    // .catch(()=>undefined): don't let a failed fail-screenshot throw out of the handler
    const screenshotPath = await this.takeScreenshot(bug.id, 'fail').catch(() => undefined);
    return {
      bugId: bug.id, bugTitle: bug.title, priority: bug.priority,
      // String(err) normalizes non-Error throws; slice caps the message for a readable report
      mode: testability.mode, status: 'FAIL', error: (err.message || String(err)).slice(0, 250),
      screenshotPath, durationMs: Date.now() - start, actions: testability.actions, // timing recorded even on FAIL
    };
  }
}

// ──────────────────────────────────────────────────────────────────────────
// Step 6
// Rolls the per-bug results into a ReleaseReport — overall pass rate plus an
// isolated P1 pass rate.
// fn: buildReport()
//
// The verdict math, and its one crucial decision is what goes in the
// denominator. tested filters out SKIP before the rate is computed, so
// passRate = passed / tested.length measures only bugs the browser could
// actually verify — a mic-only bug that was honestly skipped can't inflate
// *or* deflate the number. The tested.length > 0 guard returns 0 on an
// all-skipped run instead of dividing by zero. The P1 rate is computed the
// same way but over the priority === 1 && status !== 'SKIP' subset, kept
// separate because it's the hard gate a pipeline blocks on — you can ship
// with a stray P3 failure, but a failed P1 should stop the release
// regardless of how healthy the overall rate looks. Note passed + failed
// need not equal tested.length if any other non-skip status exists, so each
// count is derived independently rather than inferred.
// ──────────────────────────────────────────────────────────────────────────

private buildReport(results: BugTestResult[], bugs: ClosedBug[], input: AgentInput, appUrl: string): ReleaseReport {
  const tested   = results.filter(r => r.status !== 'SKIP'); // SKIPs are excluded from the denominator
  const passed   = results.filter(r => r.status === 'PASS').length;
  const failed   = results.filter(r => r.status === 'FAIL').length;
  const skipped  = results.filter(r => r.status === 'SKIP').length;
  // Rate over verifiable bugs only; guard divide-by-zero on an all-skipped run
  const passRate = tested.length > 0 ? Math.round((passed / tested.length) * 100) : 0;

  // P1 rate computed separately — this is the hard gate; a failed P1 should stop the ship
  const p1Results = results.filter(r => r.priority === 1 && r.status !== 'SKIP');
  const p1Passed  = p1Results.filter(r => r.status === 'PASS').length;

  return {
    generatedAt: new Date().toISOString(), appUrl,
    summary: {
      totalBugs: bugs.length, automatable: tested.length, skipped, passed, failed,
      passRate, p1Bugs: p1Results.length, p1Passed,
    },
    results,
  };
}
