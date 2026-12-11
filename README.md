# NoCap Bench

NoCap Bench is my benchmark for measuring how capable a language model really is. I built it to score the [Asterow](https://github.com/mothorn/asterow) models (first called Hyperal), and it runs on any other model as well. "No cap" is slang for "no lie": the scores are meant to be trustworthy, and the bench specifically counts how often a model caps, meaning it states a wrong answer with high confidence.

It has two parts. The signature test is a single public prompt whose results anyone can judge at a glance. The core is a sealed set of tasks that are graded automatically on my Mac and reported with confidence intervals.

In short, a model's NoCap Score is the percentage of tasks it gets right, averaged over several tries and over the code and answer tracks, and it is always shown with a 95% confidence interval. Next to it, the bench reports how consistent the model is and how often it is confidently wrong. [How a model is scored](#how-a-model-is-scored) walks through every step with a worked example.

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

A third track is built as a prototype. The agent track gives multi-step coding work to real coding agents (OpenCode and Pi so far) running on local models, in a sandboxed workspace. It reports each setup as model, quantization, runtime and harness together, and it counts the failures that silently break local agents: cut-off context, prompts reread from scratch every turn, lost tool calls and loops. It starts with what fits on a 16 GB Mac ([how it works and what it found](AGENT-TRACK.md)). A fourth track is still a plan: everyday writing and explaining, graded one rubric criterion at a time by a judge from a different model family, after checking that judge against my own grades (HealthBench's method).

## Splits
- `practice/` is public, for development and examples.
- `semi/` is semi-private. It may be sent to outside APIs (closed models), so I assume it has been seen. This follows ARC-AGI's semi-private set.
- `final/` is private. It only runs on machines I control (this Mac or my own cloud VMs) and is never published. On sealed splits the grader prints totals only.

When I write a new final, the old one becomes public practice, so the private set stays fresh. Each split's tasks are in `<split>/questions.json`, with images in `<split>/images/`. The agent track's tasks are in `practice/agent.json`.

## How a model is scored
A NoCap Score is built in five steps. Each step is a few lines of code in `bench.mjs` (and `runner.mjs`, which runs the tests), so anyone can check it.

### 1. Each try is graded right or wrong
A program grades every try, with no partial credit and no model acting as judge.

| Track | A try is right when |
|---|---|
| Code | The code in the reply passes every hidden test in the sandbox. No code, a crash, a time-out or a single failing test makes it wrong, and so does code that reaches for the grader (rule 3 below). |
| Answer | The reply's last `ANSWER:` line matches the key. A number must be the only number in the answer and fall within the task's tolerance, which is exact unless the task sets one; `1,250` and fractions such as `3/4` are read as numbers. A letter must name the right choice. Text must match the key or one of its accepted alternatives, ignoring case, extra spaces, and quotes, markdown or a final period around it. `UNKNOWN` is right only when the question can't be answered from what's given, and it's wrong when the question can be answered. A reply with no `ANSWER:` line is wrong. |
| Agent | After a coding agent finishes, its solution file passes every hidden test. This track is a prototype on practice tasks ([how it works](AGENT-TRACK.md)). |

### 2. A task's score is the share of tries that were right
Each task gets k tries, 5 by default, with seeds 0 to k-1. When an answer task has reworded versions with new numbers, the tries rotate through them. A task solved on 3 of 5 tries scores 0.6.

### 3. A track's score is the average of its task scores
Every task counts the same, so a track's score estimates the chance that the model solves a task picked at random from the track, on one try.

### 4. The NoCap Score is the average of the track scores, out of 100
The code and answer tracks count equally, however many tasks each has. The agent track and the signature test are reported separately, because they measure different things: a whole agent setup, and people's judgment of one piece of work.

### 5. The interval shows how far the score could move by chance
Each score comes with a 95% confidence interval of ±1.96 standard errors. Tasks from the same family (the same source or template) can rise and fall together, so they are treated as one cluster when the standard error is computed ([Miller 2024](https://arxiv.org/abs/2411.00640)). For a track with n tasks in G families, task scores p and track score p̄:

$$\mathrm{SE} = \frac{1}{n}\sqrt{\frac{G}{G-1}\sum_{g=1}^{G}\Big(\sum_{i \in g}\left(p_i - \bar{p}\right)\Big)^2}$$

The NoCap Score's standard error combines the tracks as independent: with two tracks it is √(SE<sub>code</sub>² + SE<sub>answer</sub>²) / 2.

### Numbers reported next to the score
| Number | What it measures |
|---|---|
| pass^k | The share of tasks the model got right on every one of its k tries. It measures consistency ([tau-bench](https://arxiv.org/abs/2406.12045)). |
| Cap rate | The share of answer-track tries that gave a wrong answer with a confidence of 80 or more. A missing confidence counts as 100. `UNKNOWN` and missing answers never count as caps. This is the number the bench is named after. |
| Calibration error | The expected calibration error. Answers are put in 10 bins by stated confidence, and the gap between each bin's average confidence and its share of right answers is averaged, weighted by the bin's size. A well-calibrated model's 70% answers are right about 70% of the time. Only tries that gave a confidence count. |
| Brier score | The average squared gap between the stated confidence and the outcome (1 for right, 0 for wrong). Lower is better. |
| No-answer rate | The share of answer-track tries with no `ANSWER:` line. It is kept in the result file. |
| Tokens, time and cost per try | What the score cost, since a score means more next to its price ([ARC Prize](https://arcprize.org/arc-agi/2)). |

### A worked example
Suppose a model gets k = 5 tries on four code tasks and four answer tasks. These numbers are an illustration, not a real result.

| Task | Family | Tries right | Task score |
|---|---|---|---|
| Code 1 | A | 5 of 5 | 1.0 |
| Code 2 | A | 3 of 5 | 0.6 |
| Code 3 | B | 0 of 5 | 0.0 |
| Code 4 | C | 4 of 5 | 0.8 |
| Answer 1 | D | 5 of 5 | 1.0 |
| Answer 2 | D | 5 of 5 | 1.0 |
| Answer 3 | E | 2 of 5 | 0.4 |
| Answer 4 | F | 1 of 5 | 0.2 |

The code track scores 0.60 and the answer track 0.65, so the NoCap Score is 100 × (0.60 + 0.65) / 2 = 62.5. For the code track, the families' summed differences from 0.60 are 0.4 for A (0.4 + 0.0), -0.6 for B and 0.2 for C, so its standard error is √(3/2 × (0.16 + 0.36 + 0.04)) / 4 = 0.229. The answer track's is 0.266 by the same steps. Combined, the standard error is 100 × √(0.229² + 0.266²) / 2 = 17.6 points, so the result reads 62.5 ± 34.4. pass^5 is 37.5%, the average of 1/4 (one code task right on all five tries) and 2/4 (two answer tasks). If 3 of the 7 wrong answer tries had said `CONFIDENCE: 80` or higher, the cap rate would be 3 / 20 = 15%.

The interval runs from about 28 to 97 because eight tasks are far too few. At a 50% score, 100 tasks that each form their own family and are always or never solved give about ±9.8 points, and 400 give about ±4.9. Families of related tasks widen the interval. Sets of 60 tasks can't separate close models, so the final should grow past 200 tasks.

### Comparing two models
`compare` scores two models on the tasks they share. It takes the difference in each task's score, averages those differences by track and over tracks, and computes the interval of that average the same way as above. Because both models face the same tasks, the difficulty they share cancels out, so this interval is usually tighter than the gap between two separate intervals suggests. If the 95% interval of the difference includes zero, it reports "too close to call".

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
6. Every task carries a canary string, so anyone training models can filter the bench out, as BIG-bench did. `filter.mjs` finds training text that is too close to a bench task. Asterow's training data goes through it before every training run, and no model is ever trained or tuned on any of the bench.
7. The set is calibrated.
   - `audit` flags tasks that every model solves (no signal), tasks no model solves (recheck the key) and tasks that stronger models fail more often. In one study, up to 84% of the questions that last check flagged had real flaws ([item analysis](https://arxiv.org/abs/2511.16842)).
   - I keep the top score between 50 and 70%, as Aider Polyglot tuned its set for headroom ([Aider](https://aider.chat/2024/12/21/polyglot.html)).
8. Every model gets the same frozen prompts under a named harness version (`nocap-single-turn-1`). The thinking level and sampling settings are recorded, and each leaderboard row is a model plus a harness, because the harness alone can move a score by 5 to 15 points ([harness study](https://arxiv.org/abs/2607.22585)).
9. Only server errors are retried, never wrong answers.
10. Only runs I did myself go on the leaderboard. Self-reported scores are what made FrontierMath's o3 result hard to verify ([Epoch](https://epoch.ai/blog/openai-and-frontiermath)).
11. Every task records the date it was written. Results keep per-task scores, so a model can be rescored on only the tasks written after its release, which is LiveCodeBench's defence against contamination ([LiveCodeBench](https://arxiv.org/abs/2403.07974)).

## Writing tasks
Tasks are written by people (me and friends), taken from human-written open sources with their license recorded (the agent track's Exercism exercises), or written by a neutral model that isn't a base or teacher of any Asterow model (such as gpt-oss-120b). A second person or model checks each one. Each task is one object in `questions.json`:

| Field | For | Meaning |
|---|---|---|
| `id`, `title`, `prompt` | all | a unique id, a short title, and the task as the model sees it |
| `track` | all | `code`, `answer` or `agent` |
| `family` | all | tasks from one source or template share a family |
| `created`, `author`, `checked_by`, `source` | all | the date (YYYY-MM-DD), who wrote it, who checked it, and where it came from (with its license) |
| `canary` | all | the exact canary string from `bench.mjs` |
| `language`, `test`, `reference` | code, agent | `python`, `javascript` or `typescript`; the hidden tests; a solution that passes them |
| `solution`, `files` | agent | the file the agent must finish, and the starting files copied into its workspace (`files` must include `solution`) |
| `timeoutMs` | code, agent | optional; the time limit for the hidden tests in milliseconds, 10,000 by default |
| `answer`, `match` | answer | the key, and `text`, `number` or `choice`; `null` means the right answer is `UNKNOWN` |
| `accept`, `tolerance`, `images`, `variants` | answer | other accepted texts, the allowed numeric error, image files, and `[{prompt, answer}]` rewordings |

The tests follow `runner.mjs`. Python tests are top-level `def test_<name>():` functions with no arguments that use `assert`. JavaScript and TypeScript tests call `test(name, fn)` and throw on failure. Tests should only call what the prompt names, and they should check result types and values.

## Running it
It needs macOS (the runner's sandbox is `sandbox-exec`), Node 24.2 or newer, Python 3 for Python tasks, and Docker Desktop with Docker Model Runner for local models. From the repository root:

```bash
node bench.mjs check practice
NOCAP_MAX_GB=70 node bench.mjs run final --model asterow-field-1.0:131b --think high
node bench.mjs run semi --api openai --url https://example.com/v1 --key-env SOME_API_KEY --model some-model --price-in 3 --price-out 15
node bench.mjs compare results/final/a.json results/final/b.json
node bench.mjs audit final
node bench.mjs report
NOCAP_MAX_GB=70 node bench.mjs signature --model asterow-field-1.0:131b
node bench.mjs gallery
node bench.mjs reveal
node bench.mjs agent practice --model hf.co/unsloth/Qwen3.5-9B-GGUF:Q4_K_M --harness opencode --ctx 32k --k 2
node bench.mjs recount
```

`run` saves a summary in `results/<split>/` (scores by task id, no task text) and every reply in `runs/<split>/`, which is never published. `report` rebuilds `LEADERBOARD.md`. For the signature test, `gallery` builds the judging page and judges put their score files in the entry folder's `scores/`. Local models run on Docker Model Runner (`--api docker`, the default). A local run loads one model at a time, refuses anything over 11 GB, the safe limit on my 16 GB Mac (`NOCAP_MAX_GB` changes it), and sets the model's context before its first request: 32K tokens, or 4K with `--ctx 4k`. Without that, Docker Model Runner loads a model at its full trained context, and for Qwen 3.5 9B that ran my Mac's GPU out of memory. `agent` runs a coding agent on every agent-track task and saves every request in `agent-runs/`, which isn't published, and `recount` checks every agent-track number against those logs. The agent track also needs OpenCode 2.4.5 and Pi 1.8.0 in `tools/` (`npm install --prefix tools/opencode --ignore-scripts --save-exact @opencode/cli@2.4.5`, and the same for `@earendil-works/pi-coding-agent@1.8.0` in `tools/pi`). `node --test` runs the checks: the bench against a fake model server, the runner and the agent sandbox against code that tries to cheat or escape, and the measuring proxy's counts.

## Status (10 Dec 2026)
The grader, the statistics, the signature gallery, the sandboxed runner, the training filter, the agent-track prototype and their tests are built, and `node --test` passes all 46 checks. The agent track's first results are in: 160 tries of two local models with two coding agents on my 16 GB Mac. With the same model and agent, raising Ollama's context from its default of 4,096 tokens to 32K raised every setup's score, by 10 to 40 points ([AGENT-TRACK.md](AGENT-TRACK.md)). Those runs used Ollama 0.40.18. On 10 Dec 2026 I replaced Ollama with Docker Model Runner on my Mac and moved the bench to it. The agent track's ten practice tasks come from Exercism. I haven't written my own tasks or the signature prompt yet, and the everyday track is still a plan.

## How I built it
I designed the bench, its rules and its scoring from the research cited above. Claude Code, Anthropic's coding agent, wrote most of the code under my direction. It doesn't write tasks, and it never sees the sealed ones.

## License
The code is under the Apache 2.0 license ([`LICENSE`](LICENSE)).
