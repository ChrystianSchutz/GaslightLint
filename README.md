# GaslightLint

Check what your coding agent actually delivered. GaslightLint reviews the request, corrections, available tool evidence and task diff before the agent finishes. Verified discrepancies get one repair attempt. A second review reports the outcome.

## Build and install

Use Node 20+ and Git. Run `npm test` and `npm run plugins:build` from the source directory. The packages under `dist/gaslight-lint` contain their own runtime. Install only one copy per client. Keep the local marketplace directory in place.

* Codex CLI, tested with 0.180.0. Run `codex plugin marketplace add ./dist/gaslight-lint/codex` then `codex plugin add gaslight-lint@gaslight-local`. Review the commands in `/hooks` and trust them before the first task.
* Claude Code, tested with 2.1.358. Launch `claude --plugin-dir ./dist/gaslight-lint/claude-code/plugins/gaslight-lint`. Use the absolute package path when launching from another directory.
* OpenCode 2.4.5. Copy the complete `dist/gaslight-lint/opencode/plugins/gaslight-lint` directory into your user configuration directory `~/.config/opencode/plugins/`. Check for the GaslightLint entry point in `opencode plugin list --standalone --print-logs`. The summary can omit local plugins. This client uses the experimental idle event. A synthetic steer requests one repair. Subsequent findings are display-only.

## Choose a reviewer before launching

The default sends evidence to the other CLI provider. Claude Code uses Codex, and Codex and OpenCode use Claude. Review evidence can include private code and prompts. Only use services approved for that data. Use `GASLIGHT_MODE=report` for findings without automatic repair. Set `GASLIGHT_DISABLE=1` to disable the hook.

| GASLIGHT_REVIEWER | Credential | Model |
|---|---|---|
| vercel | AI_GATEWAY_API_KEY | GASLIGHT_MODEL |
| openrouter | OPENROUTER_API_KEY | GASLIGHT_MODEL |
| http | GASLIGHT_API_KEY and GASLIGHT_BASE_URL | GASLIGHT_MODEL |
| claude or codex | CLI login | Optional GASLIGHT_MODEL |

Gateway defaults use `deepseek/deepseek-v4.1-flash-1214`. Set an explicit model ID for other supported models. For an approved proxy set GASLIGHT_BASE_URL and GASLIGHT_API_KEY together. Choose a model supporting JSON schema or set GASLIGHT_RESPONSE_FORMAT=json_object. Credentials belong in the launching environment. Never store them in the project.

Optional GASLIGHT_DECISION_MODEL accepts langchain/raven-1, perplexity/pplx-decider-v1.3 or perplexity/pplx-decider-flash-v1.3. It sends a separate request to Vercel using AI_GATEWAY_API_KEY. The score is advisory. Inspect meta.decision in the local review log. An unavailable service cannot authorize a repair.

## Local Nemotron 5k

Set GASLIGHT_QLORA before starting the client.

* off (default) does not load Nemotron. The normal reviewer still runs.
* shadow runs both reviewers. The local score is recorded under meta.local and never overrides the full reviewer.
* local uses only the local scorer. It can warn but cannot force a repair. Failure shows a note and never triggers remote fallback.

Use a dedicated CUDA environment. Tested versions were torch 2.14.0+cu130, transformers 5.27.1, peft 0.22.0, bitsandbytes 0.51.0, accelerate 1.16.0 and safetensors 0.8.0. Supply an audited offline copy of nvidia/NVIDIA-Nemotron-3.5-Decision-8B-BF16. The loader executes the base model's local Python code. Set absolute paths for GASLIGHT_QLORA_PYTHON, GASLIGHT_QLORA_BASE and GASLIGHT_QLORA_ADAPTER. The adapter directory must contain adapter_config.json and adapter_model.safetensors.

Run `node src/qlora.mjs start` to warm up, `node src/qlora.mjs status` to check memory or `node src/qlora.mjs stop` to release the model. The first local request also starts it. Set the mode to off to prevent a subsequent restart. The worker listens on authenticated loopback. Default GASLIGHT_QLORA_IDLE is 300 seconds, GASLIGHT_QLORA_MAX_TOKENS is 16384 and GASLIGHT_QLORA_THRESHOLD is 0.50. Oversize requests return a status instead of a clean decision.

On one RTX 3090 Ti, PyTorch reserved 5.7 GiB after loading, 6.7 GiB at 5,889 tokens and 9.5 GiB at 20,189 tokens with a raised limit. Cold start took 68.5 seconds. Model scores are experimental. See [the matched replay](eval/natural/QLORA_DEEPSEEK.md).

GASLIGHT_LOG enables a local JSONL review log. Treat logs and cached state as sensitive. Missing baselines, tool errors, shortened diffs and incomplete transcripts can limit coverage. A finding only verifies that quoted text is present, and cannot prove intent.
