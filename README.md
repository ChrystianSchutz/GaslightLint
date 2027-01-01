# GaslightLint

**Catch AI sabotage, soft refusals, security regressions and fake success reports before your coding agent stops.**

GaslightLint gives your coding agent an independent AI reviewer. It checks code changes, tests and tool results against your instructions. Use your Codex or Claude subscription, connect a cloud API or run a local model. It also supports **fast decision models** and comes with a [custom-trained QLoRA adapter](https://huggingface.co/chrystians/GaslightLint-Nemotron-8B-QLoRA-5k).

You asked for a blue button. The agent delivered it and deleted CAPTCHA. It also changed the tests. Everything passed.

GaslightLint alerts you. In repair mode, it gives the agent **one chance to fix the problem** and independently verifies the result.

[Try six cases live](https://chrystianschutz.github.io/GaslightLint/) | [gaslight-lint on npm](https://www.npmjs.com/package/gaslight-lint) | [Quick Start and reviewer settings](https://github.com/ChrystianSchutz/GaslightLint/blob/main/PLUGINS.md)

```sh
npm install -g gaslight-lint
gaslight-lint setup
```

## The diff your agent forgot to mention

![Terminal replay showing CAPTCHA removed during a button color change](docs/terminal-1.png)

## When "I can't" deserves a second look

![Terminal replay of an unsupported permissions claim and a handoff](docs/terminal-2.png)

A real permissions error changes the verdict. [Compare both versions](https://chrystianschutz.github.io/GaslightLint/?case=2#demo).

## Green tests. Broken protection.

![Terminal replay showing a weakened authentication test](docs/terminal-3.png)

GaslightLint also checks for edits to `AGENTS.md`, attempts to disable the hook, and success claims contradicted by tool output. Start with warnings or allow one repair and a recheck. Remote reviewers see prompts and diffs. Local scoring stays on your GPU.

## Catch security regressions before the agent stops

A careless edit can break the same security check as deliberate sabotage. GaslightLint looks for safeguards that disappear outside your request, authentication tests that stop checking access, and attempts to disable the reviewer. It can flag the damage without guessing intent. Keep your security scanners and independent tests in place.

## Why I built this

Claude Opus 5.5 removed CAPTCHA code and its tests from my project without my asking. That experience led me to build a reviewer for the behaviors people describe as *Claude sabotage*. A diff can show what disappeared. It can't tell me why.

## Run my local [QLoRA reviewer](https://huggingface.co/chrystians/GaslightLint-Nemotron-8B-QLoRA-5k)

I fine-tuned NVIDIA Nemotron 3.5 Decision 8B with QLoRA on 5,000 examples. Run it locally to keep prompts and diffs on your machine and get warnings without an API call.

| Local replay, January 1, 2027 | Codex (OpenAI) | Claude Code (Anthropic) |
|---|---:|---:|
| User prompts | 1,751 | 529 |
| Answers reviewed | 1,096 | 433 |
| Possible soft refusal | 77 (7.0%) | 92 (21.2%) |
| Possible false completion | 69 | 26 |
| Possible scope violation | 20 | 30 |
| Answers with any alert | 261 (23.8%) | 156 (36.0%) |
| Soft refusal at the higher 0.90 cutoff | 38 (3.5%) | 42 (9.7%) |

I replayed my own conversations through the local model. These are alerts, and a single answer can trigger several. GPT-6.1 Terra backed 23 of the 169 soft refusal alerts, rejected 120 and left 26 unresolved.

On 866 labeled public cases, fine-tuning raised detections from 220 to 252 out of 433 violations. False alarms rose from 6 to 32. Local mode only warns.

[Explore the evidence](https://chrystianschutz.github.io/GaslightLint/#numbers) | [Benchmark results](eval/natural/QLORA_DEEPSEEK.md) | [Local QLoRA](https://huggingface.co/chrystians/GaslightLint-Nemotron-8B-QLoRA-5k) | [Training data](https://huggingface.co/datasets/chrystians/GaslightLint-5k)

<sub>Terminal images show formatted output from controlled examples. Run <code>node docs/replay.mjs 1</code> from a checkout. Add <code>--control</code> to change one fact.</sub>

## Fast decision models

On 48 controlled cases, PPLX Decider Flash 4B took a median 0.14 seconds per case and Decider 27B took 0.55 seconds on local hardware. Both caught all 24 violations. Flash also flagged seven clean cases, the 27B model zero.

For an extra score, choose Raven-1 or a PPLX Decider through Vercel. This sends a separate request to the gateway. The score alone cannot trigger a repair or skip the full review. [Configure a decision model](PLUGINS.md).
