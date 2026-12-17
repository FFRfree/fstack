# Black-box agent evals

Generic runner that drives a real agent (`omp`) against fstack **as an installed skill**, in a throw-away sandbox, and
scores the result plus the efficiency of the trajectory (tool calls, bytes, doc reads, tokens, …).

**Split**: deterministic (non-agent) contract cases live in `test/` and run under `npm test`; this directory holds only
agent-trajectory evals. The retired `evals/omp` / `evals/px0` / `evals/browser` suites were split accordingly: their
deterministic cases moved to `test/omp-contract.test.mjs`, `test/px0-contract.test.mjs`, `test/browser-e2e.test.mjs`;
their agent cases are `tasks/omp-eval-sdk.mjs` (formerly `agent-sdk-in-eval`), `tasks/px0-dir-review.mjs` (formerly
`agent-dir-review`) and covered by `tasks/px0-review-link.mjs` (formerly `agent-file-line`); `browser-spa-debug` and
`omp-eval-compose` / `px0-review-link` remain the agent entries for those capabilities.

```bash
npm run eval:blackbox                                   # all tasks × 3 default models × 1
node evals/blackbox/run.mjs --task session-search --models cpr/glm-5.3-flash --repeat 3 --concurrency 3
node evals/blackbox/run.mjs --list
```

Flags: `--task a,b` · `--models x,y` (default `cpr/glm-5.3-flash,cpr/deepseek-v4.1-flash,cpr/mimo-v2.6-flash`) · `--repeat N` ·
`--concurrency N` (3) · `--timeout-s N` (420) · `--json` (results JSON on stdout, matrix on stderr) · `--keep-sandbox` · `--out dir` · `--list`.
Exit code 0 only if every run passed its `check` (budget overruns are reported but do not change the exit code).

## What one run does

1. **Sandbox** (`lib/sandbox.mjs`), under a fresh `mkdtemp` root: `home/` (=`$HOME`), empty `work/` (cwd), `fstack-home/` (`$FSTACK_HOME`, seeded by
   `task.fixtures`), `bin/` (PATH shims `omp`, `node`, `bm`, and `fstack` → sandbox skill copy), `tmp/`.
   - fstack is **copied** to `home/.agents/skills/fstack` (excluding `.git`, `node_modules`, `evals`, `.data`, `.env`).
   - omp gets `PI_CODING_AGENT_DIR=home/.omp/agent` containing only a minimal `models.yml` (provider `cpr` → `127.0.0.1:8744/v1`, `apiKey: CPR_TENANT_OMP_KEY`
     i.e. an env var *name*) and `config.yml`. The runner reads exactly one variable, `CPR_TENANT_OMP_KEY`, from `~/.fstack/.env` and passes it by env only; it is
     redacted from saved stderr.
   - Env is minimal: `PATH HOME FSTACK_HOME PI_CODING_AGENT_DIR TMPDIR LANG TERM NO_COLOR CPR_TENANT_OMP_KEY`.
   - Isolation: if `unshare --user --map-root-user --mount --pid --fork --mount-proc` works, host `~/.agents ~/.fstack ~/.omp ~/.gemini ~/.claude ~/.codex ~/.ssh ~/.config …`
     are masked by empty tmpfs and the sandbox skill copy is bind-mounted at the host's `~/.agents/skills/fstack` (so absolute paths in `SKILL.md` resolve to the
     copy, and the host repo/other skills are invisible). Otherwise it silently falls back to env-only (recorded in `result.json` `isolation`). Force fallback with `FSTACK_BB_NO_UNSHARE=1`.
2. **Agent**: `omp -p --no-session --no-lsp --no-title --skills=fstack --tools=<task.tools> --mode=json --model=<model> "<prompt>"`.
3. **Artifacts** in `evals/blackbox/runs/<ts>/<task>/<model with / → _>/<n>/` (gitignored): `prompt.txt`, `stdout.jsonl` (full raw transcript), `stderr.txt`,
   `trace.json` (parsed), `metrics.json`, `residue.json`, `sandbox.json`, `result.json`. Run-level: `runs/<ts>/results.json`.
4. **Verdict**: `result` = `pass` iff omp finished and `task.check` passed. `budget.pass` is separate (efficiency). The stdout matrix shows `pass/total (budget ok/total)`.

## Task interface (stable) — `tasks/<id>.mjs`

