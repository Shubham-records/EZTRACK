<!-- Project workflow: see CLAUDE.md sections 'Git workflow & deployment', 'Testing' and 'Auth model'. Summary for agents that don't read CLAUDE.md: -->

## Git workflow (all agents)

- Only branches: main (production; push auto-deploys Cloudflare Pages + Render), webapp (web+backend), mobile (Expo). Do not create others.

- Commit on webapp/mobile, push, merge into main, push main.

- No Co-Authored-By lines or AI/Claude/Antigravity attribution in commits or PRs.

- Backend migrations run automatically on Render deploy (backend/scripts/migrate.py).

## Agent roles

- Normal: agy (Antigravity, Gemini "hydrogen high") implements (coding only); Haiku tests; Sonnet reviews. When agy has 20% or less of its weekly quota left: Haiku tests; Sonnet reviews and implements. Opus: planning and final check.

## Testing policy (all agents)

- Read "Agent use" and "Testing" in `CLAUDE.md` first. They have the newest speed and test rules.
- Full backend suite: `backend/scripts/run_tests_fast.sh`.

- New features: an AI agent explores with agent-browser (web) or adb on the phone (mobile), then converts that check into a script in the same change.
- Fixes and regressions: run scripts, no AI per run: Playwright Test (frontend/tests/e2e/) for web, Maestro (expo/.maestro/) for mobile. Add a script reproducing every bug you fix.
- Use AI only to write or repair scripts and to investigate failures. Prefer text snapshots (agent-browser snapshot, uiautomator dump) over screenshots.

## Writing rule: ASD-STE100 (Simplified Technical English)

All agents write in ASD-STE100. This applies to replies, briefs to other agents, commit messages, PR text, code comments, docs and UI help text.

- Use short sentences: 20 words or fewer for procedures, 25 words or fewer for descriptions.
- Write one instruction in each sentence. Use the imperative ("Run the tests.").
- Use the active voice. Use simple verb tenses (present, simple past, future).
- Use one word for one meaning. Use the same term for the same thing each time.
- Put a warning or caution before the step it applies to.
- Do not use idioms, slang, or "-ing" forms as nouns or adjectives when a simple form is possible.
- Keep paragraphs short: 6 sentences or fewer.
- Technical names (code, file paths, commands, product names) stay as they are.





<!-- code-review-graph MCP tools -->
## MCP Tools: code-review-graph

**IMPORTANT: This project has a knowledge graph. ALWAYS use the
code-review-graph MCP tools BEFORE using Grep/Glob/Read to explore
the codebase.** The graph is faster, cheaper (fewer tokens), and gives
you structural context (callers, dependents, test coverage) that file
scanning cannot.

### When to use graph tools FIRST

- **Exploring code**: `semantic_search_nodes` or `query_graph` instead of Grep
- **Understanding impact**: `get_impact_radius` instead of manually tracing imports
- **Code review**: `detect_changes` + `get_review_context` instead of reading entire files
- **Finding relationships**: `query_graph` with callers_of/callees_of/imports_of/tests_for
- **Architecture questions**: `get_architecture_overview` + `list_communities`

Fall back to Grep/Glob/Read **only** when the graph doesn't cover what you need.

### Key Tools

| Tool | Use when |
|------|----------|
| `detect_changes` | Reviewing code changes — gives risk-scored analysis |
| `get_review_context` | Need source snippets for review — token-efficient |
| `get_impact_radius` | Understanding blast radius of a change |
| `get_affected_flows` | Finding which execution paths are impacted |
| `query_graph` | Tracing callers, callees, imports, tests, dependencies |
| `semantic_search_nodes` | Finding functions/classes by name or keyword |
| `get_architecture_overview` | Understanding high-level codebase structure |
| `refactor_tool` | Planning renames, finding dead code |

### Workflow

1. The graph auto-updates on file changes (via hooks).
2. Use `detect_changes` for code review.
3. Use `get_affected_flows` to understand impact.
4. Use `query_graph` pattern="tests_for" to check coverage.
