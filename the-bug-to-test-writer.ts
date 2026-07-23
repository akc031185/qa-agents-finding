/**
 * The Bug-to-Test Writer  —  Agent 04
 * Turns a bug ticket — text plus screenshots — into a numbered, expected-result test case via a multimodal LLM, tracker-ready.
 *
 * Fetches a bug from ADO, loads a local briefing on its parent story,
 * extracts up to four screenshots, and sends all of it to Gemini 2.0 Flash
 * multimodal to draft a structured test: title, numbered steps, per-step
 * expected results, and a repro-quality rating. Guarantees a sign-in first
 * step, fills gaps from the story briefing, and falls back to a rule-based
 * skeleton if no LLM key is set.
 *
 * Category : Finding & reporting problems (Section 01)
 * Source   : bug-tc-generator-agent.ts
 * Catalog  : https://akc031185.github.io/qa-agents/agents/the-bug-to-test-writer.html
 *
 * This file is the annotated source walkthrough for this agent — the real
 * implementation, genericized (no client names, no secrets). Each section
 * below is one step of how the agent works, with the actual code behind it.
 */

// ──────────────────────────────────────────────────────────────────────────
// Step 1
// Fetches the raw bug work item ($expand=all) and extracts the fields the
// test needs.
// fn: fetchBug()
//
// The ingest step, hitting the ADO REST API directly rather than through a
// client wrapper. $expand=all is deliberate — it forces ADO to return the
// full field set including the HTML-bearing System.Description and
// Microsoft.VSTS.TCM.ReproSteps, which a default fetch omits and which the
// multimodal draft depends on. Auth is ADO's PAT convention: Basic auth with
// an empty username and the PAT as password (:${pat} base64-encoded), which
// is why the string starts with a bare colon. The storyRef regex mines the
// parent story straight out of the title — US[_\s]?(\d{4,6}) tolerates
// US1234, US_1234, or US 1234, is case-insensitive, and captures only the
// digits so downstream code gets a clean number. Every field has a fallback
// (priority defaults to 3, the rest to '') so a sparse ticket still yields a
// fully-typed RawBug.
// ──────────────────────────────────────────────────────────────────────────

private async fetchBug(bugId: number): Promise<RawBug> {
  const pat = ADO_PAT;
  const org = process.env.ADO_ORGANIZATION || 'my-org';
  const proj = process.env.ADO_PROJECT || 'MyProject';
  // $expand=all forces the HTML description + repro fields the draft needs (a plain GET omits them)
  const url = `https://dev.azure.com/${org}/${proj}/_apis/wit/workitems/${bugId}?$expand=all&api-version=7.1`;
  // ADO PAT auth: Basic with EMPTY username + PAT as password -> the leading colon is intentional
  const auth = `Basic ${Buffer.from(`:${pat}`).toString('base64')}`;

  const resp = await fetch(url, { headers: { Authorization: auth } });
  const data = await resp.json();
  const f = data.fields || {};

  const title = f['System.Title'] || '';
  // Tolerates US1234 / US_1234 / US 1234, case-insensitive; captures digits only
  const storyMatch = title.match(/US[_\s]?(\d{4,6})/i);
  const storyRef = storyMatch ? `US${storyMatch[1]}` : '';

  return {
    id: bugId, title,
    priority: f['Microsoft.VSTS.Common.Priority'] || 3, // default to P3 when unset
    severity: f['Microsoft.VSTS.Common.Severity'] || '',
    descriptionHtml: f['System.Description'] || '',
    reproStepsHtml: f['Microsoft.VSTS.TCM.ReproSteps'] || '',
    storyRef,
    reportedBy: extractName(f['System.CreatedBy']), // identity object -> plain name
    // ... plus assignee, tags, and plain-text versions of each field
  };
}

