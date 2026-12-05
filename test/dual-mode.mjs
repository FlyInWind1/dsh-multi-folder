/**
 * Dual-mode behavior test: verifies BOTH the native additionalWritableRoots
 * path (DSH >= 0.2.3, registerWritableRoot present) and the preserved legacy
 * re-root fallback (older DSH, no registerWritableRoot).
 * Run: node test/dual-mode.mjs
 */
import { apply } from '../lib/index.js';
import { join } from 'node:path';
import { mkdirSync, mkdtempSync } from 'node:fs';
import os from 'node:os';

// Isolate config + create real dirs (physicalDir() calls realpathSync.native).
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
const makeHost = (native, platform) => {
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
    get() {
      return undefined;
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
{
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
  assert(text.includes('Windows these extra grants apply to file tools only'), 'native: prompt notes Windows caveat');

  const created = listeners.get('agent/created')[0];
  await created({ agent });
  assert(grantCalls.length === 1, 'native: one grant on agent/created');
  assert(grantCalls[0].sid === 's1' && grantCalls[0].dir === SEC, 'native: grant uses physical dir');

  const execWrite = listeners.get('tools/execute')[0];
  await execWrite({ name: 'read', arguments: {}, agent, signal: undefined }, nextPassthrough);
  assert(grantCalls.length === 1, 'native: unchanged config does not re-register');

  await commandHandler({ commandId: 'c2', agent, rawInput: 'add "' + SEC2 + '"', signal: undefined });
  await execWrite({ name: 'read', arguments: {}, agent, signal: undefined }, nextPassthrough);
  assert(releaseCalls.length === 1 && releaseCalls[0].dir === SEC, 'native: old grant released on change');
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
}

// ---------------------------------------------------------------------------
// FALLBACK MODE (no registerWritableRoot) — legacy re-root preserved
// ---------------------------------------------------------------------------
{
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
}

// ---------------------------------------------------------------------------
// WINDOWS (registerWritableRoot present BUT process.platform === 'win32')
// must force the legacy re-root path: the Windows ACL runner grants only a
// single workspace-derived SID to processes, so native extra roots cannot
// authorize them.
// ---------------------------------------------------------------------------
{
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
}
