# NoCap Bench agent track: prototype plan (5 Dec 2026)

The question it answers is which local setup actually works for coding agents on a normal Mac. A setup is a model, a quantization, a runtime and a harness together. The prototype runs everything on my Mac mini (M2 Pro, 16 GB) for free, and it should show one clear result: the same model, with the same harness, scoring very differently depending on whether the runtime silently cuts its context.

## What the prototype does
One command takes a setup and a task set. For each task it copies a small project into a sandboxed workspace, runs the harness headless with the task text, and copies in the hidden tests only after the harness finishes, which is how Terminal-Bench does it. Then it grades the result and writes a NoCap Bench result row. A measuring proxy between the harness and Ollama logs every request and counts the failures that silently break local agents.

| Piece | What it does |
|---|---|
| Tasks | 10 to 15 small multi-file tasks from Exercism's Python and JavaScript tracks (written by people, MIT-licensed, source recorded). They're public, so they're practice-split only. |
| Workspace sandbox | A `sandbox-exec` profile like `runner.mjs`, except the harness may launch programs and may reach only the model server on 127.0.0.1. Writes stay in the workspace, and `HOME` points at a temp folder so the harness can't read my real files or settings. |
| Harness adapters | Pinned versions of OpenCode and Pi, each run headless with a time limit (15 minutes per task) and configured for the local Ollama. |
| Measuring proxy | It passes every request through unchanged and records prompt size against the context limit, cut-off context, whether the prompt start changed so the model rereads everything, tool calls that came back as plain text, repeated identical tool calls (loops), and the time for each request. |
| Grading | Hidden tests run in the existing runner's sandbox. A task counts only if every test passes. |
| Results | `bench.mjs` gets an `agent` track. Each row adds seconds per task, cut-offs, full rereads, lost tool calls and loops, and keeps pass^k and the 95% interval. |

## Setups for the first run
- Models: two or three that fit in 11 GB together with a 32K context, picked by measuring weights plus KV cache, not by guessing.
- Runtimes: Ollama's default (4K context on this Mac) against Ollama with `num_ctx` set to 32K. Other runtimes (llama.cpp's server, mlx-lm) come after the prototype.
- Harnesses: OpenCode and Pi.

## Milestones
1. Check the unknowns first. These are cheap and decide the design:
   - the headless commands and Ollama setup for the current OpenCode and Pi
   - whether `sandbox-exec` can allow only localhost
   - which Ollama models fit with 32K of context
   - whether the harness plus the model fit in 16 GB
   - Exercism's license
2. Partly working: the proxy, OpenCode, one model and 3 tasks run end to end into one result row.
3. Fully working: 10 tasks, both harnesses, 2 models, both context settings, 2 tries each. That's 160 agent runs, roughly 10 to 15 hours in the background, and $0.
4. Show it: a practice leaderboard, plus a short write-up of the before-and-after context result.
5. Later: Mac Studio and volunteer machines for bigger setups, then a small Hyperal fine-tuned on the failures the bench finds (loops, failed edits, tool recovery at 4 bits).

## Risks
- Small models may solve almost nothing. That's still a publishable result, but a weaker demo, so milestone 1 picks the strongest models that fit.
- The harness's own memory use (OpenCode has a RAM megathread) plus the model could push this Mac into swap. The 11 GB model cap stays, and runs go one at a time.
- Agents run real commands, so the sandbox has to be tested before the first agent run, with tests that try to escape it, as `test-runner.mjs` does.
- Harnesses and runtimes change every week, so every row records exact versions.
