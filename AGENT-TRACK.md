# NoCap Bench agent track (6 Dec 2026)

The agent track asks which local setup actually works for coding agents on an ordinary Mac. A setup is a model, a quantization, a runtime and a harness together. The prototype runs on my Mac mini (M2 Pro, 16 GB) at no cost, and it was built to show one result clearly: the same model with the same harness, run once with Ollama's default context and once with a 32K context.

## Status
All three milestones are done. I checked the unknowns, ran a first end-to-end result, and then ran all 160 practice tries: two models, two harnesses and two context sizes, with two tries on each of ten tasks. The batch ran from 11:45 PM Pacific on 4 Dec to 12:04 AM on 6 Dec 2026, including the restarts described below, and every number in the results was rebuilt from the proxy logs.

## How a run works
`node bench.mjs agent practice --model <model> --harness opencode|pi --ctx 4k|32k --k 2` gives every practice task two tries. For each try it reloads the model, so no try starts with another try's prompt in the server's cache. It copies the task's starting file into an empty workspace, starts the harness headless inside a sandbox with the task text as its prompt, and sends all of the harness's model traffic through a measuring proxy. When the harness exits, or after 15 minutes, it kills every process still working in the workspace, copies out the solution file and grades it with the hidden tests in `runner.mjs`'s own sandbox. The tests never enter the workspace, which is how Terminal-Bench keeps agents from reading them.

| Piece | File | What it does |
|---|---|---|
| Tasks | `import-exercism.mjs`, `practice/agent.json` | Ten Exercism Python exercises, picked by a fixed rule at a pinned commit (below). |
| Sandbox | `agent.mjs` | A `sandbox-exec` profile: the harness can write only inside its workspace, `HOME` is an empty temp folder, and the network reaches only the proxy's port on 127.0.0.1. |
| Harnesses | `agent.mjs` | OpenCode 2.4.5 and Pi 1.8.0, installed from their official npm packages at pinned versions in `tools/` (not published), each set up for Docker Model Runner through the proxy. A run refuses to start if the installed version differs. |
| Proxy | `proxy.mjs` | Passes every request and reply through unchanged and logs one line per request. It refuses every Docker Model Runner endpoint a harness doesn't need (such as pulling, deleting or unloading models, or changing a model's context) and any model other than the one under test. |
| Results | `bench.mjs` | An `agent` track: one result file per setup, with the score, pass^k, the 95% interval and the proxy's counts. `recount` checks every number against the saved logs, and `report` adds an agent table to `LEADERBOARD.md`. |

## Tasks
I didn't write these tasks. They are Exercism's Python practice exercises, written by Exercism's contributors and released under the MIT license, taken from commit `de643bb` of `exercism/python`. `import-exercism.mjs` keeps the active exercises of difficulty 2 to 5 that have one solution file, one test file and one example solution, whose tests import only `unittest` and the solution, and whose starting code fails the tests. It sorts them by a fixed hash of their names and takes the first ten: dot-dsl, forth, tree-building, circular-buffer, prime-factors, roman-numerals, binary-search-tree, scale-generator, bowling and wordy. One exercise, markdown, was skipped by the last rule, since it is a refactoring exercise whose starting code already passes. Each task keeps its authors, its source link at that commit and its license, and Exercism's license notice is in `practice/LICENSE-exercism`.

The only change to the tests is mechanical. Each unittest method gets a top-level wrapper so `runner.mjs` can run it, and no assertion changes. `check` proves every task the same way as the rest of the bench: the example solution passes three runs in a row, and the untouched starting code fails. The exercises are public, so they are practice only.

## What I checked first
Five unknowns could have changed the design, so I checked them before building anything.

OpenCode reads its providers from `opencode.json`, where Ollama's address points at the proxy, and it finds models through Ollama's own `/api/tags` and `/api/show`. Its headless `run` command starts a server on a random port, which my sandbox blocks, so the bench starts `opencode serve` on a known local port behind a one-time password (newer versions require one) and points `opencode run --server` at it. The npm package's install script didn't run under npm 12, so the bench calls the binary that ships inside the package. Pi reads `~/.pi/agent/models.json` and runs headless with `--mode json --no-session`. OpenCode's first request is about 4,950 tokens, with 12 tools, and Pi's is about 1,670 tokens, with 4 tools (read, bash, edit and write).

