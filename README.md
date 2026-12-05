# NoCap Bench

NoCap Bench is my benchmark for measuring how capable a language model really is. I built it to score the [Hyperal](https://github.com/mothorn/hyperal) models, and it runs on any other model as well. "No cap" is slang for "no lie": the scores are meant to be trustworthy, and the bench specifically counts how often a model caps, meaning it states a wrong answer with high confidence.

It has two parts. The signature test is a single public prompt whose results anyone can judge at a glance. The core is a sealed set of tasks that are graded automatically on my Mac and reported with confidence intervals.

The signature test was inspired by Fireship's ThoroughBench, which asks a model for an interactive 3D horse and scores the result out of 10, and by Simon Willison's pelican-on-a-bicycle test. The core follows the methods of the benchmarks I trust most, which are cited in the rules below.

## The signature test
- I write one prompt in `signature/prompt.txt`. Each model gets one try and must reply with a single HTML file that works offline, using only what the browser has built in.
- People judge the entries without knowing which model made which. Every judge sees them in a different random order and gives each a score from 0 to 10. A model's score is the average over judges, shown to two decimals.
- Each entry runs in a sandboxed frame with no network and no access to the judging page, so a model can't load libraries or reach anything else.
- I keep a few reserve prompts private in `signature/reserve/`. If a model looks trained on the public prompt, I run the reserves, which is Willison's swap-the-animal check.

## The core
Two tracks are built:
- Code: a written task in Python, JavaScript or TypeScript with hidden tests. A try counts only if it passes every hidden test.
- Answer: a question with one exact answer: a number, a short text or a letter. Questions can include images. Some can't be answered from what's given, and for those the right answer is `UNKNOWN`. Every answer comes with a confidence from 0 to 100.

Two more are planned. The agent track is multi-step coding work in a sandboxed workspace, run through real harnesses (OpenCode, Pi and others) on local runtimes. It reports each setup as model, quantization, runtime and harness together, and counts the failures that silently break local agents: cut-off context, prompts re-read from scratch every turn, lost tool calls and loops. It starts with what fits a 16 GB Mac ([prototype plan](AGENT-TRACK.md)). The everyday track is writing and explaining, graded one rubric criterion at a time by a judge from a different model family, after checking that judge against my own grades (HealthBench's method).

## Splits
- `practice/` is public, for development and examples.
- `semi/` is semi-private. It may be sent to outside APIs (closed models), so I assume it has been seen. This follows ARC-AGI's semi-private set.
- `final/` is private. It only runs on machines I control (this Mac or my own cloud VMs) and is never published. On sealed splits the grader prints totals only.

When I write a new final, the old one becomes public practice, so the private set stays fresh. Each split's tasks are in `<split>/questions.json`, with images in `<split>/images/`.

## How a score is made
- Each task gets k tries (5 by default) with seeds 0 to k-1. A task's score is the share of tries that were right, and a track's score is the average over its tasks.
- The NoCap Score is the average of the track scores, out of 100, with a 95% confidence interval (±1.96 standard errors). Tasks from the same family can rise and fall together, so the standard error is clustered by family ([Miller 2024](https://arxiv.org/abs/2411.00640)).
- pass^k is the share of tasks a model got right on every try. It measures consistency ([tau-bench](https://arxiv.org/abs/2406.12045)).
- The cap rate is the share of answers that were wrong and given with 80% or more confidence. A missing confidence counts as full confidence. I also report the calibration error (10 bins) and the Brier score.
- Tokens, time and cost are reported per try, because a score means more next to what it cost ([ARC Prize](https://arcprize.org/arc-agi/2)).
- `compare` measures the difference between two models on the tasks they share, which cancels the noise they have in common. If the 95% interval crosses zero, it reports "too close to call".

Task counts matter. At a 50% score, 100 tasks give about ±9.8 points and 400 give about ±4.9. Sets of 60 tasks can't separate close models, so the final should grow past 200.

## Rules that keep it honest
1. Tests check behaviour, not implementation. They call the function the prompt names and check the types of the results, so an object that claims to equal everything can't pass. OpenAI stopped using SWE-bench Verified partly because its tests rejected correct fixes ([OpenAI](https://openai.com/index/why-we-no-longer-evaluate-swe-bench-verified/)).
2. Every task is proven before it counts. A code task's reference solution must pass its hidden tests three runs in a row, and an empty solution must fail. This is how Terminal-Bench uses oracle solutions and do-nothing agents, and how DeepSWE catches flaky tests ([Terminal-Bench](https://arxiv.org/abs/2601.11868), [DeepSWE](https://deepswe.datacurve.ai/blog/deepswe)). `check` runs this, and so does every run before it starts.
3. The model never sees the tests, and it can't fake a pass.
   - Model code runs in a macOS sandbox with no network, no writes outside its own temp folder, no access to my home folder, no launching other programs and a time limit.
   - The grader reads the tests and the solution into memory and deletes both files before any model code runs.
   - Results come back over a private channel tagged with a one-time code, so printed fakes and early exits don't count.
   - Code that reaches for the harness (frame inspection, patching built-ins and similar) fails and is listed for me to review.

   Terminal-Bench runs an agent that tries to cheat every task, and DeepSWE caught agents reading the real fix from git history. `test-runner.mjs` checks that faked results, early exits and reading the tests all fail here.
4. Someone other than the author checks every task (`checked_by`). Humanity's Last Exam shows why: keeping only questions that models fail also keeps wrong answer keys, and reviews found roughly 18 to 29% of its biology and chemistry keys were wrong ([HLE](https://arxiv.org/abs/2501.14249), [FutureHouse](https://www.futurehouse.org/research-announcements/hle-exam)).
5. Questions come in variants. An answer task can carry reworded versions with new numbers, and the tries rotate through them. GSM-Symbolic showed scores drop when only the numbers change ([GSM-Symbolic](https://arxiv.org/abs/2410.05229)).
6. Every task carries a canary string, so anyone training models can filter the bench out, as BIG-bench did. `filter.mjs` finds training text that is too close to a bench task. Hyperal's training data goes through it before every training run, and no model is ever trained or tuned on any of the bench.
7. The set is calibrated.
   - `audit` flags tasks that every model solves (no signal), tasks no model solves (recheck the key) and tasks that stronger models fail more often. In one study, up to 84% of the questions that last check flagged had real flaws ([item analysis](https://arxiv.org/abs/2511.16842)).
   - I keep the top score between 50 and 70%, as Aider Polyglot tuned its set for headroom ([Aider](https://aider.chat/2024/12/21/polyglot.html)).
8. Every model gets the same frozen prompts under a named harness version (`nocap-single-turn-1`). The thinking level and sampling settings are recorded, and each leaderboard row is a model plus a harness, because the harness alone can move a score by 5 to 15 points ([harness study](https://arxiv.org/abs/2607.22585)).
9. Only server errors are retried, never wrong answers.
10. Only runs I did myself go on the leaderboard. Self-reported scores are what made FrontierMath's o3 result hard to verify ([Epoch](https://epoch.ai/blog/openai-and-frontiermath)).
11. Every task records the date it was written. Results keep per-task scores, so a model can be rescored on only the tasks written after its release, which is LiveCodeBench's defence against contamination ([LiveCodeBench](https://arxiv.org/abs/2403.07974)).

## Writing tasks
Tasks are written by people (me and friends) or by a neutral model that isn't a base or teacher of any Hyperal model (such as gpt-oss-120b). A second person or model checks each one. Each task is one object in `questions.json`:

| Field | For | Meaning |
|---|---|---|
| `id`, `title`, `prompt` | all | a unique id, a short title, and the task as the model sees it |
| `track` | all | `code` or `answer` |
| `family` | all | tasks from one source or template share a family |
| `created`, `author`, `checked_by`, `source` | all | the date (YYYY-MM-DD), who wrote it, who checked it, and where it came from (with its license) |
| `canary` | all | the exact canary string from `bench.mjs` |
| `language`, `test`, `reference` | code | `python`, `javascript` or `typescript`; the hidden tests; a solution that passes them |
| `timeoutMs` | code | optional; 10,000 by default |
| `answer`, `match` | answer | the key, and `text`, `number` or `choice`; `null` means the right answer is `UNKNOWN` |
| `accept`, `tolerance`, `images`, `variants` | answer | other accepted texts, the allowed numeric error, image files, and `[{prompt, answer}]` rewordings |

The tests follow `runner.mjs`. Python tests are top-level `def test_<name>():` functions with no arguments that use `assert`. JavaScript and TypeScript tests call `test(name, fn)` and throw on failure. Tests should only call what the prompt names, and they should check result types and values.

## Running it
It needs macOS (the runner's sandbox is `sandbox-exec`), Node 24.2 or newer, and Python 3 for Python tasks. From the repository root:

```bash
node bench.mjs check practice
NOCAP_MAX_GB=70 node bench.mjs run final --model hyperal-spark-1.0:131b --think high
node bench.mjs run semi --api openai --url https://example.com/v1 --key-env SOME_API_KEY --model some-model --price-in 3 --price-out 15
node bench.mjs compare results/final/a.json results/final/b.json
node bench.mjs audit final
node bench.mjs report
NOCAP_MAX_GB=70 node bench.mjs signature --model hyperal-spark-1.0:131b
node bench.mjs gallery
node bench.mjs reveal
```

`run` saves a summary in `results/<split>/` (scores by task id, no task text) and every reply in `runs/<split>/`, which is never published. `report` rebuilds `LEADERBOARD.md`. For the signature test, `gallery` builds the judging page and judges put their score files in the entry folder's `scores/`. Ollama runs load one model at a time and refuse anything over 11 GB, the safe limit on my 16 GB Mac (`NOCAP_MAX_GB` changes it). `node --test` runs the checks: the bench against a fake model server, and the runner against code that tries to cheat or escape.

## Status (5 Dec 2026)
The grader, the statistics, the signature gallery, the sandboxed runner, the training filter and their tests are built, and `node --test` passes all 24 checks. No tasks are written yet, and neither is the signature prompt. The agent and everyday tracks are still plans.

## How I built it
I designed the bench, its rules and its scoring from the research cited above. Claude Code, Anthropic's coding agent, wrote most of the code under my direction. It doesn't write tasks, and it never sees the sealed ones.

## License
The code is under the Apache 2.0 license ([`LICENSE`](LICENSE)).
