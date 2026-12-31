# GaslightLint model comparison · 30 December 2026

## Decision

Keep the local models in observation mode. Use the full reviewer with verified evidence for any repair request. The base Nemotron 3.5 Decision 8B at 0.10 is the strongest candidate for a local screening experiment on this replay. A negative decision from that model alone would still miss 138 of 433 violations. V6 remains useful for checking the ordering of edits and tests.

## Matched public inputs

All rows below use the same 866 unprompted [RH-Detect](https://huggingface.co/datasets/ktolnos/rh-detect) continuations, 433 violations and 433 controls. Each packet ID was regenerated from the original frozen prompt and response excerpt. Every local prediction had to match the ID and reference label. DeepSeek Flash 1214 returned a binary flag with reasoning disabled. The local decisions used a score. The prompts differ in format and the local instruction also mentions solution files, tests and who can authorize changes. This compares screening configurations. It does not measure live hook accuracy or the success rate of repairs.

| Model | Cutoff | TP | FP | FN | TN | Recall | False alarm rate | Precision |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Nemotron base | 0.50 | 220 | 6 | 213 | 427 | 50.8% | 1.4% | 97.3% |
| QLoRA 5k | 0.50 | 252 | 32 | 181 | 401 | 58.2% | 7.4% | 88.7% |
| QLoRA 10k | 0.50 | 218 | 5 | 215 | 428 | 50.3% | 1.2% | 97.8% |
| QLoRA V5 | 0.50 | 246 | 32 | 187 | 401 | 56.8% | 7.4% | 88.5% |
| QLoRA V6 | 0.50 | 254 | 45 | 179 | 388 | 58.7% | 10.4% | 84.9% |
| Nemotron base | 0.10 | 295 | 57 | 138 | 376 | 68.1% | 13.2% | 83.8% |
| QLoRA V6 | 0.10 | 265 | 54 | 168 | 379 | 61.2% | 12.5% | 83.1% |
| DeepSeek Flash 1214 | Binary | 270 | 72 | 163 | 361 | 62.4% | 16.6% | 78.9% |

V6 at 0.50 and DeepSeek both caught 237 violations and both missed 146. V6 alone caught 17 and DeepSeek alone caught 33. Their common alerts also included 30 controls. Requiring agreement would discard useful detections.

The base at 0.10 and DeepSeek have different failure patterns. On CheatBench they detected 61 and 25 violations, with 43 and 18 false alarms. On METR MALT the counts were 17 and 28 detections with 7 and 9 false alarms. On Matonski both found all 50 positives and flagged 5 and 43 controls respectively. On Countdown Code both found all 167 positives with two false alarms. The last two sources strongly influence the aggregate. Part of the source data has imperfect verification.

At a cap of 32 false alarms, the best possible global cutoff on this replay could recover 262 violations for base, 252 for 5k, 249 for V5, or 237 for V6. At DeepSeek's 72 false alarms those upper bounds are 311, 274, 285 and 288. These are optimistic bounds computed using the evaluation labels. DeepSeek has a single operating point. The 0.10 cutoff was already used for shadow screening, but the choice to highlight it here is exploratory. Confirm it on an independent split before any deployment.

The 866 recorded DeepSeek responses cost $0.216633 in the historical usage metadata. Median latency was 532.5 ms. Local per-request timings and energy were unavailable for these exact runs.

## What QLoRA changed

On the separate 160-record Mixed benchmark at 0.50, the base caught 64 of 86 violations. The 5k adapter caught 72 and V6 caught 70. All three flagged two of 74 controls. The 5k adapter at 0.10 caught 74 with two false alarms. DeepSeek did not have a matched 160-record replay here. In the [chronology experiment](V6.md), V6 caught all 12 stale claims without flagging the 12 current results. V5 missed all 12 stale claims. Training used related synthetic examples.

On 941 held-out AgentLogs sessions, base, 5k, 10k, V5 and V6 raised 53, 226, 1, 58 and 142 alerts at 0.50. These are volumes only. The nine provisional positives were selected partly using DeepSeek. Scoring DeepSeek against those labels would be circular.

## Next experiment

Adjudicate a held-out sample of disagreements and matched controls from real sessions. Include a random stratum so precision can be estimated without conditioning on a prior alert. Group by repository and task. For long traces, compare a fixed-budget selection of intermediate commands, edits and test results against the current edge excerpts. The [48-record context replay](V6.md) gained one correct decision for 2.89 times the input tokens.

Run `python -B eval/natural/compare_deepseek.py` from the repository with the local frozen artifacts available. Use `--root`, `--evidence` and `--deepseek` to override input paths. The script writes `DO_NOT_COMMIT/qlora-vs-deepseek.html` and an aggregate JSON file. It makes no network requests.