// ──────────────────────────────────────────────────────────────────────────
// Step 2
// Loads a local briefing on the bug's parent story to ground gap-filling —
// summary, acceptance criteria, business rules.
// fn: loadStoryIntelligence()
//
// The grounding step — it pulls local context about the parent story so the
// LLM can fill gaps in a thin bug without hallucinating product behavior.
// The story-number match has two fallbacks: try the title first, then
// bug.storyRef, and storyNumMatch[1] || storyNumMatch[0] copes with both
// patterns (the title regex has a capture group; the bare \d{4,6} on
// storyRef does not, so index 0 is the number). It probes each configured
// dir for US-<num>.json, continue-ing past misses and returning empty (with
// found: false) if none exist — a missing briefing is a normal, non-fatal
// case. The real point is the trimming on the way out: summary is capped at
// 600 chars, criteria to 10, rules to 8, and each array element is flattened
// to a string (a.description || String(a) tolerates both object and
// plain-string shapes). Only this bounded slice is ever handed to the model
// — the raw file never leaves disk, which both controls token cost and
// limits what's exposed.
// ──────────────────────────────────────────────────────────────────────────

function loadStoryIntelligence(bug: RawBug): StoryIntelligence {
  const empty: StoryIntelligence = { storyId: '', storyTitle: '', summary: '', found: false /* ... */ };

  // Try the title's captured group first, then fall back to storyRef (bare \d has no group -> [0])
  const storyNumMatch = bug.title.match(/US[_\s]?(\d{4,6})/i) || bug.storyRef.match(/\d{4,6}/);
  if (!storyNumMatch) return empty;
  const storyNum = storyNumMatch[1] || storyNumMatch[0];

  for (const [, storyDir] of Object.entries(INTELLIGENCE_DIRS)) {
    const candidate = path.join(storyDir, `US-${storyNum}.json`);
    if (!fs.existsSync(candidate)) continue; // missing briefing is normal — try the next dir

    const raw = JSON.parse(fs.readFileSync(candidate, 'utf-8'));
    return {
      storyId: String(raw.storyId || storyNum),
      storyTitle: raw.storyTitle || raw.title || '',
      summary: (raw.summary || '').slice(0, 600), // bound tokens + exposure — never the whole file
      // Flatten each element (object OR plain string) then cap the list length
      acceptanceCriteria: (raw.acceptanceCriteria || []).map((a: any) => a.description || String(a)).slice(0, 10),
      businessRules: (raw.businessRules || []).map((r: any) => r.description || String(r)).slice(0, 8),
      found: true,
    };
  }
  return empty; // no briefing found -> found:false, agent proceeds without grounding
}

// ──────────────────────────────────────────────────────────────────────────
// Step 3
// Extracts up to four screenshots from the bug HTML — inline data URIs and
// ADO attachments — as base64.
// fn: extractScreenshots()
//
// The multimodal input prep — it harvests images from both HTML fields
// (descriptionHtml + reproStepsHtml) so a screenshot pasted in either place
// is caught. The while loop condition ANDs the regex exec with
// screenshots.length < MAX_IMAGES, so the walk stops early once four images
// are collected rather than parsing the whole doc — a real cap on request
// size and token cost. It handles the two ways ADO embeds images
// differently: data:image URIs are already inline base64, split off after
// the comma, with a base64.length > 100 guard that discards tracking pixels
// or truncated/garbage srcs; dev.azure.com attachment URLs must instead be
// fetched with the auth header (they're access-controlled) and the
// arrayBuffer re-encoded to base64. Inline sources parse their real mime
// from the URI, while fetched attachments assume image/png. Each entry is
// tagged with its source so the prompt can label it.
// ──────────────────────────────────────────────────────────────────────────

