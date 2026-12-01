import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import {
  createTask, validateTask, addTask, updateTask, addNote, readState, appendEvent,
  recordCheck, workspaceFingerprint, buildReceipt, buildHandoff, summarizeEvents,
} from '../src/core.js';

const exec = promisify(execFile);
const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const now = '2026-11-26T03:00:00.000Z';

async function workspace(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gravity-core-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

function check(overrides = {}) {
  return {
    id: randomUUID(), argv: ['node', '--test'], exitCode: 0, signal: null,
    startedAt: now, finishedAt: now, beforeFingerprint: A, afterFingerprint: A,
    output: 'ok', source: 'local-runner', ...overrides,
  };
}

test('import validation strips fabricated proof and prototype keys', () => {
  const fake = { ...createTask({ title: '交接' }), checks: [check()], notes: [{ text: 'fake' }] };
  const clean = validateTask(fake);
  assert.deepEqual(clean.checks, []);
  assert.deepEqual(clean.notes, []);
  assert.equal(buildReceipt(clean, A).status, 'unverified');
  assert.throws(() => createTask(JSON.parse('{"title":"x","__proto__":{"polluted":true}}')), /Unsafe/);
  assert.throws(() => createTask({ title: '', constraints: [] }), /title/);
  assert.throws(() => createTask({ title: 'x', goal: 'a'.repeat(8001) }), /goal/);
});

test('concurrent task updates and notes preserve independent writes', async t => {
  const root = await workspace(t);
  const tasks = await Promise.all(Array.from({ length: 12 }, (_, index) => addTask(root, { title: `Task ${index}` })));
  assert.equal((await readState(root)).tasks.length, 12);
  await Promise.all(Array.from({ length: 10 }, (_, index) => addNote(root, tasks[0].id, `Note ${index}`)));
  const state = await readState(root);
  assert.equal(state.tasks.find(task => task.id === tasks[0].id).notes.length, 10);
  const updated = await updateTask(root, tasks[1].id, { goal: 'Ship local evidence' });
  assert.equal(updated.goal, 'Ship local evidence');
  await assert.rejects(updateTask(root, tasks[1].id, { checks: [check()] }), /Only task/);
  await assert.rejects(updateTask(root, '../out', { goal: 'x' }), /ID/);
  const mode = (await fs.stat(path.join(root, '.antigravity-companion', 'state.json'))).mode & 0o777;
  if (process.platform !== 'win32') assert.equal(mode, 0o600);
});

test('corrupt state is preserved instead of silently replaced', async t => {
  const root = await workspace(t);
  await addTask(root, { title: 'Original' });
  const statePath = path.join(root, '.antigravity-companion', 'state.json');
  await fs.writeFile(statePath, '{broken');
  await assert.rejects(addTask(root, { title: 'Replacement' }), /corrupt/);
  assert.equal(await fs.readFile(statePath, 'utf8'), '{broken');
});

test('storage symlinks cannot redirect local records', async t => {
  if (process.platform === 'win32') { t.skip('File mode / POSIX symlink case; Windows junction case is covered by CLI tests'); return; }
  const root = await workspace(t);
  const elsewhere = await workspace(t);
  await fs.symlink(elsewhere, path.join(root, '.antigravity-companion'));
  await assert.rejects(addTask(root, { title: 'x' }), /real directory/);
  assert.deepEqual(await fs.readdir(elsewhere), []);
});

test('hooks keep only metadata and never infer successful verification', async t => {
  const root = await workspace(t);
  await Promise.all(Array.from({ length: 20 }, () => appendEvent(root, 'PostToolUse', {
    conversationId: 'session-abc', modelName: 'gemini-test',
    lastUserInput: 'private prompt', transcriptPath: '/secret/path',
    toolCall: { name: 'run_command', args: { CommandLine: 'echo private-key' } },
    error: null,
  })));
  const state = await readState(root);
  assert.equal(state.events.length, 20);
  assert.equal(state.events[0].hasError, false);
  const stored = JSON.stringify(state);
  assert.ok(!stored.includes('private prompt'));
  assert.ok(!stored.includes('private-key'));
  assert.ok(!stored.includes('/secret/path'));
  assert.equal(buildReceipt(createTask({ title: 'x' }), A).status, 'unverified');
  await assert.rejects(appendEvent(root, 'PreToolUse', { conversationId: 'x' }), /Unsupported/);
});

test('error contents are discarded and Stop fullyIdle preserves background state', async t => {
  const root = await workspace(t);
  await appendEvent(root, 'PostToolUse', { conversationId: 'session-1', error: 'PASSWORD=secret', toolCall: { name: 'run_command' } });
  await appendEvent(root, 'Stop', { conversationId: 'session-1', fullyIdle: false });
  const state = await readState(root);
  assert.ok(!JSON.stringify(state).includes('PASSWORD'));
  assert.equal(summarizeEvents(state.events).sessions[0].status, 'background');
  const quiet = summarizeEvents(state.events, Date.now() + 6 * 60_000);
  assert.equal(quiet.sessions[0].status, 'unknown');
  assert.equal(quiet.alerts[0].level, 'info');
});

test('empty hook error text is not reported as a tool failure', async t => {
  const root = await workspace(t);
  for (const error of [null, undefined, '', '   ', false]) {
    const event = await appendEvent(root, 'PostToolUse', { conversationId: 'session', error, toolCall: { name: 'run_command' } });
    assert.equal(event.hasError, false);
  }
  assert.equal((await appendEvent(root, 'PostToolUse', { conversationId: 'session', error: 'failed' })).hasError, true);
});

test('Stop errors round-trip only safe metadata and require attention regardless of fullyIdle', async t => {
  const root = await workspace(t);
  for (const [index, fullyIdle] of [true, false, undefined].entries()) {
    await appendEvent(root, 'Stop', {
      conversationId: `error-session-${index}`, terminationReason: 'error', fullyIdle,
      error: 'PRIVATE_STOP_ERROR token=secret-value',
      lastUserInput: 'PRIVATE_PROMPT', transcriptPath: '/private/transcript',
      toolCall: { name: 'run_command', args: { CommandLine: 'echo PRIVATE_ARG' } },
    });
  }
  const state = await readState(root);
  assert.equal(state.events.length, 3);
  for (const event of state.events) {
    assert.equal(event.terminationReason, 'error');
    assert.equal(event.hasError, true);
    assert.equal(event.toolName, null);
  }
  const summary = summarizeEvents(state.events, Date.now() + 60 * 60_000);
  assert.equal(summary.alerts.length, 3);
  for (const [index, fullyIdle] of [true, false, null].entries()) {
    const session = summary.sessions.find(item => item.id === `error-session-${index}`);
    assert.equal(session.status, 'needs-attention');
    assert.equal(session.terminationReason, 'error');
    assert.equal(session.fullyIdle, fullyIdle);
    assert.equal(session.errorCount, 1);
    assert.equal(session.toolCount, 0);
    assert.ok(summary.alerts.find(alert => alert.sessionId === session.id).message.includes('错误'));
  }
  const serialized = JSON.stringify(state) + JSON.stringify(summary);
  for (const secret of ['PRIVATE_STOP_ERROR', 'secret-value', 'PRIVATE_PROMPT', '/private/transcript', 'PRIVATE_ARG']) {
    assert.ok(!serialized.includes(secret));
  }
  for (const entry of await fs.readdir(path.join(root, '.antigravity-companion', 'events'))) {
    const stored = await fs.readFile(path.join(root, '.antigravity-companion', 'events', entry), 'utf8');
    assert.ok(!stored.includes('PRIVATE_'));
    assert.ok(!stored.includes('secret-value'));
  }
  assert.equal(buildReceipt(createTask({ title: 'No runner evidence' }), A).status, 'unverified');
});

test('Stop reason error is actionable without raw error, and unknown reasons never leak', async t => {
  const root = await workspace(t);
  await appendEvent(root, 'Stop', { conversationId: 'reason-only', terminationReason: 'error', fullyIdle: true });
  await appendEvent(root, 'Stop', { conversationId: 'unknown-error', terminationReason: 'PRIVATE_UNKNOWN_REASON', error: 'PRIVATE_ERROR', fullyIdle: false });
  await appendEvent(root, 'Stop', { conversationId: 'unknown-clean', terminationReason: 'PRIVATE_UNKNOWN_REASON', fullyIdle: true });
  const state = await readState(root);
  const summary = summarizeEvents(state.events);
  assert.equal(summary.sessions.find(item => item.id === 'reason-only').status, 'needs-attention');
  assert.equal(summary.sessions.find(item => item.id === 'reason-only').errorCount, 1);
  assert.equal(state.events.find(item => item.conversationId === 'reason-only').hasError, false);
  const unknownError = summary.sessions.find(item => item.id === 'unknown-error');
  assert.equal(unknownError.status, 'needs-attention');
  assert.equal(unknownError.terminationReason, null);
  assert.equal(unknownError.fullyIdle, false);
  assert.equal(summary.sessions.find(item => item.id === 'unknown-clean').status, 'idle');
  assert.ok(!JSON.stringify(state).includes('PRIVATE_'));
  const files = await fs.readdir(path.join(root, '.antigravity-companion', 'events'));
  for (const file of files) assert.ok(!(await fs.readFile(path.join(root, '.antigravity-companion', 'events', file), 'utf8')).includes('PRIVATE_'));
});

test('step-limit Stop remains actionable after silence without being counted as an error', async t => {
  const root = await workspace(t);
  await appendEvent(root, 'Stop', { conversationId: 'step-limit', terminationReason: 'max_steps_exceeded', fullyIdle: false });
  const state = await readState(root);
  const summary = summarizeEvents(state.events, Date.now() + 6 * 60_000);
  assert.equal(state.events[0].hasError, false);
  assert.equal(summary.sessions[0].status, 'needs-attention');
  assert.equal(summary.sessions[0].terminationReason, 'max_steps_exceeded');
  assert.equal(summary.sessions[0].fullyIdle, false);
  assert.equal(summary.sessions[0].errorCount, 0);
  assert.equal(summary.alerts.length, 1);
  assert.equal(summary.alerts[0].level, 'warning');
  assert.ok(summary.alerts[0].message.includes('最大步数'));
});

test('normal model Stop keeps idle and background semantics without implying verification', async t => {
  const root = await workspace(t);
  await appendEvent(root, 'Stop', { conversationId: 'normal-background', terminationReason: 'model_stop', fullyIdle: false });
  await appendEvent(root, 'Stop', { conversationId: 'normal-idle', terminationReason: 'model_stop', fullyIdle: true });
  const state = await readState(root);
  const summary = summarizeEvents(state.events);
  assert.equal(summary.sessions.find(item => item.id === 'normal-background').status, 'background');
  assert.equal(summary.sessions.find(item => item.id === 'normal-idle').status, 'idle');
  assert.equal(summary.alerts.length, 0);
  assert.ok(summary.sessions.every(item => item.terminationReason === 'model_stop' && item.errorCount === 0));
  assert.equal(buildReceipt(createTask({ title: 'Model stopped normally' }), A).status, 'unverified');
});

test('new activity clears a previous terminal warning, reason, and fullyIdle metadata', async t => {
  const root = await workspace(t);
  const previous = await appendEvent(root, 'Stop', { conversationId: 'resumed', terminationReason: 'error', error: 'PRIVATE_ERROR', fullyIdle: true });
  const file = path.join(root, '.antigravity-companion', 'events', `${previous.id}.json`);
  await fs.writeFile(file, JSON.stringify({ ...previous, createdAt: now }), { mode: 0o600 });
  await appendEvent(root, 'PreInvocation', { conversationId: 'resumed', modelName: 'new-model' });
  const summary = summarizeEvents((await readState(root)).events);
  assert.equal(summary.sessions[0].status, 'working');
  assert.equal(summary.sessions[0].terminationReason, null);
  assert.equal(summary.sessions[0].fullyIdle, null);
  assert.equal(summary.sessions[0].errorCount, 1);
  assert.equal(summary.alerts.length, 0);
});

test('legacy stored events without terminationReason remain readable', async t => {
  const root = await workspace(t);
  const event = await appendEvent(root, 'Stop', { conversationId: 'legacy', fullyIdle: true });
  const file = path.join(root, '.antigravity-companion', 'events', `${event.id}.json`);
  delete event.terminationReason;
  await fs.writeFile(file, JSON.stringify(event), { mode: 0o600 });
  const state = await readState(root);
  assert.equal(state.events[0].terminationReason, null);
  assert.equal(state.events[0].hasError, false);
  const summary = summarizeEvents(state.events);
  assert.equal(summary.sessions[0].status, 'idle');
  assert.equal(summary.sessions[0].terminationReason, null);
  assert.equal(summary.sessions[0].fullyIdle, true);
  assert.equal(summary.alerts.length, 0);
});

test('event retention deletes old disk records instead of only hiding them', async t => {
  const root = await workspace(t);
  await readState(root);
  const directory = path.join(root, '.antigravity-companion', 'events');
  const template = { eventName: 'SessionStart', conversationId: 'old-session', modelName: 'test', toolName: null, hasError: false, fullyIdle: null, createdAt: now };
  for (let start = 0; start < 2100; start += 100) {
    await Promise.all(Array.from({ length: 100 }, async () => {
      const eventId = randomUUID();
      const file = path.join(directory, `${eventId}.json`);
      await fs.writeFile(file, JSON.stringify({ ...template, id: eventId }), { mode: 0o600 });
      await fs.utimes(file, 1, 1);
    }));
  }
  const latest = await appendEvent(root, 'Stop', { conversationId: 'new-session', fullyIdle: true });
  assert.equal((await fs.readdir(directory)).length, 2000);
  assert.ok((await readState(root)).events.some(event => event.id === latest.id));
});

test('receipt detects stale project, changed-during-run, signals and imported assertions', () => {
  const task = createTask({ title: 'Verify' });
  task.checks = [check()];
  assert.equal(buildReceipt(task, A).status, 'passed');
  assert.equal(buildReceipt(task, B).status, 'stale');
  assert.equal(buildReceipt(task, null).status, 'unverified');
  task.checks = [check({ beforeFingerprint: B })];
  assert.equal(buildReceipt(task, A).status, 'stale');
  task.checks = [check({ source: 'imported' })];
  assert.equal(buildReceipt(task, A).status, 'unverified');
  task.checks = [check({ exitCode: 0, signal: 'SIGTERM' })];
  assert.equal(buildReceipt(task, A).status, 'failed');
  task.checks = [check({ exitCode: null })];
  assert.equal(buildReceipt(task, A).status, 'unverified');
});

test('new run supersedes previous run of same argv, while distinct failed checks remain', () => {
  const task = createTask({ title: 'Verify' });
  task.checks = [check({ exitCode: 1 }), check()];
  const receipt = buildReceipt(task, A);
  assert.equal(receipt.status, 'passed');
  assert.equal(receipt.checks[0].verdict, 'superseded');
  task.checks.push(check({ argv: ['npm', 'run', 'lint'], exitCode: 1 }));
  assert.equal(buildReceipt(task, A).status, 'failed');
});

test('local runner evidence persists and normal updates cannot fabricate it', async t => {
  const root = await workspace(t);
  const task = await addTask(root, { title: 'Verify' });
  await recordCheck(root, task.id, check());
  assert.equal(buildReceipt((await readState(root)).tasks[0], A).status, 'passed');
  await assert.rejects(recordCheck(root, task.id, check({ source: 'imported' })), /explicit local/);
});

test('fingerprints track contents, new files and deletion, excluding internal state', async t => {
  const root = await workspace(t);
  await fs.writeFile(path.join(root, 'code.js'), 'before');
  const first = await workspaceFingerprint(root);
  await addTask(root, { title: 'Snapshot' });
  assert.equal(await workspaceFingerprint(root), first);
  await fs.mkdir(path.join(root, 'node_modules'));
  await fs.writeFile(path.join(root, 'node_modules', 'huge.js'), 'ignored');
  assert.equal(await workspaceFingerprint(root), first);
  await fs.writeFile(path.join(root, 'code.js'), 'after');
  const changed = await workspaceFingerprint(root);
  assert.notEqual(changed, first);
  await fs.writeFile(path.join(root, 'new.js'), 'new');
  assert.notEqual(await workspaceFingerprint(root), changed);
  await fs.unlink(path.join(root, 'new.js'));
  assert.equal(await workspaceFingerprint(root), changed);
});

test('git snapshots respect ignored untracked files and still include ignored tracked files', async t => {
  const root = await workspace(t);
  await exec('git', ['init', '-q'], { cwd: root });
  await fs.writeFile(path.join(root, '.gitignore'), '*.log\n');
  await fs.writeFile(path.join(root, 'tracked.log'), 'tracked');
  await exec('git', ['add', '-f', 'tracked.log'], { cwd: root });
  const before = await workspaceFingerprint(root);
  await fs.writeFile(path.join(root, 'ignored.log'), 'ignored');
  assert.equal(await workspaceFingerprint(root), before);
  await fs.writeFile(path.join(root, 'tracked.log'), 'changed');
  assert.notEqual(await workspaceFingerprint(root), before);
  await fs.unlink(path.join(root, 'tracked.log'));
  const deleted = await workspaceFingerprint(root);
  assert.notEqual(deleted, before);
  assert.equal(await workspaceFingerprint(root), deleted);
});

test('snapshot does not follow symlinks and refuses oversized files', async t => {
  const root = await workspace(t);
  if (process.platform !== 'win32') {
    const outside = await workspace(t);
    await fs.writeFile(path.join(outside, 'secret'), 'secret');
    await fs.symlink(outside, path.join(root, 'linked'));
    const before = await workspaceFingerprint(root);
    await fs.writeFile(path.join(outside, 'secret'), 'changed');
    assert.equal(await workspaceFingerprint(root), before);
  }
  await fs.writeFile(path.join(root, 'huge'), Buffer.alloc(8 * 1024 * 1024 + 1));
  await assert.rejects(workspaceFingerprint(root), /larger than/);
});

test('handoff preserves explicit constraints and labels verification scope', () => {
  const task = createTask({ title: '继续登录修复', goal: '修复重复回调', constraints: ['不要改线上库'], decisions: ['保留幂等键'], nextSteps: ['验证重复请求'] });
  const markdown = buildHandoff(task, buildReceipt(task, A), { target: 'codex' });
  assert.ok(markdown.includes('不要改线上库'));
  assert.ok(markdown.includes('unverified'));
  assert.ok(markdown.includes('Codex'));
  assert.throws(() => buildHandoff(task, buildReceipt(task, A), { target: '__proto__' }), /Unsupported/);
});

test('repeated errors warn without declaring a cause or test failure', () => {
  const events = Array.from({ length: 3 }, (_, index) => ({ eventName: 'PostToolUse', conversationId: 'session', modelName: 'model', hasError: true, createdAt: new Date(Date.parse(now) + index * 1000).toISOString() }));
  const result = summarizeEvents(events, Date.parse(now) + 10000);
  assert.equal(result.alerts.length, 1);
  assert.equal(result.sessions[0].errorCount, 3);
  assert.equal(result.sessions[0].status, 'working');
  assert.ok(result.alerts[0].message.includes('尚不能'));
});