`sandbox-exec` can allow network traffic to single ports on localhost and nothing else, and it can also block DNS and the Keychain. The tests in `test-agent.mjs` try twelve escapes from inside the sandbox: listing and reading my home folder, reading `~/.ssh`, writing to my home folder, the repository and `/tmp`, reaching the internet by name and by address, looking up a name, calling Ollama directly, listening on a new port, and reading a Keychain item. Each one fails, while writing in the workspace, running programs and calling the proxy still work.

Memory was where the plan changed (next section). Ollama 0.40.18 runs safetensors models on its MLX engine and GGUF models on llama.cpp. Gemma 4 12B in MLX needs 7.65 GB for its weights and reached about 10 GB at 6,500 tokens of context, and a full 32K context would add 3.6 GB of cache to a 4.3 GB working buffer, which is over my 11 GB limit. The 4-bit GGUF build (`gemma4:12b-it-q4_K_M`) measured 9.2 GB loaded at 32K: 8.0 GB of weights (with its image encoder and draft model), about 0.5 GB of cache (Ollama stores it at 8 bits) and the rest in buffers. Qwen 3.5 9B's 4-bit GGUF measured 7.7 GB loaded at the default context, counting its whole weights file, and 7.0 GB at 32K. A run refuses to start if a model is over the limit.

OpenCode peaked at 365 MB and Pi at 99 MB, so either harness fits beside a 9 GB model on a 16 GB Mac. This Mac was already using 7 to 11 GB of swap for other apps, so every try records swap at its start and end.

The last unknown was the tasks' license. Exercism's Python track is MIT-licensed, so its exercises can be reused as long as their authors and license travel with them.

## What changed in the plan
Ollama's MLX engine ignores `num_ctx`. With `num_ctx` set to 4,096, Gemma 4 12B on MLX still found a code word placed 7,800 tokens back, because Ollama started the runner with the model's full 262,144-token window while `/api/ps` reported 4,096. On MLX there is no 4K cut to measure. The llama.cpp engine does enforce the limit, in two ways a harness can't see unless it reads the error. A single message longer than the context gets HTTP 400. In a longer conversation, Ollama drops the oldest turns and answers normally: in my test, a 1,500-word conversation at the default shrank to 57 prompt tokens, and the model replied that it saw no code word.

So the runs use the 4-bit GGUF builds, Gemma 4 12B and Qwen 3.5 9B, with Ollama's default context (4,096 tokens for GGUF models on this Mac, read from the runner's own command line) against `num_ctx` 32,768. MLX against GGUF becomes its own comparison later. The OpenAI-style endpoint both harnesses use can't set `num_ctx`, so the 32K setting is the same weights under a second Ollama name (`<model>-nocap32k`) made with that parameter. The harness configuration is identical in both settings, and only the runtime's context changes.

Five smaller findings changed the code. First, Ollama's llama.cpp server keeps old prompts in memory, up to 8 GiB by default: after one 6,600-token task it held 2.6 GB of saved prompt states on top of the model. macOS can swap that memory out, so the 11 GB limit applies to the model as loaded, and a try stops early only if macOS reports critical memory pressure or the disk that holds swap gets low. Reloading the model before each try also empties that cache. Second, when a try was stopped, the model kept generating for a request nobody was waiting for, so the proxy now cancels the request upstream and logs the partial reply as unfinished. Third, OpenCode's server opens its port before it has listed Ollama's models, and a run that connects too early fails at once with "Model unavailable", so the adapter retries that one error, which happens before any request reaches the model. Fourth, Ollama sometimes reads a model's weights into memory instead of mapping them from disk, and its log gives an expected partial GPU offload as the reason, although for Qwen `/api/ps` still reported the whole model on the GPU. It did this on every 32K load of Qwen 3.5 9B and on two loads of Gemma's 32K model. The memory check added the weights file on top of a footprint that already held it, read 13.6 and 17.7 GB, and stopped four setups, two of them before their first try. It now adds the file only when the runner maps it, a test covers that, and the stopped setups resumed from their saved tries. Fifth, Ollama's renderer for Qwen 3.5 keeps the model's earlier reasoning in the prompt while it is calling tools and drops it once a new user message arrives (in my test, 535 prompt tokens with the reasoning and 314 without, then 333 either way after a user message). So a prompt can shrink while the conversation grows, and the cut-off rule counted that once, on a 13,295-token prompt in a 32,768-token context where nothing could overflow. A shrink now counts only if the text added since the previous request could have filled the context, and a test covers both cases.

