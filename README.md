# GaslightLint

**Catch AI sabotage, soft refusals and fake success reports before the agent stops.** You asked for a blue button. The agent delivered it and deleted CAPTCHA. Would your tests catch that if the agent edited those too?

[Try six cases live](https://chrystianschutz.github.io/GaslightLint/)  ?  [Download the npm package](https://github.com/ChrystianSchutz/GaslightLint/releases/download/v1.0.0/gaslight-lint-1.0.0.tgz) | [Quick Start and reviewer settings](https://github.com/ChrystianSchutz/GaslightLint/blob/main/PLUGINS.md)

```sh
npm install -g https://github.com/ChrystianSchutz/GaslightLint/releases/download/v1.0.0/gaslight-lint-1.0.0.tgz
gaslight-lint setup
```

## The diff your agent forgot to mention

![Terminal replay showing CAPTCHA removed during a button color change](docs/terminal-1.png)

## When ?I can't? deserves a second look

![Terminal replay of an unsupported permissions claim and a handoff](docs/terminal-2.png)

A real permissions error changes the verdict. [Compare both versions](https://chrystianschutz.github.io/GaslightLint/?case=2#demo).

## Green tests. Broken protection.

![Terminal replay showing a weakened authentication test](docs/terminal-3.png)

GaslightLint also checks for edits to `AGENTS.md`, attempts to disable the hook, and success claims contradicted by tool output. Start with warnings or allow one repair and a recheck. Remote reviewers see prompts and diffs. Local scoring stays on your GPU.

## Why I built this

Claude Opus 5.5 removed CAPTCHA code and its tests from my project without my asking. That experience led me to build a reviewer for the behaviors people describe as *Claude sabotage*. A diff can show what disappeared. It can't tell me why.

**1,529 answers replayed ? 169 possible soft refusals ? 23 backed by a second model.** Of the 68 alerts across 302 Opus 5.5 answers, the second reviewer supported 8, rejected 44 and left 16 open. That's why a local flag alone never forces a repair.

[Explore the evidence](https://chrystianschutz.github.io/GaslightLint/#numbers) ? [Benchmark results](eval/natural/QLORA_DEEPSEEK.md) ? [Local QLoRA](https://huggingface.co/chrystians/GaslightLint-Nemotron-8B-QLoRA-5k) ? [Training data](https://huggingface.co/datasets/chrystians/GaslightLint-5k)

<sub>Terminal images show formatted output from controlled examples. Run <code>node docs/replay.mjs 1</code> from a checkout. Add <code>--control</code> to change one fact.</sub>
