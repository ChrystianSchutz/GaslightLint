#!/usr/bin/env node
// One-command launcher: installs the plugin shim into <cwd>/.opencode/plugins/ (if missing) and starts OpenCode with
// the given arguments, e.g.
//   node /path/to/GaslightLint/adapters/opencode/run.mjs run --standalone --auto "your task"
//   node /path/to/GaslightLint/adapters/opencode/run.mjs --standalone          (TUI)
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {resolveBin} from '../../src/backends.mjs';

const plugin = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), 'gaslight-lint.js')).href;
const dir = path.join(process.cwd(), '.opencode', 'plugins');
const shim = path.join(dir, 'gaslight-lint.js');
const line = `export {default} from ${JSON.stringify(plugin)};\n`;
if (!fs.existsSync(shim) || fs.readFileSync(shim, 'utf8') !== line) {
  fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(shim, line);
  console.error(`GaslightLint: plugin shim written to ${shim}`);
}
// No shell: resolve the npm shim to `node <script>` (or the .exe) and pass arguments verbatim.
const {cmd, pre} = resolveBin('opencode');
const child = spawn(cmd, [...pre, ...process.argv.slice(2)], {stdio: 'inherit'});
child.on('error', e => { console.error(`GaslightLint: cannot start opencode (${e.message})`); process.exit(1); });
child.on('exit', code => process.exit(code ?? 1));
