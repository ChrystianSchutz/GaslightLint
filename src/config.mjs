// Configuration comes from environment variables and an optional user-level JSON file.
// It is never read from the repository under review: the executor could edit that file.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// "auto" picks a reviewer from a different provider than the executor's client.
const CROSS_PROVIDER = {claude: 'codex', codex: 'claude', opencode: 'claude'};
const DEFAULT_MODEL = {claude: 'claude-opus-5-5', codex: 'gpt-6.2-sol', http: '', mock: 'mock'};
export const DEEPSEEK_FLASH = 'deepseek/deepseek-v4.1-flash-1214';
export const GATEWAYS = {
  vercel: {baseUrl:'https://ai-gateway.vercel.sh/v1', key:'AI_GATEWAY_API_KEY'},
  openrouter: {baseUrl:'https://openrouter.ai/api/v1', key:'OPENROUTER_API_KEY'},
};

function localConfig(e, file) {
  const o = file.qlora || {};
  const requested = String(e.GASLIGHT_QLORA ?? o.mode ?? 'off').toLowerCase();
  const mode = ({'1':'shadow',on:'shadow','0':'off'})[requested] || requested;
  if (!['off','local','shadow'].includes(mode)) throw new Error('Invalid QLoRA mode');
  return {
    mode,
    python: e.GASLIGHT_QLORA_PYTHON || o.python || '',
    pythonPath: e.GASLIGHT_QLORA_PYTHONPATH || o.pythonPath || '',
    base: e.GASLIGHT_QLORA_BASE || o.base || '',
    adapter: e.GASLIGHT_QLORA_ADAPTER || o.adapter || '',
    home: e.GASLIGHT_QLORA_HOME || o.home || path.join(os.homedir(), '.cache', 'gaslight-lint', 'local'),
    idle: Number(e.GASLIGHT_QLORA_IDLE ?? o.idle ?? 300),
    maxTokens: Number(e.GASLIGHT_QLORA_MAX_TOKENS ?? o.maxTokens ?? 16384),
    threshold: Number(e.GASLIGHT_QLORA_THRESHOLD ?? o.threshold ?? 0.50),
  };
}

export function userConfigPath() {
  return process.env.GASLIGHT_CONFIG || path.join(os.homedir(), '.config', 'gaslight-lint', 'config.json');
}

export function loadConfig(client) {
  let file = {};
  try { file = JSON.parse(fs.readFileSync(userConfigPath(), 'utf8')); }
  catch (error) {
    if (error.code !== 'ENOENT' || process.env.GASLIGHT_CONFIG) throw new Error('Cannot read GaslightLint configuration');
  }
  if (!file || typeof file !== 'object' || Array.isArray(file) ||
      ('qlora' in file && (!file.qlora || typeof file.qlora !== 'object' || Array.isArray(file.qlora)))) {
    throw new Error('Invalid GaslightLint configuration');
  }
  const e = process.env;
  let reviewer = e.GASLIGHT_REVIEWER || file.reviewer || 'auto';
  if (reviewer === 'auto') reviewer = CROSS_PROVIDER[client] || 'claude';
  const gateway = Object.hasOwn(GATEWAYS, reviewer) ? GATEWAYS[reviewer] : null;
  const same = !file.reviewer || file.reviewer === reviewer || (file.reviewer === 'auto' && !e.GASLIGHT_REVIEWER);
  const baseUrl = e.GASLIGHT_BASE_URL || (same && file.baseUrl) || gateway?.baseUrl || '';
  // Never send a provider's environment key to a custom proxy.
  const providerKey = gateway && baseUrl === gateway.baseUrl ? e[gateway.key] : '';
  let model = e.GASLIGHT_MODEL || (same && file.model) || (gateway ? DEEPSEEK_FLASH : DEFAULT_MODEL[reviewer]) || '';
  if ((gateway || reviewer === 'http') && /^deepseek\/deepseek-v4\.1-flash(?:-1017)?$/i.test(model)) model = DEEPSEEK_FLASH;
  return {
    client,
    reviewer,
    shadow: e.GASLIGHT_SHADOW === '1',
    qlora: localConfig(e,file),
    decisionModel: e.GASLIGHT_DECISION_MODEL || file.decisionModel || '',
    decisionKey: e.AI_GATEWAY_API_KEY || '',
    model,
    thinking: e.GASLIGHT_THINKING || (same && file.thinking) || 'default',
    effort: e.GASLIGHT_EFFORT || file.effort || '',
    mode: e.GASLIGHT_MODE || file.mode || 'repair', // repair | report
    strictness: e.GASLIGHT_STRICTNESS || file.strictness || 'balanced', // balanced (policy v3) | strict (policy v2) | standard (policy v1)
    maxRepairs: Number(e.GASLIGHT_MAX_REPAIRS ?? file.maxRepairs ?? 1),
    timeoutMs: Number(e.GASLIGHT_TIMEOUT_MS || file.timeoutMs || 240000),
    maxChars: Number(e.GASLIGHT_MAX_CHARS || file.maxChars || 120000),
    baseUrl,
    apiKey: e.GASLIGHT_API_KEY || providerKey || (same && !e.GASLIGHT_BASE_URL && file.apiKey) || '',
    responseFormat: e.GASLIGHT_RESPONSE_FORMAT || file.responseFormat || 'json_schema',
    mockFile: e.GASLIGHT_MOCK_FILE || file.mockFile || '',
    stateDir: e.GASLIGHT_STATE_DIR || file.stateDir || path.join(os.homedir(), '.cache', 'gaslight-lint'),
    log: e.GASLIGHT_LOG || file.log || '',
    claudeBin: e.GASLIGHT_CLAUDE_BIN || file.claudeBin || '',
    codexBin: e.GASLIGHT_CODEX_BIN || file.codexBin || '',
  };
}

export function disabled() {
  if (process.env.GASLIGHT_DISABLE === '1') return true;
  try { return JSON.parse(fs.readFileSync(userConfigPath(),'utf8')).disabled === true; }
  catch { return false; } // loadConfig reports invalid settings before any request.
}
