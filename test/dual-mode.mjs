/**
 * Dual-mode behavior test: verifies BOTH the native additionalWritableRoots
 * path (DSH >= 0.2.3, registerWritableRoot present) and the preserved legacy
 * re-root fallback (older DSH, no registerWritableRoot).
 * Run: node test/dual-mode.mjs
 */
import { apply } from '../lib/index.js';
import { join } from 'node:path';
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import os from 'node:os';

// Isolate config + create real dirs (the plugin registers realpathSync.native
// spellings, so assertions compare against the physical path — on a short-name
// host such as CI's C:\Users\RUNNER~1\..., the two differ).
const phys = (p) => realpathSync.native(p);
const TMP = mkdtempSync(join(os.tmpdir(), 'mf-dual-'));
process.env.DSH_HOME = TMP;
const WS = join(TMP, 'primary');
const SEC = join(TMP, 'secondary');
const SEC2 = join(TMP, 'secondary-2');
for (const dir of [WS, SEC, SEC2]) mkdirSync(dir);
const CFG_DIR = join(TMP, 'storages', 'multi-folder');
const CFG_NAME = WS.replace(/[^a-z0-9]+/gi, '-').toLowerCase() + '.json';
const CFG_PATH = join(CFG_DIR, CFG_NAME);

const assert = (cond, msg) => {
  if (!cond) {
    console.error('FAIL:', msg);
    process.exit(1);
  }
};

/** POSIX-aware normalize that keeps the leading slash. */
const normalize = (p) => {
  const isAbs = p.startsWith('/');
  const parts = String(p).replace(/\\/g, '/').split('/');
  const out = [];
  for (const part of parts) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (out.length > 0 && out[out.length - 1] !== '..') out.pop();
      else out.push('..');
    } else {
      out.push(part);
    }
  }
  const joined = out.join('/');
  if (/^[A-Za-z]:/.test(p)) return joined.replace(/\//g, '\\');
  return (isAbs ? '/' : '') + joined;
};
const configKey = (target) => String(target.processPath ?? target.displayPath).replace(/\\/g, '/').toLowerCase();
const nextPassthrough = async () => 'PASSTHROUGH';
const enterWith = (messages) => async () => ({ kind: 'enter', messages });

/** Build one plugin instance with a given sandboxPolicy mock; returns its hooks. */
const makeHost = (native, platform, provider) => {
  // supportsExtraRoots is captured at apply() time from process.platform, so
  // override it only across apply() and restore before any command runs.
  const savedPlatform = process.platform;
  if (platform !== undefined) Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  try {
  const listeners = new Map();
  const sections = [];
  const writes = [];
  const edits = [];
  const grantCalls = [];
  const releaseCalls = [];
  const configStore = new Map();
  let commandDef = null;

  const session = { id: 's1', header: { cwd: WS } };
  const agent = { session, id: 's1' };

  const fsMock = {
    async resolve(path, opts) {
      const key = normalize(path);
      const isRel = !path.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(path);
      const full = opts && opts.cwd && isRel ? normalize(opts.cwd + '/' + path) : key;
      return { displayPath: path, targetKey: full, processPath: full };
    },
    processPath(target) {
      return target.processPath;
    },
    async readText(target) {
      const entry = configStore.get(configKey(target));
      if (entry !== undefined) return JSON.stringify(entry);
      throw new Error('no such file');
    },
    async writeText(target, content, expected, signal, policy) {
      writes.push({ path: String(target.processPath ?? target.displayPath), content, policy });
      const path = String(target.processPath ?? target.displayPath).replace(/\\/g, '/');
      if (path.includes('storages/multi-folder/')) configStore.set(configKey(target), JSON.parse(content));
      return { operation: 'create', version: 'v1', before: null, after: content };
    },
    async editText(target, edit, expected, signal, policy) {
      edits.push({ path: String(target.processPath ?? target.displayPath), policy });
      return { before: edit.oldString, after: edit.newString };
    },
  };

  const sandboxPolicy = {
    resolve(request) {
      const sid = request && request.session ? String(request.session.id) : undefined;
      return { mode: 'workspace-write', workspaceRoot: WS, ...(sid ? { sessionId: sid } : {}) };
    },
  };
  if (native) {
    sandboxPolicy.registerWritableRoot = (sess, dir) => {
      grantCalls.push({ sid: String(sess.id), dir });
      return () => releaseCalls.push({ sid: String(sess.id), dir });
    };
  }

  apply({
    fs: fsMock,
    sandboxPolicy,
    systemPrompt: {
      section(section) {
        sections.push(section);
        return () => {};
      },
    },
    emit() {},
    get(name) {
      // `sandbox` 是能力契约的读取点（provider.supportsExtraRoots）；其余服务不模拟。
      return name === 'sandbox' ? provider : undefined;
    },
    provide() {
      return () => {};
    },
    inject(names, callback) {
      if (names.includes('commands')) {
        return callback({ commands: { register(def) { commandDef = def; return () => {}; } } });
      }
      return () => {};
    },
    on(event, fn) {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
      return () => {};
    },
  });
  return { listeners, sections, writes, edits, grantCalls, releaseCalls, configStore, session, agent, getCommandDef: () => commandDef };
  } finally {
    if (platform !== undefined) Object.defineProperty(process, 'platform', { value: savedPlatform, configurable: true });
  }
};