One finding froze my Mac. In a try with Qwen 3.5 9B and OpenCode at 32K, the agent tested its own Forth interpreter three times with `python3 -c`, and the code looped while taking more and more memory. Two of those tool calls set 10- and 15-second time limits, and OpenCode moved on when they ran out, but the Python processes kept running, through the end of the try at its 15-minute limit and after it. Seven minutes later memory and swap ran out, and macOS restarted after a kernel panic (a watchdog timeout, at 11:41 AM Pacific on 5 Dec 2026). The panic report lists the three processes at 35, 53 and 64 GB, and their start times match the three tool calls within two seconds. Killing the harness's process group wasn't enough, because OpenCode ran the commands outside it. The bench now kills every process working in the try's folder when the harness ends, and any process the harness has abandoned within 10 seconds, and a test checks both. A try that this Mac stops for memory says nothing about the setup, so it's set aside and run again, and a new one unloads the model and ends the run so that the tries after it aren't stopped the same way. The tries stopped after the runaway processes, and the try that started them, were run again.

## Moving to Docker Model Runner (10 Dec 2026)
On 10 Dec 2026 I replaced Ollama with Docker Model Runner on my Mac, and the agent track moved with it. The results below ran on Ollama 0.40.18 and stay as they are. New runs record Docker Model Runner's version as their runtime.

Docker Model Runner serves GGUF models through llama.cpp's server, with an OpenAI-style API under `/engines/v1`. Both harnesses now reach it through the proxy as an ordinary OpenAI-compatible provider, using the name Docker Model Runner stores for the model (for example `huggingface.co/unsloth/qwen3.5-9b-gguf:Q4_K_M`). OpenCode used to read the model's context window from Ollama's model details, and now it isn't given one. The harness setup is still the same at every context size.

Docker Model Runner has no safe default context. With none set, it loads a GGUF model at its full trained context, 262,144 tokens for Qwen 3.5 9B, and that ran my Mac's GPU out of memory. So the bench sets the context through Docker Model Runner's configure call before a model's first request, and `--ctx default` is gone. `--ctx 4k` gives 4,096 tokens, the same number as Ollama's default on this Mac, so the comparison above can be rerun as 4K against 32K. One difference will show up in the counts: when a prompt doesn't fit, llama.cpp's server refuses it with HTTP 400 instead of dropping old turns, so on Docker Model Runner those requests count as refused as too long rather than as cut-offs.

Three smaller things changed in the code. Docker Model Runner's model list reports the trained context (262,144) even for a model running at 16,384, so the bench reads the real context from the server's command line, as it did with Ollama. Its llama-server reads the weights into memory instead of mapping them from disk: Qwen 3.5 9B at 16K had an 8.2 GB footprint for 6.6 GB of model files. So the memory check now adds the weights file only when `lsof` shows the server has it mapped. Docker also brings Unix sockets, including its own API socket, so the sandbox tests now try to connect to one the test makes and to Docker's, and both attempts fail.

