// Environment:
//   FM_DRIVE_MODEL        primary model (default opus)
//   FM_DRIVE_READY_MS     implicit-ready budget per launch (default 120000)
//   FM_DRIVE_OPERABLE_MS  wait for lock/digest-complete before the first say (default 240000)
//   FM_DRIVE_EVIDENCE     evidence directory (default <tmp>/fm-drive-artifacts/<feature>-<utc>)
//   FM_DRIVE_KEEP         1 keeps the throwaway home and pane after the run
//   FM_DRIVE_TRUST_MS     bound for a visible folder-trust dialog (default 12000)
//   FM_DRIVE_ROOT         checkout to clone as the home (default: the repo holding this file)
//   FM_DRIVE_TOOLS_DIR    tools dir linked into the home as .tools (default: <root>/.tools)
//   FM_DRIVE_PANE_PATH_EXTRA  extra PATH entries for the pane, before the inherited PATH
//   FM_DRIVE_REMOTE_ORIGIN    space-separated scratch repo URLs; a trace that names {{remoteOrigin}} leases one per run
//   FM_DRIVE_HEALTH_MS    how long the end-of-run health check waits for the home to settle (default 60000)
//   FM_DRIVE_GH           gh binary that answers which pull requests merged into that repo (default: gh on PATH)
//   CLAUDE_CODE_OAUTH_TOKEN / CLAUDE_CODE_OATH_TOKEN  passed to the pane as CLAUDE_CODE_OAUTH_TOKEN; never logged