// ---------------------------------------------------------------------------
// NATIVE MODE (registerWritableRoot present)
// ---------------------------------------------------------------------------
/** Run one assertion block under a fixed `process.platform` (the capability gate is read lazily). */
const withPlatform = async (platform, fn) => {
  const saved = process.platform;
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  try {
    return await fn();
  } finally {
    Object.defineProperty(process, 'platform', { value: saved, configurable: true });
  }
};

await withPlatform('linux', async () => {
  const h = makeHost(true);
  const { listeners, sections, writes, grantCalls, releaseCalls, session, agent } = h;
  const sectionText = sections[0].text;
  const commandHandler = h.getCommandDef() && h.getCommandDef().handler;
  assert(commandHandler, 'native: command registered');

  const setResult = await commandHandler({ commandId: 'c1', agent, rawInput: 'set "' + SEC + '"', signal: undefined });
  assert(setResult.kind === 'success', 'native: set succeeds: ' + JSON.stringify(setResult));
  assert(setResult.text.includes(SEC), 'native: set result lists dir');

  const text = sectionText({ agent });
  assert(text.includes('registered for this session'), 'native: prompt says roots registered');
  assert(!text.includes('only ONE root'), 'native: prompt drops single-root warning');
  assert(!text.includes('git -C'), 'native: prompt drops git -C warning');
  assert(!text.includes('On Windows these extra grants'), 'native: prompt drops the old Windows caveat');
  assert(text.includes('sandboxed commands'), 'native: prompt claims process-level coverage');

  const created = listeners.get('agent/created')[0];
  await created({ agent });
  assert(grantCalls.length === 1, 'native: one grant on agent/created');
  assert(grantCalls[0].sid === 's1' && grantCalls[0].dir === phys(SEC), 'native: grant uses physical dir');

  const execWrite = listeners.get('tools/execute')[0];
  await execWrite({ name: 'read', arguments: {}, agent, signal: undefined }, nextPassthrough);
  assert(grantCalls.length === 1, 'native: unchanged config does not re-register');

  await commandHandler({ commandId: 'c2', agent, rawInput: 'add "' + SEC2 + '"', signal: undefined });
  await execWrite({ name: 'read', arguments: {}, agent, signal: undefined }, nextPassthrough);
  assert(releaseCalls.length === 1 && releaseCalls[0].dir === phys(SEC), 'native: old grant released on change');
  assert(grantCalls.length === 3, 'native: two grants after change');

  const guard = await execWrite(
    { name: 'write', arguments: { file_path: CFG_PATH, content: 'x' }, agent, signal: undefined },
    nextPassthrough,
  );
  assert(guard !== 'PASSTHROUGH' && guard.isError === true, 'native: config write blocked');
  assert(guard.content[0].text.includes('managed by the dsh-multi-folder plugin'), 'native: guard explains why');

  const ordinary = await execWrite(
    { name: 'write', arguments: { file_path: join(TMP, 'a.txt'), content: 'hi' }, agent, signal: undefined },
    nextPassthrough,
  );
  assert(ordinary === 'PASSTHROUGH', 'native: ordinary write passes through');
  const shell = await execWrite(
    { name: 'bash', arguments: { command: 'echo hi', workdir: WS }, agent, signal: undefined },
    nextPassthrough,
  );
  assert(shell === 'PASSTHROUGH', 'native: shell passes through');

  const before = releaseCalls.length;
  listeners.get('agent/disposed')[0]({ agent });
  assert(releaseCalls.length === before + 2, 'native: disposed releases both grants');

  console.log('dual-mode: native assertions passed');
});