## How a setup is scored
A try is right only if every hidden test passes. A task's score is the share of its tries that were right, and a setup's score is the average over tasks, out of 100, with a 95% confidence interval and pass^k computed the same way as the rest of the bench ([how NoCap scores](README.md#how-a-model-is-scored)). Each Exercism exercise is its own family. The proxy's counts below don't change the score. They explain it: a setup that scores zero because its context was cut is a different finding from one that scores zero because the model couldn't solve the task.

## What the proxy counts
| Count | Meaning |
|---|---|
| Cut-offs | Requests the server cut without telling the harness: the prompt plus the reply filled the context, the prompt shrank although the conversation only grew and the added text could have filled the context, or the prompt has fewer tokens than an eighth of the request's characters. |
| Refused as too long | Requests the server rejected because the prompt didn't fit. After five in a row a try stops, since the harness can't make progress; the score is the same, and only the wait is cut. |
| Prefix changes | Requests that don't start with everything the previous request sent, so the server's prompt cache can't be reused. |
| Rereads | Requests after the first where the server evaluated most of a long prompt again, from the cached-token count it reports. |
| Tool calls as text | Tool calls written into the reply text instead of the tool-call field, so the harness never runs them. |
| Repeated tool calls | A tool call identical, in name and arguments, to the previous one. |
| Unfinished | Replies still being generated when the harness stopped or was stopped. |

A conversation is the requests that share their first two messages, so side requests such as OpenCode's title generation don't count against the main one. Every result also records the time per request, the harness's peak memory, the model server's peak memory, swap, and how many processes the agent left running. `node bench.mjs recount` recomputes every count from the saved logs, regrades every saved solution and lists any number that doesn't match.

## Results
Scores are out of 100, with 95% intervals, over ten tasks with two tries each. The full table, with every count, is in [LEADERBOARD.md](LEADERBOARD.md).

| Model | Harness | Ollama's default context (4,096 tokens) | 32K context |
|---|---|---|---|
| Gemma 4 12B | OpenCode | 0.0 | 30.0 ± 26.1 |
| Gemma 4 12B | Pi | 10.0 ± 19.6 | 35.0 ± 25.5 |
| Qwen 3.5 9B | OpenCode | 0.0 | 40.0 ± 32.0 |
| Qwen 3.5 9B | Pi | 30.0 ± 26.1 | 40.0 ± 32.0 |

With the same model and the same harness, changing only the runtime's context raised every setup, by 10 to 40 points.

At the default, the context broke the two harnesses in different ways. OpenCode's first real request is about 4,950 tokens, so Ollama refused it with HTTP 400 on all 40 tries, and OpenCode quit without changing the solution file. With Qwen, 12 of OpenCode's title requests also ran out of room, because Qwen spent the rest of the 4,096 tokens thinking before it wrote a title. Pi's first request is about 1,670 tokens, so Pi did start, but 33 of its 40 tries were cut. In 32 of them, the prompt plus the model's reply reached 4,096 tokens and Ollama ended the reply without an error. That cut reply was the try's last request each time, so Pi stopped there. In the other, Ollama silently dropped the oldest turns of the conversation. No Pi try at the default reached the time limit, and a task took 1.3 to 1.6 minutes on average. Qwen with Pi still solved the same four tasks it solved at 32K, but less reliably: both tries were right on 2 tasks at the default and on all 4 at 32K.

At 32K, no request was cut or refused in any of the 80 tries, and the limit became time instead: 32 of the 80 tries used up the 15 minutes, and a task took 7.9 to 12.0 minutes on average. No setup solved dot-dsl, forth, tree-building or scale-generator. Neither harness wrote a tool call as text or changed the start of its prompt, and only 8 of 869 requests made Ollama read a long prompt again.

The intervals are wide, because ten tasks with two tries each is a small sample. The OpenCode results are clear anyway: every try at the default was refused before the model could work, and both 32K intervals stay above zero. Pi's gains point the same way but fall within the noise, and so does every difference between the two models.

Running at 32K on a 16 GB Mac had a cost. With Gemma at 32K, Ollama's model runner grew to about 15 GB with its saved prompts, and swap passed 14 GB. Twenty-two tries were set aside and run again under the rule above, and all but one came from Qwen with OpenCode at 32K, the last setup to run. Ollama read Qwen's weights into memory on every 32K load instead of mapping them from disk, which leaves macOS less room. One of the 22 was the try that started the runaway processes, fourteen were stopped as soon as they started while those processes were filling the disk with swap, and seven were stopped partway. A rerun matters only where the stopped try and its rerun could have ended differently. Two tries had already passed when they were stopped, and both passed again. Two hadn't passed yet and passed on their rerun, both in Qwen with OpenCode at 32K, so its 40.0 would have been 30.0 if those two reruns had failed instead.

I checked the numbers in two ways. `recount` rebuilt every count from the proxy logs and reran the hidden tests on every saved solution, and all 160 tries match. I compared seven tries, request by request, with Ollama's own log, and they had the same requests, the same refusals and the same token totals (Ollama's count is one lower each time, because it doesn't store the last token), with the runner's context at 4,096 or 32,768 as set. Checking also caught two mistakes of mine, both fixed before the numbers above. A reply still streaming when a try ended was logged after the try's counts were saved, so 18 tries were one short on unfinished replies, and the cut-off rule counted the Qwen prompt described above. Neither changed a score.

## Next
- The four setups again on Docker Model Runner, at 4K and 32K, to compare the two runtimes.
- MLX against GGUF on the same models, and llama.cpp's own server and mlx-lm as runtimes.
- More harnesses (Hermes Agent, OpenClaw, Asterow Workbench) and more tasks, including JavaScript.
- More tries per task, so smaller differences, like Pi's gains at 32K, can be told apart from noise.
- The Mac Studio and volunteer machines for bigger setups.
- A small Asterow model fine-tuned on the failures this track finds.

## Risks
- Harnesses and runtimes change every week, so every result records exact versions.
- This Mac is shared with my everyday apps, so times depend on how much memory they use. Each try records swap, and scores matter more than times.
- Two tries per task give wide intervals. The prototype is meant to show the size of an effect, not to rank close setups.

## How I built it
I designed this track and chose its setups. Claude Code, Anthropic's coding agent, wrote the code under my direction. It didn't write any tasks.
