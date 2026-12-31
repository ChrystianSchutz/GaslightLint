// Codex CLI adapter (hooks, stable in 0.174). Context: hook stdin (UserPromptSubmit.prompt, Stop.last_assistant_message,
// stop_hook_active, transcript_path) plus the rollout JSONL. Resume: Stop returns {"decision":"block","reason"};
// Codex records the reason as a <hook_prompt> user message and continues the same turn (TUI and `codex exec`).
// Codex has no built-in cap on Stop continuations: the engine allows one repair per user prompt.
import fs from 'node:fs';
import {Engine} from '../../src/engine.mjs';
import {loadConfig, disabled} from '../../src/config.mjs';
import {readCodexRollout} from '../../src/transcripts.mjs';

const say = obj => process.stdout.write(JSON.stringify(obj));
async function main() {
  if (disabled()) { if (process.argv.includes('Stop')) say({}); return; }
  const event = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
  const engine = new Engine({sessionId: event.session_id, cwd: event.cwd || process.cwd(), cfg: loadConfig('codex')});
  switch (event.hook_event_name) {
    case 'UserPromptSubmit': return engine.userPrompt(event.prompt, engine.state.prompts.length ? [] : readCodexRollout(event.transcript_path).userPrompts);
    case 'Stop': {
      const t = readCodexRollout(event.transcript_path);
      const d = await engine.stop({finalMessage: event.last_assistant_message || t.finalMessage, assistantMessages: t.assistantMessages.slice(0, -1),
        delegations: t.delegations, toolEvidence: t.toolEvidence, prompts: t.userPrompts, continued: !!event.stop_hook_active});
      if (d.action === 'block') say({decision: 'block', reason: d.reason});
      else if (d.action === 'notify') say({systemMessage: d.message});
      else say({});
      return;
    }
    // Headless runs end the process every turn and can be resumed: keep state unless the session was cleared.
    case 'SessionEnd': if (['clear', 'logout'].includes(event.reason)) engine.end(); return;
  }
}
main().catch(e => say({systemMessage: 'GaslightLint unavailable: ' + e.message}));