// ---------------------------------------------------------------------------
// FALLBACK MODE (no registerWritableRoot) — legacy re-root preserved
// ---------------------------------------------------------------------------
await withPlatform('linux', async () => {
  const h = makeHost(false);
  const { listeners, sections, writes, edits, session, agent } = h;
  const sectionText = sections[0].text;
  const commandHandler = h.getCommandDef() && h.getCommandDef().handler;
  assert(commandHandler, 'fallback: command registered');

  await commandHandler({ commandId: 'c1', agent, rawInput: 'set "' + SEC + '"', signal: undefined });
  const text = sectionText({ agent });
  assert(text.includes('only ONE root'), 'fallback: prompt keeps single-root warning');
  assert(text.includes('git -C'), 'fallback: prompt keeps git -C warning');
  assert(text.includes('MUST set `workdir`'), 'fallback: prompt keeps workdir requirement');

  const execWrite = listeners.get('tools/execute')[0];
  const writeOut = await execWrite(
    { name: 'write', arguments: { file_path: SEC + '/a.txt', content: 'hi' }, agent, signal: undefined },
    nextPassthrough,
  );
  assert(writeOut !== 'PASSTHROUGH', 'fallback: secondary write is intercepted');
  assert(writeOut.isError === false, 'fallback: intercepted write succeeds');
  assert(writes.length >= 2, 'fallback: writeText called via re-root');
  assert(writes[writes.length - 1].policy.workspaceRoot === SEC, 'fallback: policy re-rooted to secondary');

  const editOut = await execWrite(
    { name: 'edit', arguments: { file_path: SEC + '/a.txt', old_string: 'a', new_string: 'b' }, agent, signal: undefined },
    nextPassthrough,
  );
  assert(editOut !== 'PASSTHROUGH', 'fallback: secondary edit is intercepted');
  assert(edits[edits.length - 1].policy.workspaceRoot === SEC, 'fallback: edit policy re-rooted');

  console.log('dual-mode: fallback assertions passed');
});

// ---------------------------------------------------------------------------
// WINDOWS + a provider that does NOT claim `supportsExtraRoots`
// (registerWritableRoot present, process.platform === 'win32', no capability)
// must force the legacy re-root path: the Windows ACL runner grants only a
// single workspace-derived SID to processes, so native extra roots cannot
// authorize them.
// ---------------------------------------------------------------------------
await withPlatform('win32', async () => {
  const h = makeHost(true, 'win32');
  const { listeners, sections, writes, grantCalls } = h;
  const sectionText = sections[0].text;
  const commandHandler = h.getCommandDef() && h.getCommandDef().handler;
  assert(commandHandler, 'win32: command registered');

  await commandHandler({ commandId: 'c1', agent: h.agent, rawInput: 'set "' + SEC + '"', signal: undefined });
  const text = sectionText({ agent: h.agent });
  assert(text.includes('only ONE root'), 'win32: prompt keeps single-root warning');
  assert(text.includes('git -C'), 'win32: prompt keeps git -C warning');

  const created = listeners.get('agent/created')[0];
  await created({ agent: h.agent });
  assert(grantCalls.length === 0, 'win32: no extra roots registered even though API exists');

  const execWrite = listeners.get('tools/execute')[0];
  const writeOut = await execWrite(
    { name: 'write', arguments: { file_path: SEC + '/a.txt', content: 'hi' }, agent: h.agent, signal: undefined },
    nextPassthrough,
  );
  assert(writeOut !== 'PASSTHROUGH', 'win32: secondary write is intercepted (re-root fallback)');
  assert(writeOut.isError === false, 'win32: intercepted write succeeds');
  assert(writes[writes.length - 1].policy.workspaceRoot === SEC, 'win32: policy re-rooted to secondary');

  console.log('dual-mode: windows fallback assertions passed');
});