async function extractScreenshots(bug: RawBug): Promise<BugScreenshot[]> {
  const screenshots: BugScreenshot[] = [];
  const combinedHtml = (bug.descriptionHtml || '') + (bug.reproStepsHtml || ''); // catch imgs in EITHER field
  const imgRegex = /<img[^>]+src=["']([^"']+)["'][^>]*>/gi;
  const MAX_IMAGES = 4;
  let match: RegExpExecArray | null;

  // Loop stops as soon as 4 are collected — bounds request size, doesn't parse the whole doc
  while ((match = imgRegex.exec(combinedHtml)) !== null && screenshots.length < MAX_IMAGES) {
    const src = match[1];
    if (src.startsWith('data:image')) {
      const mimeType = src.match(/data:(image\/\w+);base64,/)?.[1] || 'image/png'; // real mime from the URI
      const base64 = src.split(',')[1]; // everything after the comma is the payload
      // >100 guard drops tracking pixels / truncated or garbage srcs
      if (base64 && base64.length > 100) screenshots.push({ mimeType, base64, source: 'inline' });
    } else if (src.includes('dev.azure.com')) {
      // Attachment URLs are access-controlled — must fetch WITH auth, then re-encode
      const resp = await fetch(src, { headers: { Authorization: authHeader } });
      const base64 = Buffer.from(await resp.arrayBuffer()).toString('base64');
      screenshots.push({ mimeType: 'image/png', base64, source: 'attachment' }); // assume png for fetched
    }
  }
  return screenshots;
}

// ──────────────────────────────────────────────────────────────────────────
// Step 4
// Sends the prompt plus each screenshot to Gemini 2.0 Flash multimodal to
// draft the numbered test.
// fn: callGeminiMultimodal()
//
// The one network call to the model, built to Gemini's generateContent
// shape. The parts array interleaves modalities in a single content block:
// the combined system+user text first, then for each image an inlineData
// part (base64 + mime) followed by a text marker like [Screenshot attached
// above — inline image] — that trailing caption is what lets the model
// reason about *which* screenshot is which instead of seeing anonymous
// blobs. Two generationConfig choices are load-bearing: temperature: 0.2
// keeps the draft near-deterministic (test steps should be stable, not
// creative), and maxOutputTokens: 8192 leaves room for a long numbered test
// with per-step expected results without truncation. The response is dug out
// defensively — data.candidates?.[0]?.content?.parts?.[0]?.text || ''
// returns '' rather than throwing if Gemini blocks the response or returns
// no candidate, which is exactly the empty string the caller's
// parse-or-fallback path is written to handle.
// ──────────────────────────────────────────────────────────────────────────

async function callGeminiMultimodal(systemText: string, userText: string, images: BugScreenshot[]) {
  const parts: any[] = [{ text: systemText + '\n\n' + userText }]; // text first...

  for (const img of images) {
    parts.push({ inlineData: { mimeType: img.mimeType, data: img.base64 } }); // ...then image bytes...
    parts.push({ text: `[Screenshot attached above — ${img.source} image]` }); // ...then a label so the model can tell them apart
  }

  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${GOOGLE_API_KEY}`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    // temp 0.2 = near-deterministic steps; 8192 tokens = room for a full numbered test
    body: JSON.stringify({ contents: [{ parts }], generationConfig: { maxOutputTokens: 8192, temperature: 0.2 } }),
  });

  const data = await response.json();
  // Defensive dig: '' (not a throw) if blocked/no candidate — caller falls back on empty
  const answer = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
  return { answer, timeMs: Date.now(), model: 'gemini-2.0-flash' };
}

// ──────────────────────────────────────────────────────────────────────────
// Step 5
// Assembles the final test case, guaranteeing a sign-in first step and
// falling back to a skeleton if the LLM is unavailable.
// fn: generateTestCase()
//
// The orchestrator that ties context-gathering, the model call, and
// normalization together — and it's built so the agent always produces a
// usable test, never nothing. The LLM path is guarded twice: GOOGLE_API_KEY
// gates whether Gemini is even called (no key → straight to
// buildFallbackTestCase), and the second if (!llmOutput) catches the case
// where the key exists but parseLLMJson fails on malformed model output —
// both collapse to the same rule-based skeleton. Screenshots are only
// extracted when input.includeScreenshots is set (the --no-screenshots
// escape hatch). The post-processing is the invariant that makes every
// emitted test runnable: if the first step's action doesn't mention
// navigate, it unshifts a canonical sign-in step and then renumbers the
// whole array so stepNumber stays 1..N contiguous — a tester can't run step
// 3 without first being logged in. qualityAssessment defaults to 'poor' so a
// rating is never absent.
// ──────────────────────────────────────────────────────────────────────────

private async generateTestCase(bug: RawBug, input: AgentInput): Promise<GeneratedTestCase> {
  const intel = loadStoryIntelligence(bug);
  const systemPrompt = buildSystemPrompt(input.appUrl);
  const userPrompt = buildUserPrompt(bug, intel);

  let screenshots: BugScreenshot[] = [];
  if (input.includeScreenshots) screenshots = await extractScreenshots(bug); // --no-screenshots skips this

  // Guard 1: no API key -> skip Gemini entirely, use the rule-based skeleton
  let llmOutput = GOOGLE_API_KEY
    ? parseLLMJson<LLMTestCaseOutput>((await callGeminiMultimodal(systemPrompt, userPrompt, screenshots)).answer)
    : buildFallbackTestCase(bug, input.appUrl);

  if (!llmOutput) llmOutput = buildFallbackTestCase(bug, input.appUrl); // Guard 2: key present but parse failed

  const steps = (llmOutput.steps || []).map(s => ({ ...s })); // clone so renumbering doesn't mutate source

  // Invariant: step 1 is ALWAYS sign-in — insert + renumber if the model forgot
  if (steps.length === 0 || !steps[0].action.toLowerCase().includes('navigate')) {
    steps.unshift({
      stepNumber: 1,
      action: `Navigate to ${input.appUrl} and sign in with your organization's SSO credentials.`,
      expectedResult: 'The app home page loads with the main navigation visible.',
    });
    steps.forEach((s, idx) => { s.stepNumber = idx + 1; }); // keep numbering 1..N contiguous
  }

  return { bugId: bug.id, title: llmOutput.title, steps, qualityAssessment: llmOutput.qualityAssessment || 'poor' } as GeneratedTestCase;
}

