import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { makeEnv, startService, killTree, login, api, waitUntil, cleanup, resetToken, TestEnv } from './helpers';
import { isLimitText, limitResetTime, parseResetTime } from '../limit-wait';

let t: TestEnv;
let svc: ChildProcess;

before(async () => {
  t = await makeEnv({ AI_LIMIT_GRACE_MS: '0' });
  svc = await startService(t);
  await login(t);
});
after(() => { killTree(svc); cleanup(t); });

const newConv = () => api(t, 'POST', '/conversations', { mode: 'dev', permissionMode: 'default' });
const say = (id: string, text: string) => api(t, 'POST', `/conversations/${id}/messages`, { text });
const get = (id: string) => api(t, 'GET', `/conversations/${id}`);
const limitNotices = (c: any) => c.items.filter((i: any) => i.kind === 'notice' && /usage limit/i.test(i.title));
const waiting = async (id: string) => waitUntil(async () => { const c = await get(id); return c.autoContinue ? c : null; }, 15000, 'the limit wait');
const continued = async (id: string) => waitUntil(async () => {
  const c = await get(id);
  return c.items.some((i: any) => i.kind === 'assistant' && /Echo .*Automatic message/.test(i.text)) ? c : null;
}, 15000, 'the automatic continuation');

test('recognises the limit messages, but not the context limit', () => {
  assert.ok(isLimitText("You've hit your session limit · resets 11:20pm (Asia/Manila)"));
  assert.ok(isLimitText('Claude usage limit reached. Your limit will reset at 5pm.'));
  assert.ok(isLimitText("You've hit your weekly limit · resets Nov 12, 3pm"));
  assert.ok(!isLimitText('Context limit reached · /compact or /clear to continue'));
  assert.ok(!isLimitText('API Error: 500 Internal server error'));
});

test('reads the reset time from the message: later today, tomorrow, or a given date', () => {
  const now = new Date(2026, 10, 7, 22, 0).getTime();
  assert.equal(parseResetTime('resets 11:20pm (Asia/Manila)', now), new Date(2026, 10, 7, 23, 20).getTime());
  assert.equal(parseResetTime('resets 4:40am (Asia/Manila)', now), new Date(2026, 10, 8, 4, 40).getTime());
  assert.equal(parseResetTime('resets 12am', now), new Date(2026, 10, 8, 0, 0).getTime());
  assert.equal(parseResetTime('resets 12pm', now), new Date(2026, 10, 8, 12, 0).getTime());
  assert.equal(parseResetTime('resets Nov 12, 3pm', now), new Date(2026, 10, 12, 15, 0).getTime());
  assert.equal(parseResetTime('no time here', now), null);
});

test('the rate-limit event wins over the message unless it is already past', () => {
  const now = new Date(2026, 10, 7, 22, 0).getTime();
  const future = now + 3600_000;
  assert.equal(limitResetTime('resets 11:20pm', { resetsAt: future / 1000 }, now), future);
  assert.equal(limitResetTime('resets 11:20pm', { resetsAt: now / 1000 - 60 }, now), new Date(2026, 10, 7, 23, 20).getTime());
  assert.equal(limitResetTime('stopped', null, now), null);
});

test('a chat stopped by the limit waits for the reset and continues by itself', async () => {
  const c = await newConv();
  await say(c.id, 'limit soon');
  const w = await waiting(c.id);
  assert.equal(limitNotices(w).length, 1, 'one notice, though the CLI reports the limit twice');
  assert.equal(limitNotices(w)[0].resolved, null);
  const done = await continued(c.id);
  assert.equal(done.autoContinue, null);
  assert.equal(limitNotices(done)[0].resolved, 'Continued automatically');
  assert.equal(done.title, 'limit soon', 'the automatic message does not rename the chat');
});

test('Continue now does not wait for the reset', async () => {
  const c = await newConv();
  await say(c.id, 'limit later');
  const w = await waiting(c.id);
  assert.ok(Date.parse(w.autoContinue.at) > Date.now() + 3000_000, 'waits for the reset time of the event');
  await api(t, 'POST', `/conversations/${c.id}/notices/${w.autoContinue.noticeId}`, { action: 'continue-now' });
  const done = await continued(c.id);
  assert.equal(limitNotices(done)[0].resolved, 'Continued by you');
});

test('Do not continue ends the wait, and a message of the user replaces it', async () => {
  const c = await newConv();
  await say(c.id, 'limit later');
  let w = await waiting(c.id);
  await api(t, 'POST', `/conversations/${c.id}/notices/${w.autoContinue.noticeId}`, { action: 'cancel-continue' });
  let now = await get(c.id);
  assert.equal(now.autoContinue, null);
  assert.equal(limitNotices(now)[0].resolved, 'Not continued: cancelled by you');
  assert.ok(!now.items.some((i: any) => i.kind === 'user' && /Automatic message/.test(i.text)));

  await waitUntil(async () => (await api(t, 'GET', '/state')).sessions[c.id]?.status === 'idle', 10000, 'idle');
  await say(c.id, 'limit later');
  w = await waitUntil(async () => { const x = await get(c.id); return x.autoContinue && limitNotices(x).length === 2 ? x : null; }, 15000, 'second wait');
  await waitUntil(async () => (await api(t, 'GET', '/state')).sessions[c.id]?.status === 'idle', 10000, 'idle');
  await say(c.id, 'hello');
  now = await waitUntil(async () => { const x = await get(c.id); return x.items.some((i: any) => i.kind === 'assistant' && /Echo .*hello/.test(i.text)) ? x : null; }, 15000, 'the answer');
  assert.equal(now.autoContinue, null);
  assert.equal(limitNotices(now)[1].resolved, 'Not needed: you sent a message');
});

test('turned off in Settings: a plain notice and no wait', async () => {
  await api(t, 'PUT', '/config', { autoContinueOnLimit: false });
  try {
    const c = await newConv();
    await say(c.id, 'limit later');
    const now = await waitUntil(async () => { const x = await get(c.id); return limitNotices(x).length ? x : null; }, 15000, 'the notice');
    assert.equal(now.autoContinue ?? null, null);
    assert.ok(limitNotices(now)[0].actions.some((a: any) => a.action === 'retry'));
  } finally { await api(t, 'PUT', '/config', { autoContinueOnLimit: true }); }
});

test('the wait survives a restart of the service', async () => {
  const c = await newConv();
  await say(c.id, 'limit soon');
  await waiting(c.id);
  killTree(svc);
  resetToken(t);
  svc = await startService(t);
  await login(t);
  const done = await continued(c.id);
  assert.equal(done.autoContinue, null);
});