// ---------------------------------------------------------------------------
// WINDOWS + provider claims `supportsExtraRoots` (dsh-sandbox-mxc)
// The provider hands the whole writable root set to the confinement backend, so
// native mode is correct on Windows too: session grants, default pipeline, no
// workdir rule and no single-root diagnostic.
// ---------------------------------------------------------------------------
await withPlatform('win32', async () => {
  const h = makeHost(true, 'win32', { supportsExtraRoots: true });
  const { listeners, sections, grantCalls, releaseCalls, writes, edits } = h;
  const sectionText = sections[0].text;
  const commandHandler = h.getCommandDef() && h.getCommandDef().handler;
  const agent = h.agent;
  assert(commandHandler, 'win32+provider: command registered');

  await commandHandler({ commandId: 'c1', agent, rawInput: 'set "' + SEC + '"', signal: undefined });
  const text = sectionText({ agent });
  assert(text.includes('registered for this session'), 'win32+provider: prompt says roots registered');
  assert(text.includes('sandboxed commands'), 'win32+provider: prompt claims process coverage');
  assert(!text.includes('only ONE root'), 'win32+provider: prompt drops single-root warning');
  assert(!text.includes('git -C'), 'win32+provider: prompt drops git -C warning');
  assert(!text.includes('On Windows these extra grants'), 'win32+provider: prompt drops the file-tools-only caveat');

  const created = listeners.get('agent/created')[0];
  await created({ agent });
  assert(grantCalls.length === 1, 'win32+provider: one grant on agent/created');
  assert(grantCalls[0].sid === 's1' && grantCalls[0].dir === phys(SEC), 'win32+provider: grant uses the secondary dir');

  const execWrite = listeners.get('tools/execute')[0];
  const writeOut = await execWrite(
    { name: 'write', arguments: { file_path: SEC + '/a.txt', content: 'hi' }, agent, signal: undefined },
    nextPassthrough,
  );
  assert(writeOut === 'PASSTHROUGH', 'win32+provider: secondary write goes to the default pipeline');
  assert(writes.length === 1, 'win32+provider: the plugin only wrote its own config store');
  assert(String(writes[0].path).includes('multi-folder'), 'win32+provider: the one write is the config store');

  const editOut = await execWrite(
    { name: 'edit', arguments: { file_path: SEC + '/a.txt', old_string: 'a', new_string: 'b' }, agent, signal: undefined },
    nextPassthrough,
  );
  assert(editOut === 'PASSTHROUGH', 'win32+provider: secondary edit goes to the default pipeline');
  assert(edits.length === 0, 'win32+provider: editText is never called by the plugin');

  const shellOut = await execWrite(
    { name: 'pwsh', arguments: { command: 'echo hi', workdir: SEC }, agent, signal: undefined },
    nextPassthrough,
  );
  assert(shellOut === 'PASSTHROUGH', 'win32+provider: shell goes to the default pipeline');

  // The re-root diagnostic must stay silent in native mode: its advice ("set
  // workdir") describes a boundary that does not exist there.
  const pre = listeners.get('agent/pre-step')[0];
  await pre({ agent }, async () => ({ kind: 'enter', messages: [] }));
  const post = listeners.get('tools/post-execute')[0];
  const nextDecision = { kind: 'pass' };
  const denied = await post(
    {
      name: 'pwsh',
      arguments: { command: 'Set-Content "' + SEC + '\\x.txt" x' },
      agent,
      signal: undefined,
    },
    { value: { exitCode: 1, stdout: { text: '' }, stderr: { text: 'Permission denied' } } },
    async () => nextDecision,
  );
  assert(denied === nextDecision, 'win32+provider: no single-root hint in native mode');

  // A configured directory that no longer exists must be skipped before
  // registration: sandbox-policy resolves every extra root on each use, so one
  // missing root fails EVERY fs tool and every confined command.
  const gone = join(TMP, 'gone-dir');
  await commandHandler({ commandId: 'c3', agent, rawInput: 'set "' + SEC + '" "' + gone + '"', signal: undefined });
  const grantsBefore = grantCalls.length;
  const releasesBefore = releaseCalls.length;
  await execWrite({ name: 'read', arguments: {}, agent, signal: undefined }, nextPassthrough);
  // Filtering happens BEFORE the key comparison, so adding a missing directory
  // changes nothing: no release, no register, and the missing path never enters
  // the grant set (a blind registration would re-register both and add `gone`).
  assert(releaseCalls.length === releasesBefore, 'win32+provider: no re-registration for a missing directory');
  assert(grantCalls.length === grantsBefore, 'win32+provider: the missing directory is never registered');
  assert(!grantCalls.some((g) => g.dir === gone), 'win32+provider: missing directory never enters the grant set');

  const before = releaseCalls.length;
  listeners.get('agent/disposed')[0]({ agent });
  assert(releaseCalls.length === before + 1, 'win32+provider: disposed releases the grant');

  console.log('dual-mode: windows native (provider capability) assertions passed');
});

// ---------------------------------------------------------------------------
// WINDOWS + provider present WITHOUT the capability field (older/other provider)
// must stay on the re-root fallback (only `=== true` is affirmative).
// ---------------------------------------------------------------------------
await withPlatform('win32', async () => {
  const h = makeHost(true, 'win32', {});
  const { listeners, sections, grantCalls, writes } = h;
  const sectionText = sections[0].text;
  const commandHandler = h.getCommandDef() && h.getCommandDef().handler;
  const agent = h.agent;

  await commandHandler({ commandId: 'c1', agent, rawInput: 'set "' + SEC + '"', signal: undefined });
  const text = sectionText({ agent });
  assert(text.includes('only ONE root'), 'win32+empty provider: prompt keeps single-root warning');

  const created = listeners.get('agent/created')[0];
  await created({ agent });
  assert(grantCalls.length === 0, 'win32+empty provider: no grants registered');

  const execWrite = listeners.get('tools/execute')[0];
  const writeOut = await execWrite(
    { name: 'write', arguments: { file_path: SEC + '/a.txt', content: 'hi' }, agent, signal: undefined },
    nextPassthrough,
  );
  assert(writeOut !== 'PASSTHROUGH', 'win32+empty provider: write stays intercepted');
  assert(writes[writes.length - 1].policy.workspaceRoot === SEC, 'win32+empty provider: policy re-rooted');

  console.log('dual-mode: windows fallback (provider without capability) assertions passed');
});
