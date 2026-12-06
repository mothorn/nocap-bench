# NoCap Bench leaderboard

Built by `node bench.mjs report` on 2026-12-06. Scores are out of 100, shown with their 95% confidence intervals, so two rows whose intervals overlap may be a tie (`compare` settles it). Every run here is one I ran myself. [How the bench works](README.md).

## Agent track (practice)

A model, a runtime and a harness together, each run on this Mac with a 2-try pass^k and the failures the measuring proxy counted over all 20 runs of a row. A run is hit by the context limit when the runtime cut a request short without telling the harness (a cut-off) or refused one as too long. A reread is a request that made the runtime read a long prompt again from the start, and an unfinished reply was still being generated when the run ended. [How the agent track works](AGENT-TRACK.md).

| Model | Harness | Runtime | Context | Score | pass^k | Minutes per task | Time limits | Runs hit by the context limit | Cut-offs | Refused as too long | Rereads | Prefix changes | Tool calls as text | Repeated tool calls | Unfinished | Requests | Date |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| qwen3.5:9b-q4_K_M | pi 1.8.0 | Ollama 0.40.18 | 32768 | **40.0** ± 32.0 | 40.0 | 7.9 | 8/20 | 0/20 | 0 | 0 | 0 | 0 | 0 | 0 | 8 | 241 | 2026-12-06 |
| qwen3.5:9b-q4_K_M | opencode 2.4.5 | Ollama 0.40.18 | 32768 | **40.0** ± 32.0 | 40.0 | 9.8 | 7/20 | 0/20 | 0 | 0 | 1 | 0 | 0 | 0 | 10 | 219 | 2026-12-06 |
| gemma4:12b-it-q4_K_M | pi 1.8.0 | Ollama 0.40.18 | 32768 | **35.0** ± 25.5 | 20.0 | 9.9 | 6/20 | 0/20 | 0 | 0 | 4 | 0 | 0 | 3 | 7 | 130 | 2026-12-06 |
| qwen3.5:9b-q4_K_M | pi 1.8.0 | Ollama 0.40.18 | default (4096) | **30.0** ± 26.1 | 20.0 | 1.3 | 0/20 | 16/20 | 17 | 0 | 3 | 0 | 0 | 0 | 0 | 63 | 2026-12-06 |
| gemma4:12b-it-q4_K_M | opencode 2.4.5 | Ollama 0.40.18 | 32768 | **30.0** ± 26.1 | 20.0 | 12.0 | 11/20 | 0/20 | 0 | 0 | 0 | 0 | 0 | 2 | 11 | 113 | 2026-12-06 |
| gemma4:12b-it-q4_K_M | pi 1.8.0 | Ollama 0.40.18 | default (4096) | **10.0** ± 19.6 | 10.0 | 1.6 | 0/20 | 17/20 | 17 | 0 | 0 | 0 | 0 | 0 | 0 | 63 | 2026-12-06 |
| gemma4:12b-it-q4_K_M | opencode 2.4.5 | Ollama 0.40.18 | default (4096) | **0.0** ± 0.0 | 0.0 | 0.4 | 0/20 | 20/20 | 0 | 20 | 0 | 0 | 0 | 0 | 0 | 20 | 2026-12-06 |
| qwen3.5:9b-q4_K_M | opencode 2.4.5 | Ollama 0.40.18 | default (4096) | **0.0** ± 0.0 | 0.0 | 1.8 | 0/20 | 20/20 | 12 | 20 | 0 | 0 | 0 | 0 | 0 | 20 | 2026-12-06 |