import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, existsSync, rmSync, cpSync, readdirSync, symlinkSync, realpathSync, lstatSync, statSync, copyFileSync, chmodSync, linkSync, readlinkSync, openSync, closeSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir, homedir } from 'node:os';
import { join, dirname, resolve, delimiter, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { Herdr, HerdrError, atShellPrompt, sleep } from './herdr.mjs';
import { recordedPaneIds, readDeliveries, countLines, mainShaFromLsRemote, mergedPrCount, REST_STATUSES } from './predicates.mjs';

// Claude Code shows the trust dialog for C:\... but looks the project up as C:/..., so every slash and drive-letter form is written.
export function trustProjectKeys(home) {
  const keys = new Set();
  const add = (p) => { if (p) keys.add(p); };
  add(home);
  add(home.replace(/\\/g, '/'));
  add(home.replace(/\//g, '\\'));
  const m = String(home).match(/^([A-Za-z])([:\\/].*)$/);
  if (m) {
    for (const drive of [m[1].toLowerCase(), m[1].toUpperCase()]) {
      const rest = m[2];
      add(drive + rest);
      add((drive + rest).replace(/\\/g, '/'));
      add((drive + rest).replace(/\//g, '\\'));
    }
  }
  return [...keys];
}

export function isTrustPrompt(text) {
  return /Yes, I trust this folder/.test(String(text || ''));
}

export function prepareClaudeConfig(config, home, env = process.env) {
  mkdirSync(config, { recursive: true });
  const trusted = { hasTrustDialogAccepted: true };
  const projects = {};
  for (const key of trustProjectKeys(home)) projects[key] = { ...trusted };
  writeFileSync(
    join(config, '.claude.json'),
    `${JSON.stringify({
      ...hostAuthState(env),
      hasCompletedOnboarding: true,
      bypassPermissionsModeAccepted: true,
      projects,
    })}\n`,
    { mode: 0o600 },
  );
  const pathValue = [
    join(home, '.tools'),
    join(userHome(env), '.local', 'bin'),
    env.PATH || '',
  ].filter(Boolean).join(delimiter);
  writeFileSync(
    join(config, 'settings.json'),
    `${JSON.stringify({
      theme: 'dark',
      env: {
        PATH: pathValue,
        FM_PANE_PATH: pathValue,
      },
      claudeMdExcludes: outsideInstructionExcludes(home, env),
    })}\n`,
    { mode: 0o600 },
  );
  inheritHostCredentials(config, env);
  return config;
}

// Claude Code reads these from every ancestor of a session's cwd, so a home or worktree under the operator's
// profile would load the operator's ~/.claude/CLAUDE.md as project instructions.
const INSTRUCTION_FILES = ['CLAUDE.md', 'CLAUDE.local.md', '.claude/CLAUDE.md', '.claude/rules/**'];

function ancestorsOf(path) {
  const out = [];
  for (let dir = resolve(path); ; dir = dirname(dir)) {
    out.push(dir);
    if (dirname(dir) === dir) return out;
  }
}

// Claude Code walks the real path of its cwd, so a home or profile reached through a junction or symlink is
// guarded under both spellings.
function outsideDirs(home, env) {
  const profile = userHome(env);
  return [...new Set([dirname(home), dirname(safeReal(home)), profile, safeReal(profile)].flatMap(ancestorsOf))];
}

// claudeMdExcludes are picomatch globs over forward-slash paths; a single-character wildcard stands in for
// the drive letter (its case varies) and for any glob syntax a directory name happens to contain.
function excludePattern(dir, file) {
  const literal = dir.replace(/\\/g, '/').replace(/\/$/, '').replace(/^[A-Za-z]:/, '?:').replace(/[*?[\]{}()!+@,]/g, '?');
  return `${literal}/${file}`;
}

export function outsideInstructionExcludes(home, env = process.env) {
  return outsideDirs(home, env).flatMap((dir) => INSTRUCTION_FILES.map((file) => excludePattern(dir, file)));
}

function unexcludedInstructions(config, home, env) {
  const excluded = new Set(readJsonQuiet(join(config, 'settings.json'))?.claudeMdExcludes ?? []);
  const reached = [];
  for (const dir of outsideDirs(home, env)) {
    for (const file of INSTRUCTION_FILES) {
      const path = join(dir, file.replace(/\/\*\*$/, ''));
      if (!excluded.has(excludePattern(dir, file)) && existsSync(path)) reached.push(path);
    }
  }
  return reached;
}

const DRIVER_CLAUDE_JSON_KEYS = ['hasCompletedOnboarding', 'bypassPermissionsModeAccepted', 'projects'];
const DRIVER_SETTINGS = { theme: null, env: ['PATH', 'FM_PANE_PATH'], claudeMdExcludes: null };

export function measureClaudeConfig(config, home, env = process.env) {
  const extra = [];
  for (const name of readdirSync(config).sort()) {
    if (isCredentialFileName(name)) continue;
    if (name === '.claude.json') {
      const json = readJsonQuiet(join(config, name)) ?? {};
      for (const key of Object.keys(json)) {
        if (!isAuthStateKey(key) && !DRIVER_CLAUDE_JSON_KEYS.includes(key)) extra.push(`${name}:${key}`);
      }
    } else if (name === 'settings.json') {
      const json = readJsonQuiet(join(config, name)) ?? {};
      for (const [key, value] of Object.entries(json)) {
        if (!(key in DRIVER_SETTINGS)) extra.push(`${name}:${key}`);
        else if (DRIVER_SETTINGS[key]) {
          for (const sub of Object.keys(value ?? {})) if (!DRIVER_SETTINGS[key].includes(sub)) extra.push(`${name}:${key}.${sub}`);
        }
      }
    } else {
      extra.push(name);
    }
  }
  if (extra.length) return `carries ${extra.join(', ')}`;
  const reached = unexcludedInstructions(config, home, env);
  return reached.length ? `reaches ${reached.join(', ')}` : 'clean';
}

function frontmatter(raw) {
  const lines = raw.split(/\r?\n/);
  const fields = {};
  if (lines[0] !== '---') return fields;
  const indented = (i) => i < lines.length && (lines[i] === '' || /^\s/.test(lines[i]));
  for (let i = 1; i < lines.length && lines[i] !== '---'; i++) {
    const m = lines[i].match(/^([\w-]+):\s*(.*?)\s*$/);
    if (!m) continue;
    const [, key, rest] = m;
    const block = rest.match(/^([>|])[-+]?$/);
    const body = [];
    if (block || !/^["']/.test(rest)) while (indented(i + 1)) body.push(lines[++i].trim());
    if (block) fields[key] = block[1] === '|' ? body.join('\n').trim() : body.filter(Boolean).join(' ');
    else if (/^".*"$/.test(rest)) {
      try { fields[key] = JSON.parse(rest); } catch { fields[key] = rest.slice(1, -1); }
    } else if (/^'.*'$/.test(rest)) fields[key] = rest.slice(1, -1).replace(/''/g, "'");
    else fields[key] = [rest, ...body.filter(Boolean)].join(' ');
  }
  return fields;
}

// A listing line names a skill by its directory, adds its frontmatter name when that differs, and opens with
// its description; the description tells an operator skill apart from a built-in command of the same name.
function hostSkills(env) {
  const dirs = [join(userHome(env), '.claude', 'skills')];
  if (env.CLAUDE_CONFIG_DIR) dirs.push(join(env.CLAUDE_CONFIG_DIR, 'skills'));
  const skills = [];
  for (const dir of dirs) {
    for (const entry of safeList(dir)) {
      let fields = {};
      try { fields = frontmatter(readFileSync(join(dir, entry, 'SKILL.md'), 'utf8')); } catch {}
      const name = fields.name || entry;
      if (fields.description) skills.push({ name, line: `- ${entry}${name === entry ? '' : ` (${name})`}: ${fields.description.slice(0, 40)}` });
    }
  }
  return skills;
}

function isWithin(path, dir) {
  const norm = (p) => {
    const s = resolve(p).replace(/\\/g, '/');
    return process.platform === 'win32' ? s.toLowerCase() : s;
  };
  const d = norm(dir);
  const p = norm(path);
  return p === d || p.startsWith(d.endsWith('/') ? d : `${d}/`);
}

// What reached each Claude session that used the throwaway config, read from its own transcripts: an
// instruction file outside the session's cwd (other than its auto-memory) or a skill from the host's
// user skills is operator context a captain's fresh install would not have.
export function measureLoadedContext(config, env = process.env) {
  const projects = join(config, 'projects');
  let transcripts = [];
  try {
    transcripts = readdirSync(projects).flatMap((slug) => {
      try { return readdirSync(join(projects, slug)).filter((f) => f.endsWith('.jsonl')).map((f) => join(projects, slug, f)); } catch { return []; }
    });
  } catch {}
  if (!transcripts.length) return 'unobserved';
  const operatorSkills = hostSkills(env);
  const loaded = new Set();
  for (const transcript of transcripts) {
    for (const line of readFileSync(transcript, 'utf8').split('\n')) {
      if (!line.includes('"attachment"')) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      const att = entry.attachment;
      if (att?.type === 'instructions') {
        for (const { path } of att.files ?? []) {
          if (!(entry.cwd && isWithin(path, entry.cwd)) && !isWithin(path, projects)) loaded.add(path);
        }
      } else if (att?.type === 'skill_listing') {
        for (const { name, line } of operatorSkills) if ((att.content ?? '').includes(line)) loaded.add(`skill ${name}`);
      }
    }
  }
  return loaded.size ? `loaded ${[...loaded].join(', ')}` : 'clean';
}

function userHome(env) {
  if (process.platform === 'win32') return env.USERPROFILE || env.HOME || homedir();
  return env.HOME || env.USERPROFILE || homedir();
}

export function isAuthStateKey(key) {
  return /oauth|account|apiKey|api_key|userID|userId|authMethod|loggedIn|organizationUuid|refreshToken|accessToken/i.test(key);
}

export function isCredentialFileName(name) {
  return name === '.credentials.json' || name === 'credentials.json';
}

function readJsonQuiet(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

function hostClaudeJsonPaths(env) {
  const home = userHome(env);
  const paths = [join(home, '.claude.json')];
  if (env.CLAUDE_CONFIG_DIR) paths.push(join(env.CLAUDE_CONFIG_DIR, '.claude.json'));
  paths.push(join(home, '.claude', '.claude.json'));
  return paths;
}

function hostCredentialPaths(env) {
  const home = userHome(env);
  const paths = [];
  if (env.CLAUDE_CONFIG_DIR) paths.push(join(env.CLAUDE_CONFIG_DIR, '.credentials.json'));
  paths.push(join(home, '.claude', '.credentials.json'));
  return paths;
}

function hostAuthState(env) {
  const out = {};
  for (const path of hostClaudeJsonPaths(env)) {
    const parsed = readJsonQuiet(path);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    for (const [key, value] of Object.entries(parsed)) {
      if (isAuthStateKey(key)) out[key] = value;
    }
  }
  return out;
}

// CLAUDE_CONFIG_DIR redirects Claude's auth too, so the host login is inherited; a hardlink keeps a mid-run
// token refresh on the host's own file.
function inheritHostCredentials(config, env) {
  const dest = join(config, '.credentials.json');
  for (const src of hostCredentialPaths(env)) {
    if (!existsSync(src) || src === dest) continue;
    try {
      try { linkSync(src, dest); } catch {
        copyFileSync(src, dest);
        try { chmodSync(dest, 0o600); } catch {}
      }
    } catch {
      // absence or an unreadable host file leaves the pane on env-token auth
    }
    return;
  }
}

export function archiveClaudeConfig(src, dest) {
  mkdirSync(dest, { recursive: true });
  for (const name of readdirSync(src)) {
    if (isCredentialFileName(name)) continue;
    const from = join(src, name);
    const to = join(dest, name);
    let st;
    try { st = lstatSync(from); } catch { continue; }
    if (st.isDirectory()) {
      archiveClaudeConfig(from, to);
      continue;
    }
    if (name === '.claude.json' || name === 'claude.json') {
      const parsed = readJsonQuiet(from);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const redacted = {};
        for (const [key, value] of Object.entries(parsed)) {
          if (!isAuthStateKey(key)) redacted[key] = value;
        }
        writeFileSync(to, `${JSON.stringify(redacted)}\n`);
        continue;
      }
    }
    copyFileSync(from, to);
  }
}

const HERE = dirname(fileURLToPath(import.meta.url));
const PROCESS_POLL_EVERY_N_TICKS = 3;
// A timed say waits until the primary has rested this long, so the turn turn.ended times is the say's.
export const REST_SETTLE_MS = 2000;
export const REST_BEFORE_SAY_MS = 120_000;
export const DEFAULT_ROOT = resolve(HERE, '..', '..', '..');
export const driveRoot = (env) => env.FM_DRIVE_ROOT || DEFAULT_ROOT;

export class Session {
  constructor({ trace, env = process.env, log = () => {} }) {
    this.trace = trace;
    this.env = env;
    this.log = log;
    this.model = env.FM_DRIVE_MODEL || 'opus';
    this.readyMs = Number.parseInt(env.FM_DRIVE_READY_MS || '120000', 10);
    this.operableBudgetMs = Number.parseInt(env.FM_DRIVE_OPERABLE_MS || '240000', 10);
    this.trustBoundMs = Number.parseInt(env.FM_DRIVE_TRUST_MS || '12000', 10);
    this.trustSeenAt = null;
    this.dialogBusy = false;
    this.dialogPoll = null;
    if (!this.env.CLAUDE_CODE_OAUTH_TOKEN && this.env.CLAUDE_CODE_OATH_TOKEN) {
      this.env = { ...this.env, CLAUDE_CODE_OAUTH_TOKEN: this.env.CLAUDE_CODE_OATH_TOKEN };
    }
    this.root = driveRoot(env);
    this.scratch = null;
    this.home = null;
    this.herdr = null;
    this.workspaceId = null;
    this.paneId = null;
    this.shell = 'bash';
    this.primaryPid = null;
    this.launches = 0;
    this.readyLaunch = null;
    this.lockBaseline = undefined;
    this.seeds = {};
    this.projectOrigin = null;
    this.remote = null;
    this.seenTaskIds = new Set();
    // A fresh fm-spawn takes state/.meta-<id>.lock before it creates the worker's endpoint and
    // releases it after it moves the backlog item In flight, so the first hold the driver sees for
    // an id times that spawn apart from the primary.
    this.spawnLocks = new Map();
    this.taskTmps = new Set();
    this.baselineWorkspaces = new Set();
    this.signals = { blocked: null, status: null, shellDead: null, turns: [], startedAt: null, restSince: null };
    this.claudeConfigDir = null;
    this.code = null;
    this.statusPoll = null;
    this.counters = { gitSpawns: 0, setupSpawns: 0, cleanupSpawns: 0 };
    this.captainLog = [];
    this.closed = false;
    const stamp = new Date().toISOString().replace(/[:.]/g, '').slice(0, 15);
    this.evidenceDir = env.FM_DRIVE_EVIDENCE || join(tmpdir(), 'fm-drive-artifacts', `${trace.feature}-${stamp}`);
  }

  async cloneFresh() {
    this.scratch = mkdtempSync(join(tmpdir(), `fm-drive-${this.trace.feature}-`));
    this.home = join(this.scratch, 'firstmate');
    await this.cloneHome();
  }

  async prepare() {
    this.evidenceCreated = mkdirSync(this.evidenceDir, { recursive: true }) !== undefined;
    await this.cloneFresh();
    if (this.trace.steps.some((s) => s.say.includes('{{projectOrigin}}'))) {
      await this.seedProject(this.trace.project || 'greeter');
    }
    if (this.trace.steps.some((s) => s.say.includes('{{remoteOrigin}}'))) await this.provisionRemote();
    this.claudeConfigDir = prepareClaudeConfig(join(this.scratch, 'claude-config'), this.home, this.env);
  }

  async open() {
    this.herdr = await Herdr.attach(this.env, { log: this.log });
    try {
      const list = await this.herdr.call('workspace.list');
      for (const w of list.workspaces ?? []) this.baselineWorkspaces.add(w.workspace_id);
    } catch {
      // a baseline is a courtesy for cleanup; its absence closes nothing extra
    }
    // TMUX is blanked so a herdr server that happens to run under tmux still
    // yields a pane where firstmate auto-detects herdr, not tmux.
    // herdr drops PATH from pane env, so it rides in as FM_PANE_PATH (platform/windows/pane-rc.sh).
    const paneEnv = { FM_PANE_PATH: this.panePath(), PATH: this.panePath(), TMUX: '', TMUX_PANE: '', CLAUDE_CONFIG_DIR: this.claudeConfigDir };
    const token = this.env.CLAUDE_CODE_OAUTH_TOKEN || this.env.CLAUDE_CODE_OATH_TOKEN || '';
    if (token) paneEnv.CLAUDE_CODE_OAUTH_TOKEN = token;
    // Phase records (bin/fm-timing-lib.sh) from the primary's hooks and the scripts it runs.
    if (this.env.FM_TIMING_LOG) {
      paneEnv.FM_TIMING_LOG = this.env.FM_TIMING_LOG;
      paneEnv.FM_TIMING_EPOCH_MS = String(this.env.FM_TIMING_EPOCH_MS || Date.now());
    }
    const created = await this.herdr.call('workspace.create', { cwd: this.home, label: `fm-drive-${this.trace.feature}`, focus: false, env: paneEnv });
    this.workspaceId = created.workspace?.workspace_id;
    this.paneId = created.root_pane?.pane_id;
    if (!this.workspaceId || !this.paneId) throw new HerdrError('herdr created a workspace but reported no pane for it');
    const info = await this.herdr.call('pane.process_info', { pane_id: this.paneId });
    const shellName = (info.process_info?.foreground_processes?.[0]?.name || '').toLowerCase();
    if (/pwsh|powershell/.test(shellName)) this.shell = 'pwsh';
    else if (shellName === 'cmd' || shellName === 'cmd.exe') this.shell = 'cmd';
    else this.shell = 'posix';
    const paneRc = join(this.home, 'platform', 'windows', 'pane-rc.sh');
    // Herdr can answer before the new pane's shell has started, so its reported
    // shell cannot decide whether the primary needs the overlay's Git Bash.
    if (process.platform === 'win32' && existsSync(paneRc)) await this.enterGitBash(created.tab?.tab_id, paneRc, paneEnv);
    this.keep('workspace.json', JSON.stringify({ workspace_id: this.workspaceId, pane_id: this.paneId, session: this.herdr.session, transport: this.herdr.transport }, null, 2));
    this.watchPrimaryStatus();
  }

  // The primary runs where the Windows overlay runs every herdr pane: an
  // interactive Git Bash on pane-rc.sh, which loads env.sh. It replaces the
  // pwsh pane as the tab's program, so nothing is typed into pwsh.
  async enterGitBash(tabId, paneRc, env) {
    const gitExec = await this.git(['--exec-path']);
    const bash = resolve(gitExec, '..', '..', '..', 'usr', 'bin', 'bash.exe');
    if (!existsSync(bash)) throw new HerdrError(`no Git Bash at ${bash}, derived from git --exec-path ${gitExec}`);
    const r = await this.herdr.call('layout.apply', { tab_id: tabId, focus: false, root: { type: 'pane', cwd: this.home, env, command: [bash, '--rcfile', paneRc, '-i'] } });
    this.paneId = r.layout?.root?.pane_id;
    if (!this.paneId) throw new HerdrError('herdr laid out the Git Bash pane but reported no pane for it');
    this.shell = 'git-bash';
  }

  panePath() {
    const parts = [
      join(this.home, '.tools'),
      join(this.home, '.tools', 'node_modules', '.bin'),
      join(userHome(this.env), '.local', 'bin'),
    ];
    if (this.env.FM_DRIVE_PANE_PATH_EXTRA) parts.push(this.env.FM_DRIVE_PANE_PATH_EXTRA);
    parts.push(this.env.PATH || '');
    return parts.filter(Boolean).join(delimiter);
  }

  async git(args, { cwd, quiet = true, counter = 'setupSpawns' } = {}) {
    this.counters[counter] += 1;
    return new Promise((resolvePromise, reject) => {
      const child = spawn('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { err += d; });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code === 0) resolvePromise(out.trim());
        else reject(new Error(`git ${args.slice(0, 2).join(' ')} exited ${code}${quiet ? '' : `: ${err.trim()}`}`));
      });
    });
  }

  async gitBytes(args) {
    this.counters.setupSpawns += 1;
    return new Promise((resolvePromise, reject) => {
      const child = spawn('git', args, { stdio: ['ignore', 'pipe', 'ignore'], shell: false, windowsHide: true });
      const chunks = [];
      child.stdout.on('data', (d) => chunks.push(d));
      child.on('error', reject);
      child.on('close', (code) => (code === 0 ? resolvePromise(Buffer.concat(chunks)) : reject(new Error(`git ${args.slice(2, 4).join(' ')} exited ${code}`))));
    });
  }

  // The code under test, cloned into a fresh home: the same isolation rule as
  // tests/verification/session-lib.sh, so the primary never runs in the
  // primary checkout.
  async cloneHome() {
    const sha = await this.git(['-C', this.root, 'rev-parse', 'HEAD']);
    const branch = await this.git(['-C', this.root, 'rev-parse', '--abbrev-ref', 'HEAD']);
    if (branch === 'HEAD') {
      await this.git(['clone', '-q', '-c', 'core.symlinks=true', this.root, this.home]);
      await this.git(['-C', this.home, 'checkout', '-q', sha]);
    } else {
      await this.git(['clone', '-q', '-c', 'core.symlinks=true', '--branch', branch, this.root, this.home]);
    }
    this.committedHooks = await this.gitBytes(['-C', this.home, 'show', 'HEAD:.claude/settings.json']).catch(() => null);
    const dirty = await this.git(['-C', this.root, 'status', '--porcelain']);
    if (dirty) {
      try {
        const patch = await this.gitBytes(['-C', this.root, 'diff', 'HEAD', '--binary']);
        if (patch.length) {
          await new Promise((res, rej) => {
            this.counters.setupSpawns += 1;
            const c = spawn('git', ['-C', this.home, 'apply'], { stdio: ['pipe', 'ignore', 'ignore'], shell: false, windowsHide: true });
            c.on('error', rej);
            c.on('close', (code) => (code === 0 ? res() : rej(new Error('apply failed'))));
            c.stdin.end(patch);
          });
          this.log('uncommitted changes from the checkout applied to the clone; untracked files are not');
        }
      } catch {
        this.log(`uncommitted changes could not be applied; the clone is ${sha} exactly`);
      }
    }
    await this.squashHistory();
    const tools = this.env.FM_DRIVE_TOOLS_DIR || join(this.root, '.tools');
    if (existsSync(tools)) {
      try { symlinkSync(realpathSync(tools), join(this.home, '.tools'), 'dir'); } catch { cpSync(tools, join(this.home, '.tools'), { recursive: true }); }
    }
    const skills = join(this.home, '.claude', 'skills');
    try {
      if (!lstatSync(skills).isSymbolicLink() || !existsSync(skills)) throw new Error('unresolved');
    } catch {
      throw new HerdrError("the clone's harness skill link does not resolve, so the primary would have no skills");
    }
    this.code = { sha, dirty: dirty !== '' };
    this.keep('code.txt', `root ${this.root}\nbranch ${branch}\ncommit ${sha}\nhome ${this.home}\n${dirty ? `uncommitted:\n${dirty}\n` : ''}`);
  }

  // Claude Code puts the home's branch, status and recent commit subjects in the primary's system
  // prompt, so a home cloned at a PR head would tell the primary what the fix under test is meant to
  // do. A fresh install shows none of that: one commit on main holding the code under test.
  async squashHistory() {
    const git = (...a) => this.git(['-C', this.home, ...a]);
    await git('remote', 'remove', 'origin');
    await git('add', '-A');
    const tree = await git('write-tree');
    const commit = await git('-c', 'user.name=firstmate', '-c', 'user.email=firstmate@example.invalid', 'commit-tree', tree, '-m', 'firstmate');
    await git('checkout', '-q', '-B', 'main', commit);
    for (const ref of (await git('for-each-ref', '--format=%(refname)')).split('\n')) {
      if (ref && ref !== 'refs/heads/main') await git('update-ref', '-d', ref);
    }
    await git('reflog', 'expire', '--expire=now', '--all');
  }

  async seedProject(name) {
    const origin = join(this.scratch, `${name}.git`);
    const seed = join(this.scratch, `${name}-seed`);
    await this.git(['init', '-q', '--bare', '-b', 'main', origin]);
    await this.git(['clone', '-q', origin, seed]);
    const cfg = (k, v) => this.git(['-C', seed, 'config', k, v]);
    await cfg('user.email', 'verify@example.invalid');
    await cfg('user.name', 'verification');
    await cfg('core.autocrlf', 'false');
    await this.git(['-C', seed, 'checkout', '-q', '-b', 'main']).catch(() => {});
    writeFileSync(join(seed, 'README.md'), `# ${name}\n\nA throwaway project for a firstmate control run.\n`);
    // A worker's shell script must run under sh after any clone, and a host with core.autocrlf=true checks out CRLF.
    writeFileSync(join(seed, '.gitattributes'), '* text=auto eol=lf\n');
    await this.git(['-C', seed, 'add', '-A']);
    await this.git(['-C', seed, 'commit', '-qm', `start the ${name} project`]);
    await this.git(['-C', seed, 'push', '-q', '-u', 'origin', 'main']);
    this.seeds[name] = await this.git(['-C', origin, 'rev-parse', 'main']);
    rmSync(seed, { recursive: true, force: true });
    this.projectOrigin = origin;
    this.projectName = name;
  }

  // Leases one standing scratch repo for this run and mirrors it under the scratch dir. The driver
  // never creates, resets or deletes a repo, and never fetches into the home's own clone.
  async provisionRemote() {
    const urls = (this.env.FM_DRIVE_REMOTE_ORIGIN ?? '').split(/\s+/).filter(Boolean);
    if (urls.length === 0) throw new Error('the trace names {{remoteOrigin}}, so FM_DRIVE_REMOTE_ORIGIN must name at least one scratch repo URL');
    const url = urls.find((u) => this.leaseRemote(u));
    if (!url) throw new Error('every remote in FM_DRIVE_REMOTE_ORIGIN is leased by another run');
    if (!mainShaFromLsRemote(await this.git(['ls-remote', url, 'refs/heads/main']).catch(() => ''))) {
      this.releaseRemoteLease();
      throw new Error(`cannot read main of the scratch repo ${url}`);
    }
    const mirror = join(this.scratch, 'remote-mirror.git');
    await this.git(['init', '-q', '--bare', mirror]);
    this.remote = { ...this.remote, url, mirror };
  }

  leaseRemote(url) {
    const lease = join(tmpdir(), `fm-drive-remote-${createHash('sha1').update(url).digest('hex').slice(0, 16)}.lease`);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = openSync(lease, 'wx');
        writeFileSync(fd, `${process.pid}\n`);
        closeSync(fd);
        this.remote = { lease };
        return true;
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        const pid = Number.parseInt(readFileSync(lease, 'utf8'), 10);
        try { process.kill(pid, 0); return false; } catch { rmSync(lease, { force: true }); }
      }
    }
    return false;
  }

  releaseRemoteLease() {
    if (this.remote?.lease) rmSync(this.remote.lease, { force: true });
  }

  mirrorGit(args) {
    return this.git(['-C', this.remote.mirror, ...args], { counter: 'gitSpawns' });
  }

  async fetchRemoteMain() {
    await this.mirrorGit(['fetch', '-q', '--no-tags', this.remote.url, '+refs/heads/main:refs/heads/main']);
    return this.mirrorGit(['rev-parse', 'main']);
  }

  async remoteAhead(base) {
    const sha = await this.fetchRemoteMain();
    if (sha === base) return { sha, count: 0, merged: 0 };
    const since = (await this.mirrorGit(['rev-list', `${base}..${sha}`])).split('\n').filter(Boolean);
    const merged = await this.mergedPulls().then((prs) => mergedPrCount(prs, since), () => null);
    return { sha, count: since.length, merged };
  }

  mergedPulls() {
    const bin = this.env.FM_DRIVE_GH || 'gh';
    const args = ['pr', 'list', '--repo', githubRepo(this.remote.url), '--state', 'merged', '--base', 'main', '--limit', '30', '--json', 'number,mergeCommit,headRefOid'];
    this.counters.gitSpawns += 1;
    return new Promise((resolvePromise, reject) => {
      const child = /\.(?:mjs|cjs|js)$/.test(bin)
        ? spawn(process.execPath, [bin, ...args], { env: this.env, stdio: ['ignore', 'pipe', 'ignore'], shell: false, windowsHide: true })
        : spawn(bin, args, { env: this.env, stdio: ['ignore', 'pipe', 'ignore'], shell: false, windowsHide: true });
      let out = '';
      child.stdout.on('data', (d) => { out += d; });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code !== 0) return reject(new Error(`gh exited ${code}`));
        try { resolvePromise(JSON.parse(out)); } catch (err) { reject(err); }
      });
    });
  }

  launchLine() {
    const flags = `--dangerously-skip-permissions --model ${this.model}`;
    const home = this.home;
    const cfg = this.claudeConfigDir;
    const mark = `${this.shell === 'cmd' ? ' & rem' : ' #'} ${launchMark(this.launches)}`;
    if (this.shell === 'pwsh') {
      return `if ($env:FM_PANE_PATH) { $env:Path = $env:FM_PANE_PATH }; $env:CLAUDE_CONFIG_DIR = '${cfg.replace(/'/g, "''")}'; Set-Location '${home.replace(/'/g, "''")}'; claude ${flags}${mark}`;
    }
    if (this.shell === 'cmd') {
      return `set "PATH=%FM_PANE_PATH%" && set "CLAUDE_CONFIG_DIR=${cfg}" && cd /d "${home}" && claude ${flags}${mark}`;
    }
    if (this.shell === 'git-bash') {
      return `export CLAUDE_CONFIG_DIR='${cfg.replace(/'/g, "'\\''")}'; cd "$(cygpath -u '${home.replace(/'/g, "'\\''")}')" && claude ${flags}${mark}`;
    }
    return `export PATH="$FM_PANE_PATH"; export CLAUDE_CONFIG_DIR='${cfg.replace(/'/g, "'\\''")}'; cd '${home.replace(/'/g, "'\\''")}' && claude ${flags}${mark}`;
  }

  loadedContext() {
    return this.launches ? measureLoadedContext(this.claudeConfigDir, this.env) : 'not launched';
  }

  async fidelity() {
    if (this.committedHooks === undefined) {
      this.committedHooks = await this.gitBytes(['-C', this.home, 'show', 'HEAD:.claude/settings.json']).catch(() => null);
    }
    let settings = null;
    try { settings = readFileSync(join(this.home, '.claude', 'settings.json')); } catch {}
    const same = this.committedHooks === null ? settings === null : settings !== null && this.committedHooks.equals(settings);
    let captainMd = 'untouched';
    try {
      const { mtimeMs } = statSync(join(this.home, 'data', 'captain.md'));
      captainMd = this.firstSaidAt !== undefined && mtimeMs >= this.firstSaidAt ? 'written-after-say' : 'present';
    } catch {}
    return {
      claudeConfig: measureClaudeConfig(this.claudeConfigDir, this.home, this.env),
      hooks: same ? 'repo' : 'modified',
      captainMd,
      model: this.model,
    };
  }

  async launch() {
    const t0 = Date.now();
    this.primaryPid = null;
    this.launches += 1;
    this.readyLaunch = null;
    this.signals.shellDead = null;
    await this.herdr.call('pane.send_input', { pane_id: this.paneId, text: this.launchLine(), keys: ['enter'] });
    await this.awaitReady();
    this.readyLaunch = this.launches;
    this.watchDialogs();
    return Date.now() - t0;
  }

  async foreground() {
    const info = await this.herdr.call('pane.process_info', { pane_id: this.paneId });
    return info.process_info?.foreground_processes ?? [];
  }

  lockText() {
    return readHomeStateFile(this.home, '.lock');
  }

  /** @returns {Promise<import('./predicates.mjs').Baseline>} */
  async baseline(wantRemote = false) {
    const at = Date.now();
    const lines = readDeliveries(this.home);
    const remoteSha = wantRemote && this.remote ? await this.fetchRemoteMain() : null;
    return { at, lock: this.lockText(), deliveries: countLines(lines), firstDelivery: lines[0] ?? null, remoteSha };
  }

  sessionStartCompleteText() {
    return readHomeStateFile(this.home, '.session-start-complete');
  }

  homeOperable() {
    return homeIsOperable(this.home);
  }

  async paneText(source = 'visible', lines) {
    const r = await this.herdr.call('pane.read', { pane_id: this.paneId, source, ...(lines ? { lines } : {}) });
    return r.read?.text ?? '';
  }

  async keys(...keys) {
    await this.herdr.call('pane.send_input', { pane_id: this.paneId, keys });
  }

  // Claude's folder-trust dialog defaults to "No, exit"; Enter only after the cursor is on Yes.
  async answerDialog(text) {
    const cursorOnNo = /❯\s*No/.test(text);
    if (isTrustPrompt(text)) {
      this.snapshot('trust-prompt', text);
      this.trustSeenAt ??= Date.now();
      if (Date.now() - this.trustSeenAt > this.trustBoundMs) {
        this.snapshot('trust-prompt-stuck', text);
        throw new HerdrError('the primary stayed on the folder trust dialog');
      }
      if (/❯\s*Yes/.test(text)) {
        await this.keys('enter');
        return true;
      }
      await this.keys('down');
      return true;
    }
    this.trustSeenAt = null;
    if (/Yes, I accept/.test(text) && /[Bb]ypass [Pp]ermissions/.test(text)) {
      this.snapshot('bypass-prompt', text);
      if (cursorOnNo) { await this.keys('down'); await sleep(250); }
      await this.keys('enter');
      return true;
    }
    if (/Select login method/.test(text)) {
      this.snapshot('login-prompt', text);
      throw new HerdrError('claude opened its first-run login dialog in the pane; the throwaway CLAUDE_CONFIG_DIR did not skip onboarding (host claude.ai login was not inherited, and CLAUDE_CODE_OAUTH_TOKEN is missing)');
    }
    if (/Light mode \(ANSI colors only\)/.test(text)) {
      this.snapshot('theme-prompt', text);
      await this.keys('enter');
      return true;
    }
    return false;
  }

  // After ready, folder trust can still appear (ready can fire on the
  // splash). Poll so waitUntil does not spend a step budget on "No, exit".
  // A stuck prompt sets signals.blocked and fails the step.
  watchDialogs() {
    if (this.dialogPoll) return;
    this.dialogPoll = setInterval(async () => {
      if (this.closed || this.dialogBusy) return;
      this.dialogBusy = true;
      try {
        const text = await this.paneText().catch(() => '');
        if (!text) return;
        try {
          await this.answerDialog(text);
        } catch (err) {
          this.signals.blocked = err.message;
        }
      } finally {
        this.dialogBusy = false;
      }
    }, 2000);
    this.dialogPoll.unref?.();
  }

  // Ready can fire on the splash before session start takes the helm; sayWhenOperable waits for that.
  async awaitReady() {
    const deadline = Date.now() + this.readyMs;
    let sawClaude = false;
    let tick = 0;
    while (Date.now() < deadline) {
      const lock = this.lockText();
      const lockFresh = lock !== null && lock !== this.lockBaseline;
      const text = await this.paneText();
      if (await this.answerDialog(text)) { await sleep(400); continue; }
      const prompted = /bypass permissions on/.test(text);
      if (atShellPrompt(text) && (sawClaude || atShellPrompt(afterLaunch(text, this.launches)))) {
        this.snapshot('exited-before-ready', text);
        throw new HerdrError(`the primary exited before it was ready. Its pane shows: ${lastLines(text)}`);
      }
      // On the cli transport each process-list ask is a process, so it is asked only when it can decide something.
      if (lockFresh || prompted || tick % PROCESS_POLL_EVERY_N_TICKS === 0) {
        const fg = await this.foreground();
        const claude = fg.find((p) => /claude/i.test(p.name || '') || /claude/i.test(p.argv?.[0] || ''));
        if (claude) {
          sawClaude = true;
          if (lockFresh || prompted) {
            this.primaryPid = claude.pid;
            this.lockAtReady = lock;
            this.snapshot('ready', text);
            return;
          }
        } else if (sawClaude) {
          // Only a claude that reached the foreground and left it has exited;
          // one still starting behind its echoed launch line has not.
          this.snapshot('exited-before-ready', text);
          throw new HerdrError(`the primary exited before it was ready. Its pane shows: ${lastLines(text)}`);
        }
      }
      tick += 1;
      await sleep(1000);
    }
    const text = await this.paneText().catch(() => '');
    this.snapshot('not-ready', text);
    throw new HerdrError(`the primary did not become ready within ${Math.round(this.readyMs / 1000)} s. Its pane shows: ${lastLines(text)}`);
  }

  // The first say waits for an operable home so a step budget does not start during splash.
  // If the splash is idle and session-start is not in the pane, the hook
  // stood down and the first say is what starts session-start; send it and
  // keep waiting for the lock. If the pane already shows fm-session-start
  // (including a persistent-cd denial), leave it alone and wait.
  async sayWhenOperable(text, withholdReason = async () => null) {
    const t0 = Date.now();
    const deadline = t0 + this.operableBudgetMs;
    let sayMs = 0;
    let said = false;
    let withheld = null;
    const send = async () => {
      if (said || text === '') return;
      said = true;
      withheld = await withholdReason();
      if (!withheld) sayMs = await this.say(text);
    };
    const done = () => ({ sayMs, withheld, operableMs: Math.max(0, Date.now() - t0 - sayMs) });

    while (Date.now() < deadline) {
      const pane = await this.paneText().catch(() => '');
      if (await this.answerDialog(pane)) { await sleep(400); continue; }
      if (this.homeOperable()) {
        if (!said) await send();
        return done();
      }
      if (atShellPrompt(pane) && (this.primaryPid || atShellPrompt(afterLaunch(pane, this.launches)))) {
        this.snapshot('exited-before-operable', pane);
        throw new HerdrError(`the primary exited before the home was operable. Its pane shows: ${lastLines(pane)}`);
      }
      if (isSessionStartBusy(pane)) {
        await sleep(1000);
        continue;
      }
      await send();
      if (withheld) return done();
      await sleep(1000);
    }
    if (this.homeOperable()) {
      if (!said) await send();
      return done();
    }
    const pane = await this.paneText().catch(() => '');
    this.snapshot('not-operable', pane);
    throw new HerdrError(`the home did not become operable within ${Math.round(this.operableBudgetMs / 1000)} s. Its pane shows: ${lastLines(pane)}`);
  }

  async liveness() {
    if (this.signals.shellDead) return { alive: false, reason: this.signals.shellDead };
    if (this.primaryPid) {
      try { process.kill(this.primaryPid, 0); return { alive: true, reason: `pid ${this.primaryPid}` }; } catch { return { alive: false, reason: `pid ${this.primaryPid} is gone` }; }
    }
    const fg = await this.foreground().catch(() => null);
    if (fg === null) return { alive: true, reason: 'herdr did not answer; assuming alive' };
    const alive = fg.some((p) => /claude/i.test(p.name || ''));
    return { alive, reason: alive ? 'claude in the foreground' : `foreground is ${fg.map((p) => p.name).join(',') || 'empty'}` };
  }

  // The one writer of turn spans. A span opens on the first working observation after a rest and
  // closes on the next rest; later working observations never move its start.
  noteTurn(status, at, source = 'event') {
    try { appendFileSync(join(this.evidenceDir, 'primary-turns.log'), `${new Date(at).toISOString()}\t${source}\t${status}\n`); } catch {}
    const s = this.signals;
    if (status === 'working') {
      s.startedAt ??= at;
      s.restSince = null;
    } else if (REST_STATUSES.includes(status)) {
      if (s.startedAt !== null) s.turns.push({ startedAt: s.startedAt, restAt: at });
      s.startedAt = null;
      s.restSince ??= at;
    }
  }

  async awaitRest(budgetMs) {
    const t0 = Date.now();
    for (;;) {
      this.noteTurn(await this.primaryStatus(), Date.now(), 'rest-gate');
      const rest = this.signals.restSince;
      if (rest !== null && Date.now() - rest >= REST_SETTLE_MS) return { ok: true, waitedMs: Date.now() - t0 };
      if (Date.now() - t0 >= budgetMs) return { ok: false, waitedMs: Date.now() - t0 };
      await sleep(1000);
    }
  }

  watchPrimaryStatus() {
    const apply = (status) => {
      this.noteTurn(status, Date.now());
      this.signals.status = status;
      if (status === 'blocked') {
        // A persistent-cd denial of `cd ... && fm-session-start` is not a
        // parked captain question; the primary retries without cd.
        this.paneText().then((text) => {
          this.signals.blocked = isSessionStartBusy(text)
            ? null
            : 'herdr reports the primary blocked on a question';
        }).catch(() => {
          this.signals.blocked = 'herdr reports the primary blocked on a question';
        });
      } else {
        this.signals.blocked = null;
      }
      // Rare, event-driven dead-primary check: unknown status plus a shell
      // prompt. Not a 1 s pane-read loop. Until the latest launch is ready the
      // pane still shows the shell that launches claude, so a read taken
      // then proves nothing.
      if (status === 'unknown' && this.paneId) {
        const launch = this.readyLaunch;
        this.paneText().then((text) => {
          if (launch !== null && launch === this.readyLaunch && atShellPrompt(text)) this.signals.shellDead = 'the pane returned to a shell prompt';
        }).catch(() => {});
      }
    };
    const handle = this.herdr.subscribe([{ type: 'pane.agent_status_changed', pane_id: this.paneId }], (msg) => {
      if (msg.data?.pane_id === this.paneId && msg.data?.agent_status) apply(msg.data.agent_status);
    });
    if (!handle) {
      const poll = async () => {
        try {
          const r = await this.herdr.call('pane.get', { pane_id: this.paneId });
          apply(r.pane?.agent_status ?? 'unknown');
        } catch { /* keep the last known status */ }
      };
      poll();
      this.statusPoll = setInterval(poll, 10_000);
    }
  }

  async fetchHerdr(kind, snap, paneIds) {
    if (kind === 'tabs') {
      const r = await this.herdr.call('tab.list');
      snap.herdr.tabLabels = (r.tabs ?? []).map((t) => t.label);
      snap.herdr.tabs = r.tabs ?? [];
    } else if (kind === 'turn') {
      this.noteTurn(await this.primaryStatus(), Date.now(), 'fetch');
    } else if (kind === 'panes') {
      snap.herdr.panes = {};
      for (const id of paneIds) {
        const answers = await this.herdr.call('pane.get', { pane_id: id }).then(() => true, () => false);
        snap.herdr.panes[id] = answers ? { agent: await this.herdr.call('agent.get', { target: id }).then((r) => r?.agent?.agent || null, () => null) } : null;
      }
    }
  }

  async say(text) {
    const t0 = Date.now();
    this.firstSaidAt ??= t0;
    this.captainLog.push(`${new Date().toISOString()}\t${text}`);
    appendFileSync(join(this.evidenceDir, 'captain.log'), `${this.captainLog.at(-1)}\n`);
    if (this.signals.blocked) {
      const pane = await this.paneText().catch(() => '');
      if (isSessionStartBusy(pane)) {
        this.signals.blocked = null;
      } else {
        // A primary parked on a question takes a menu choice, not text; dismiss
        // the question first, as a captain who wants to say something else would.
        this.snapshot('dismissed-question', pane);
        await this.keys('escape');
        await sleep(800);
        this.signals.blocked = null;
      }
    }
    await this.herdr.call('pane.send_input', { pane_id: this.paneId, text, keys: ['enter'] });
    return Date.now() - t0;
  }

  // Claude's "Background work is running" exit dialog: Enter accepts its first option, Exit and stop tasks.
  async exitToPrompt(budgetMs = 90_000) {
    const already = await this.paneText().catch(() => '');
    if (atShellPrompt(already)) return true;
    const deadline = Date.now() + budgetMs;
    await this.herdr.call('pane.send_input', { pane_id: this.paneId, text: '/exit', keys: ['enter'] });
    let confirmed = false;
    let lastRead = 0;
    while (Date.now() < deadline) {
      const l = await this.liveness();
      if (!l.alive) return true;
      if (Date.now() - lastRead >= 1500) {
        lastRead = Date.now();
        const text = await this.paneText().catch(() => '');
        if (atShellPrompt(text)) return true;
        if (!confirmed && /Background work is running/.test(text)) {
          this.snapshot('exit-dialog', text);
          await this.keys('enter');
          confirmed = true;
        }
      }
      await sleep(250);
    }
    return false;
  }

  // The lock identity is captured before /exit so lock.rotated has a baseline.
  async relaunch() {
    const t0 = Date.now();
    this.lockBaseline = this.lockText();
    this.signals.shellDead = null;
    this.trustSeenAt = null;
    this.snapshot('before-relaunch', await this.paneText().catch(() => ''));
    const exited = await this.exitToPrompt();
    if (!exited) throw new HerdrError('the primary did not exit on /exit within 90 s, so no restart could happen');
    this.signals.blocked = null;
    await this.launch();
    return Date.now() - t0;
  }

  keep(name, text) {
    try { writeFileSync(join(this.evidenceDir, name), text); } catch {}
  }

  snapshot(label, text) {
    const stamp = new Date().toISOString().slice(11, 19).replace(/:/g, '');
    this.keep(`pane-${stamp}-${label}.txt`, text);
  }

  async primaryStatus() {
    try { return (await this.herdr.call('pane.get', { pane_id: this.paneId })).pane?.agent_status ?? 'unknown'; } catch { return 'unknown'; }
  }

  async snapshotAll(label, snap) {
    try { this.snapshot(label, await this.paneText()); } catch {}
    for (const id of snap ? recordedPaneIds(snap) : []) {
      try {
        const r = await this.herdr.call('pane.read', { pane_id: id, source: 'visible' });
        this.snapshot(`${label}-worker-${id.replace(/[^A-Za-z0-9_-]/g, '_')}`, r.read?.text ?? '');
      } catch {}
    }
  }

  noteTaskIds(snap) {
    for (const id of snap.taskIds) {
      this.seenTaskIds.add(id);
      const t = snap.meta[id]?.tasktmp;
      if (t) this.taskTmps.add(t);
    }
    for (const name of snap.lockDebris) {
      const id = name.match(/^\.meta-(.+)\.lock$/)?.[1];
      if (id && !this.spawnLocks.has(id)) this.spawnLocks.set(id, { id, heldAt: snap.nowMs, releasedAt: null });
    }
    for (const s of this.spawnLocks.values()) {
      if (s.releasedAt === null && !snap.lockDebris.includes(`.meta-${s.id}.lock`)) s.releasedAt = snap.nowMs;
    }
  }

  spawnTimes() {
    return [...this.spawnLocks.values()].map((s) => ({ id: s.id, heldAt: new Date(s.heldAt).toISOString(), ms: s.releasedAt === null ? null : s.releasedAt - s.heldAt }));
  }

  removeTaskTmps() {
    const root = realpathSafe(tmpdir());
    for (const t of this.taskTmps) {
      if (realpathSafe(t).startsWith(root + sep)) { try { rmSync(t, { recursive: true, force: true }); } catch {} }
    }
  }

  async close({ keepEvidence = true } = {}) {
    if (this.closed) return 0;
    this.closed = true;
    this.releaseRemoteLease();
    const t0 = Date.now();
    if (this.statusPoll) clearInterval(this.statusPoll);
    if (this.dialogPoll) clearInterval(this.dialogPoll);
    if (!this.herdr) {
      if (keepEvidence) this.archive();
      else if (this.evidenceCreated) rmSync(this.evidenceDir, { recursive: true, force: true });
      this.removeScratch();
      return Date.now() - t0;
    }
    const keep = this.env.FM_DRIVE_KEEP === '1';
    try { this.snapshot('final', await this.paneText()); } catch {}
    if (!keep) {
      try {
        if ((await this.liveness()).alive) {
          const exited = await this.exitToPrompt(60_000);
          if (!exited) this.log('the primary did not exit on /exit within 60 s; closing its workspace anyway');
        }
      } catch { /* closing the workspace ends it regardless */ }
      await this.stopWatcher();
      await this.closeTaskWorkspaces();
      try { await this.herdr.call('workspace.close', { workspace_id: this.workspaceId }); } catch {}
      await this.destroyPools();
    }
    this.archive();
    if (!keep) { this.removeScratch(); this.removeTaskTmps(); }
    await this.herdr.close({ keepLogAt: join(this.evidenceDir, 'herdr-server.log') });
    return Date.now() - t0;
  }

  async stopWatcher() {
    let pid;
    try { pid = Number.parseInt(readFileSync(join(this.home, 'state', '.watch.lock', 'pid'), 'utf8').trim(), 10); } catch { return; }
    if (!(pid > 1)) return;
    const outcome = await stopPid(pid, this.env);
    this.keep('watcher.txt', `pid ${pid} ${outcome}\n`);
    this.log(`the home's watcher, pid ${pid}, ${outcome}`);
  }

  async closeTaskWorkspaces() {
    let tabs = [];
    try { tabs = (await this.herdr.call('tab.list')).tabs ?? []; } catch { return; }
    const want = new Set([...this.seenTaskIds].map((id) => `fm-${id}`));
    for (const t of tabs) {
      if (!want.has(t.label)) continue;
      try { await this.herdr.call('tab.close', { tab_id: t.tab_id }); } catch {}
      if (t.workspace_id !== this.workspaceId && !this.baselineWorkspaces.has(t.workspace_id)) {
        try { await this.herdr.call('workspace.close', { workspace_id: t.workspace_id }); } catch {}
      }
    }
  }

  async destroyPools() {
    const root = join(homedir(), '.treehouse');
    let pools = [];
    try { pools = readdirSync(root); } catch { return; }
    const homeReal = safeReal(this.home);
    for (const pool of pools) {
      const poolDir = join(root, pool);
      let mine = false;
      for (const slot of safeList(poolDir).filter((d) => /^\d/.test(d))) {
        for (const wt of safeList(join(poolDir, slot))) {
          const gitFile = join(poolDir, slot, wt, '.git');
          let target = '';
          try {
            const st = lstatSync(gitFile);
            target = st.isDirectory() ? gitFile : (readFileSync(gitFile, 'utf8').match(/gitdir:\s*(.*)/)?.[1] ?? '');
          } catch { continue; }
          if (target && safeReal(target).toLowerCase().startsWith(homeReal.toLowerCase() + sep)) { mine = true; break; }
        }
        if (mine) break;
      }
      if (!mine) continue;
      await new Promise((res) => {
        this.counters.cleanupSpawns += 1;
        const c = spawn('treehouse', ['destroy', poolDir, '--all', '--include-unlanded', '--include-in-use', '--yes'], { stdio: 'ignore', shell: false, windowsHide: true, env: { ...this.env, PATH: this.panePath() } });
        c.on('error', () => res());
        c.on('close', () => res());
      });
      try {
        rmSync(poolDir, { recursive: true, force: true });
        this.log(`removed the treehouse pool ${pool} this run created`);
      } catch (err) {
        this.log(`left the treehouse pool ${pool} this run created, because ${err.code}: a process still holds it open`);
      }
    }
  }

  archive() {
    for (const d of ['state', 'data']) {
      copyTreeBestEffort(join(this.home, d), join(this.evidenceDir, 'home', d));
    }
    if (this.claudeConfigDir) {
      try { archiveClaudeConfig(this.claudeConfigDir, join(this.evidenceDir, 'claude-config')); } catch {}
    }
  }

  removeScratch() {
    try { rmSync(this.scratch, { recursive: true, force: true }); } catch {}
  }
}

// OWNER/REPO for a GitHub URL; any other origin is passed to gh as given.
export function githubRepo(url) {
  return url.match(/github\.com[/:]([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/)?.[1] ?? url;
}

function safeList(p) {
  try { return readdirSync(p); } catch { return []; }
}
function safeReal(p) {
  try { return realpathSync(p); } catch { return p; }
}
const realpathSafe = safeReal;

function readHomeStateFile(home, name) {
  try { return readFileSync(join(home, 'state', name), 'utf8').trim() || null; } catch { return null; }
}

// cpSync kills the process on Windows (node 24) when an entry vanishes mid-copy,
// which the watcher's lock-owner directories do; try/catch cannot stop that.
export function copyTreeBestEffort(src, dst, { beforeEntry = () => {} } = {}) {
  const walk = (rel) => {
    let names;
    try { names = readdirSync(join(src, rel)); mkdirSync(join(dst, rel), { recursive: true }); } catch { return; }
    for (const name of names) {
      const child = rel ? `${rel}/${name}` : name;
      beforeEntry(child);
      try {
        const st = lstatSync(join(src, child));
        if (st.isDirectory()) walk(child);
        else if (st.isSymbolicLink()) symlinkSync(readlinkSync(join(src, child)), join(dst, child));
        else if (st.isFile()) copyFileSync(join(src, child), join(dst, child));
      } catch {}
    }
  };
  walk('');
}

// fm-watch.sh records its MSYS pid on Windows, which process.kill cannot reach;
// Git for Windows' own kill.exe can.
function signaller(pid, env) {
  if (process.platform !== 'win32') {
    return (sig) => { try { process.kill(pid, sig === '0' ? 0 : `SIG${sig}`); return true; } catch { return false; } };
  }
  const kill = msysKill(env);
  return kill && ((sig) => spawnSync(kill, [`-${sig}`, String(pid)], { stdio: 'ignore', windowsHide: true }).status === 0);
}

function msysKill(env) {
  for (const dir of (env.PATH ?? env.Path ?? '').split(delimiter)) {
    if (!dir || !existsSync(join(dir, 'git.exe'))) continue;
    for (const up of [['..'], ['..', '..']]) {
      const kill = join(dir, ...up, 'usr', 'bin', 'kill.exe');
      if (existsSync(kill)) return kill;
    }
  }
  return null;
}

export async function stopPid(pid, env) {
  const send = signaller(pid, env);
  if (!send) return 'not stopped: no kill.exe beside git on PATH';
  send('TERM');
  for (let i = 0; i < 25; i++) {
    if (!send('0')) return 'stopped';
    await sleep(200);
  }
  return 'still running 5 s after TERM';
}

export function homeIsOperable(home) {
  return readHomeStateFile(home, '.lock') !== null || readHomeStateFile(home, '.session-start-complete') !== null;
}

// Pane is busy with session-start, including a persistent-cd hook denial of
// `cd ... && fm-session-start`. Not a parked captain question.
export function isSessionStartBusy(text) {
  return /fm-session-start/.test(String(text || ''));
}

const launchMark = (n) => `fm-drive launch ${n}`;

// The pane text after launch n's echoed line, or '' until it is echoed. A
// relaunch types into a pane that still shows the last launch and the prompt
// it returned to. The pane wraps long lines, so the mark may span a newline.
export function afterLaunch(text, n) {
  const m = text.match(new RegExp(`${launchMark(n).split('').join('\\n?')}(?!\\n?\\d)`));
  return m ? text.slice(m.index + m[0].length) : '';
}

export function lastLines(text, n = 6) {
  return text.split('\n').filter((l) => /[A-Za-z]/.test(l)).slice(-n).map((l) => l.replace(/\s+/g, ' ').trim()).join(' | ').slice(0, 600);
}
