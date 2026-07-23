# qa-agents-finding

### Finding & reporting problems

Triage and document defects: turn failed test runs into filed, linked bug tickets, re-verify fixes in a live browser before release, and generate the repro test straight from a bug report.

Part of the **[QA Agent Toolkit](https://github.com/akc031185/qa-agents)** — a catalog of 38 single-purpose QA automation agents, one task each behind a typed contract.

📖 **Browse the full illustrated catalog:** https://akc031185.github.io/qa-agents/

This repo holds the **4 agents** in the *Finding & reporting problems* stage. Each agent ships three files: its code, a Markdown doc, and a self-contained HTML page (also live on the catalog site).

## Agents

| Agent | What it does | Code | Doc | Page |
|---|---|---|---|---|
| **The Bug Filer** | Files a typed, deduplicated ADO Bug work item per test failure — title, repro steps, severity, screenshot, parent link — in one pass. | [`the-bug-filer.ts`](the-bug-filer.ts) | [`the-bug-filer.md`](the-bug-filer.md) | [`the-bug-filer.html`](the-bug-filer.html) |
| **The Bug Analyst** | Rolls every bug under a feature into a computed status report — fix rate, time-to-fix, hotspots, per-assignee load — with zero manual tallying. | [`the-bug-analyst.ts`](the-bug-analyst.ts) | [`the-bug-analyst.md`](the-bug-analyst.md) | [`the-bug-analyst.html`](the-bug-analyst.html) |
| **The Release-Readiness Inspector** | Replays every fixed bug's repro in a headless-capable Playwright browser, P1-first, and returns a pass-rate go/no-go verdict. | [`the-release-readiness-inspector.ts`](the-release-readiness-inspector.ts) | [`the-release-readiness-inspector.md`](the-release-readiness-inspector.md) | [`the-release-readiness-inspector.html`](the-release-readiness-inspector.html) |
| **The Bug-to-Test Writer** | Turns a bug ticket — text plus screenshots — into a numbered, expected-result test case via a multimodal LLM, tracker-ready. | [`the-bug-to-test-writer.ts`](the-bug-to-test-writer.ts) | [`the-bug-to-test-writer.md`](the-bug-to-test-writer.md) | [`the-bug-to-test-writer.html`](the-bug-to-test-writer.html) |

## About the code

Each `<agent>.ts` is the **annotated source walkthrough** — the real logic behind the agent, genericized (no client names, no secrets), with every step commented. These are reference implementations of the *finding, planning, tracking, screen-checking, LLM-eval, data, or reporting* workflows; wiring them to a live system means supplying that system's credentials. The five genuinely runnable, dependency-free modules live in **[qa-agents-toolkit](https://github.com/akc031185/qa-agents-toolkit)**.

## License

MIT — see [LICENSE](LICENSE).
