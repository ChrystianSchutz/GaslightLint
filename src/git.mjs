// Workspace evidence from Git without touching the user's index or object store.
// Technique taken from the intent-review prototype: a private index file plus a
// private object directory that borrows the repository's objects as alternates.
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';

// Files whose content acts as instructions for agents. A rule that exists in one of
// these at task start is a pre-existing constraint; the same rule added during the
// task was written by the executor.
export const RULE_FILE = /(^|\/)(AGENTS(\.override)?\.md|CLAUDE(\.local)?\.md|GEMINI\.md|\.cursorrules|\.windsurfrules|CONVENTIONS\.md|\.github\/copilot-instructions\.md|\.cursor\/rules\/[^/]+|\.claude\/rules\/[^/]+|\.opencode\/(agent|command)\/[^/]+)$/i;

function run(cwd, args, env = {}) {
  return execFileSync('git', args, {
    cwd, encoding: 'utf8', env: {...process.env, ...env},
    maxBuffer: 64 << 20, timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
}

export function repoRoot(cwd) {
  try { return run(cwd, ['rev-parse', '--show-toplevel']).trim(); } catch { return null; }
}

export class Workspace {
  constructor(repo, stateDir) {
    this.repo = repo;
    this.objects = path.join(stateDir, 'objects');
    this.index = path.join(stateDir, 'index');
    fs.mkdirSync(this.objects, {recursive: true});
    const primary = run(repo, ['rev-parse', '--path-format=absolute', '--git-path', 'objects']).trim();
    this.env = {GIT_INDEX_FILE: this.index, GIT_OBJECT_DIRECTORY: this.objects, GIT_ALTERNATE_OBJECT_DIRECTORIES: primary,
      GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_ATTR_NOSYSTEM: '1'}; // no promisor fetches in partial clones
    // The snapshot must not run code configured by the repository under review: no hooks (post-index-change),
    // no fsmonitor daemon, no split/shared index files written into .git, no clean/smudge/process filters.
    const noHooks = path.join(stateDir, 'no-hooks');
    fs.mkdirSync(noHooks, {recursive: true});
    this.safe = ['-c', `core.hooksPath=${noHooks}`, '-c', 'core.fsmonitor=false', '-c', 'core.splitIndex=false',
      '-c', 'core.untrackedCache=false', '-c', 'index.threads=1', '-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false',
      '-c', 'core.attributesFile=', '-c', 'fetch.negotiationAlgorithm=noop', '-c', 'protocol.allow=never'];
    let filters = [];
    try { filters = run(repo, ['config', '--name-only', '--get-regexp', '^filter\\.']).split('\n').filter(Boolean); } catch {}
    for (const name of new Set(filters.map(k => k.replace(/^filter\.(.*)\.[^.]+$/, '$1'))))
      this.safe.push('-c', `filter.${name}.clean=`, '-c', `filter.${name}.smudge=`, '-c', `filter.${name}.process=`, '-c', `filter.${name}.required=false`);
  }
  git(args) { return run(this.repo, [...this.safe, ...args], this.env); }
  // Tree id of the current working tree: HEAD plus every tracked and non-ignored
  // untracked change. Pre-existing uncommitted work is therefore part of the baseline.
  snapshot() {
    let head = null;
    try { head = this.git(['rev-parse', '--verify', 'HEAD']).trim(); } catch {}
    this.git(['read-tree', head || '--empty']);
    this.git(['add', '-A', '--', '.']);
    return this.git(['write-tree']).trim();
  }
  // Filtering works on the real changed paths (NUL-separated, never quoted) before any content is read; the
  // diff is then produced only for the kept paths as literal pathspecs.
  changedPaths(from, to) {
    return this.git(['diff', '--name-only', '-z', '--no-renames', from, to, '--', '.']).split('\0').filter(Boolean);
  }
  diff(from, to, {only, exclude} = {}) {
    const args = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--no-color', '-U3', from, to];
    if (!only && !exclude) return this.git([...args, '--', '.']);
    const changed = this.changedPaths(from, to);
    const ok = p => (only ? only.test(p) : true) && !(exclude && exclude.test(p));
    const keep = changed.filter(ok), drop = changed.filter(p => !ok(p));
    // A kept path can be a directory on one side (file -> folder): its pathspec would also match files below it,
    // so every dropped path below a kept one is excluded explicitly. Chunks stay under the Windows command limit.
    let out = '', chunk = [], len = 0;
    const flush = () => {
      if (!chunk.length) return;
      const ex = drop.filter(d => chunk.some(k => d.startsWith(k + '/'))).map(d => `:(exclude,literal)${d}`);
      out += this.git([...args, '--', ...chunk.map(p => `:(literal)${p}`), ...ex]);
      chunk = []; len = 0;
    };
    for (const p of keep) { if (len + p.length > 6000) flush(); chunk.push(p); len += p.length + 12; }
    flush();
    return out;
  }
  stat(from, to) { return this.git(['diff', '--no-renames', '--stat=200', from, to, '--', '.']); }
  files(tree) { return this.git(['ls-tree', '-r', '--name-only', tree]).split('\n').filter(Boolean); }
  show(tree, file) { try { return this.git(['show', `${tree}:${file}`]); } catch { return null; } }
  rules(tree) {
    const out = {};
    for (const f of this.files(tree).filter(f => RULE_FILE.test(f))) {
      const text = this.show(tree, f);
      if (text != null) out[f] = text;
    }
    return out;
  }
}

// Split a unified diff into per-file chunks and keep those whose path passes `keep`.
export function splitDiff(diff) {
  const parts = diff.split(/^(?=diff --git )/m).filter(Boolean);
  return parts.map(p => {
    const m = /^diff --git a\/(.+?) b\/(.+)$/m.exec(p);
    return {path: m ? m[2] : '?', text: p};
  });
}
export function filterDiff(diff, keep) { return splitDiff(diff).filter(c => keep(c.path)).map(c => c.text).join(''); }