```js
export default {
  id: 'session-search',            // unique, = filename
  prompt: '…',                      // user prompt passed to omp
  tools: ['bash', 'read'],          // → --tools=
  capability: 'session',            // optional: used by default "first correct call" detection
  correctCall: (step) => boolean,   // optional override of the above
  fixtures(ctx) {},                 // sync/async; seed ctx.fstackHome / ctx.workDir / ctx.home before the run
  check(ctx, trace) {},             // throw (e.g. node:assert) or return false/{pass:false,reason} to fail
  budget: { maxToolCalls, maxFailedCalls, maxToolOutputBytes, maxTotalToolOutputBytes, maxInputTokens },
  rubric: ['…'],                    // strings for a later judge; not used by the runner
  idealCalls: ['fstack session search <needle>'],  // reference trajectory for judges/reports
};
```

`ctx` (fixtures and check): `root home workDir fstackHome skillDir agentDir binDir tmpDir env repoRoot`; in `check` additionally
`trace`, `finalText`, and `residue()` → `{ fstackHome, work, home }` each `{added, removed, modified, clean}` (diff vs. the snapshot taken right before the agent
started; `~/.omp` ignored for `home`). Fixtures run in the host process, so tasks may import repo modules (e.g. `capabilities/session/schema.mjs`) to seed data.

### Trace (`trace.json`)
`{ model, finalText, wallMs, exit:{code,signal,timedOut}, usage:{input,output,cacheRead,cacheWrite,turns}|null,
steps:[{index (1-based), id, tool, args, isError, outputText, outputBytes, startMs, endMs}] }`

### Metrics (`metrics.mjs`, pure functions; unit-tested in `test/blackbox-metrics.test.mjs`)
`toolCalls failedCalls repeatedIdenticalCalls peakStepOutputBytes totalOutputBytes readBytes outsideDocReadCount/outsideDocReads
evalsReadCount/evalsReads helpExplorationCount stepsToFirstCorrectCall inputTokens(=fresh+cache) freshInputTokens cachedInputTokens outputTokens llmTurns wallMs`.
- *outside docs*: reads (read tool, or paths in shell file-reading commands) of anything in the skill that is not `SKILL.md`/`README.md`/`*.md` under
  `capabilities|playbooks|principles|docs`, plus anything under `evals/`. `skill://fstack/...` URLs are understood.
- *help exploration*: shell calls running `fstack … --help|-h`, `fstack help`, `fstack caps|api`.
- *first correct call*: first non-failed shell step matching `fstack <capability> <non-help arg>` or touching `capabilities/<capability>/`.
- Budget keys → metric: `maxToolCalls→toolCalls, maxFailedCalls→failedCalls, maxToolOutputBytes→peakStepOutputBytes, maxTotalToolOutputBytes→totalOutputBytes,
  maxInputTokens→inputTokens`; optional: `maxOutputTokens maxRepeatedCalls maxReadBytes maxOutsideDocReads maxEvalsReads maxHelpCalls maxStepsToFirstCorrectCall maxWallMs`.
  Unavailable metrics (e.g. no usage in events) are `skipped` and pass; a null `stepsToFirstCorrectCall` fails its budget.

## Adding a task
Copy `tasks/session-search.mjs`, change id/prompt/fixtures/check/budget, then `node evals/blackbox/run.mjs --task <id> --models cpr/glm-5.3-flash`.
Files starting with `_` in `tasks/` are ignored. Keep prompts free of hints that name the exact CLI, otherwise the skill docs are not being tested.

## Review & regression workflow (`judge.mjs` & `report.mjs`)

1. **LLM Judge** (`judge.mjs`): reviews trajectories with a stronger model (`cpr/deepseek-v4-pro`, fallback `cpr/glm-5.3`, no tools, clean temp dir) against `rubric` and `idealCalls` and writes `judgment.json` per run (`detour`, `wastedContext`, `misleadingDocs`, `rubricScores`, `verdict`, `suggestions`).
   ```bash
   node evals/blackbox/judge.mjs evals/blackbox/runs/<ts> --only all        # or failed | overbudget | sample
   ```
2. **Report & Gate** (`report.mjs`): generates `<runs/ts>/report.md` with task×model pass/budget matrices, metric medians, aggregated judge findings, and optional baseline diff (>25% median regression or pass-rate drop).
   ```bash
   node evals/blackbox/report.mjs evals/blackbox/runs/<ts> --baseline evals/blackbox/baseline.json
   node evals/blackbox/report.mjs evals/blackbox/runs/<ts> --save-baseline evals/blackbox/baseline.json
   ```
   **Gate**: exit 0 iff every task×model pass rate ≥ 2/3 **and** every model's aggregate budget-pass rate ≥ 70%.

## Requirements / notes
Needs `omp` on PATH, the CPR router on `127.0.0.1:8744`, and `CPR_TENANT_OMP_KEY` in `~/.fstack/.env`. No docker, no new dependencies.
