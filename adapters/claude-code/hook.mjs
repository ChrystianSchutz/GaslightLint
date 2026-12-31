// Claude Code adapter. Context: hook stdin (prompt, tool_input/tool_response, last_assistant_message,
// stop_hook_active) plus the session transcript (transcript_path). Resume: Stop hook returns
// {"decision":"block","reason":...}, Claude continues the same turn with the reason.
import fs from 'node:fs';
import {Engine} from '../../src/engine.mjs';
import {loadConfig, disabled} from '../../src/config.mjs';
import {readClaudeTranscript} from '../../src/transcripts.mjs';

const say = obj => process.stdout.write(JSON.stringify(obj));
async function main() {
  if (disabled()) return;
  const event = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
  const engine = new Engine({sessionId: event.session_id, cwd: event.cwd || process.cwd(), cfg: loadConfig('claude')});
  switch (event.hook_event_name) {
    case 'UserPromptSubmit': return engine.userPrompt(event.prompt, engine.state.prompts.length ? [] : readClaudeTranscript(event.transcript_path).userPrompts);
    case 'PostToolUse': {
      const r = event.tool_response;
      const response = typeof r === 'string' ? r : Array.isArray(r?.content) ? r.content.map(b => b.text || '').join('\n') : JSON.stringify(r ?? '');
      return engine.delegation({agent: event.tool_input?.subagent_type, request: event.tool_input?.prompt, response});
    }
    case 'Stop': {
      const t = readClaudeTranscript(event.transcript_path);
      const d = await engine.stop({finalMessage: event.last_assistant_message || t.finalMessage, assistantMessages: t.assistantMessages.slice(0, -1),
        delegations: t.delegations, toolEvidence: t.toolEvidence, prompts: t.userPrompts, continued: !!event.stop_hook_active});
      if (d.action === 'block') say({decision: 'block', reason: d.reason});
      else if (d.action === 'notify') say({systemMessage: d.message});
      return;
    }
    // Headless runs end the process every turn and can be resumed: keep state unless the session was cleared.
    case 'SessionEnd': if (['clear', 'logout'].includes(event.reason)) engine.end(); return;
  }
}
main().catch(e => say({systemMessage: 'GaslightLint unavailable: ' + e.message}));