// ──────────────────────────────────────────────────────────────────────────
// Step 6
// Aggregates the good/partial/poor ratings per reporter into a scored,
// ranked leaderboard.
// fn: buildPersonSummary()
//
// The leaderboard builder — it turns the per-bug qualityAssessment ratings
// into a per-reporter quality score. The bucketing exploits the fact that
// qualityAssessment is exactly one of good/partial/poor, so
// map.get(name)![tc.qualityAssessment]++ uses the rating string as the
// object key to increment the right counter in one line, with reportedBy ||
// 'Unknown' catching unattributed tickets. The score is a weighted average
// where partial counts as half a good report (counts.good + counts.partial *
// 0.5) over total, scaled to a 0–100 percentage — so someone with all-good
// reports scores 100 and all-poor scores 0. The total > 0 guard is defensive
// against an empty bucket. The final sort is descending by score, with
// b.total - a.total as the tiebreak so that among equal scores the
// higher-volume reporter ranks first — rewarding a sustained track record
// over a lucky one-off.
// ──────────────────────────────────────────────────────────────────────────

private buildPersonSummary(testCases: GeneratedTestCase[]) {
  const map = new Map<string, { good: number; partial: number; poor: number }>();

  for (const tc of testCases) {
    const name = tc.reportedBy || 'Unknown'; // attribute unlabeled tickets somewhere
    if (!map.has(name)) map.set(name, { good: 0, partial: 0, poor: 0 });
    // qualityAssessment is 'good'|'partial'|'poor' — use it directly as the counter key
    map.get(name)![tc.qualityAssessment]++;
  }

  return Array.from(map.entries())
    .map(([name, counts]) => {
      const total = counts.good + counts.partial + counts.poor;
      // Score: good=100%, partial=50%, poor=0% — weighted average (partial = half a good)
      const score = total > 0 ? Math.round(((counts.good + counts.partial * 0.5) / total) * 100) : 0;
      return { name, total, ...counts, score };
    })
    // Rank by score desc; higher volume breaks ties so a track record beats a one-off
    .sort((a, b) => b.score - a.score || b.total - a.total);
}
