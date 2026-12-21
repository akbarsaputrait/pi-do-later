import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { active } from '../src/model.ts';
import type { ScheduledPrompt } from '../src/model.ts';
import { minute } from '../src/schedule.ts';
import { receipt, Scheduler } from '../src/scheduler.ts';
import type { LiveSession } from '../src/scheduler.ts';
import { Store } from '../src/store.ts';

test('receipt parser accepts new and previously saved pi-do-later markers', () => {
  const id = randomUUID();

  expect(receipt(`prompt\n\n[pi-do-later run: ${id}]`)).toBe(id);
  expect(receipt(`prompt\n\n[Do Later run: ${id}]`)).toBe(id);
});

async function until(assertion: () => void | Promise<void>): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      await assertion();
      return;
    } catch (error) {
      if (i === 100) throw error;
    }
    await Bun.sleep(10);
  }
}

function fakeTimer() {
  let nextId = 0;
  const timers = new Map<number, () => void>();
  const schedule: LiveSession['timer'] = callback => {
    const id = ++nextId;
    timers.set(id, callback);
    return () => timers.delete(id);
  };
  return {
    timers,
    schedule,
    fire: () => {
      const entry = timers.entries().next().value;
      if (!entry) throw new Error('Expected a pending timer.');
      const [id, callback] = entry;
      timers.delete(id);
      callback();
    },
  };
}

test('claims a missed recurring occurrence once across schedulers and coalesces its cadence', async () => {
  const profileDir = await realpath(await mkdtemp(join(tmpdir(), 'do-later-engine-')));
  const target = { runtime: 'pi' as const, profileDir, sessionId: randomUUID(), cwd: '/project' };
  const now = 100 * minute + 1;
  const store = new Store(target);
  const first = new Scheduler(store, () => now);
  const second = new Scheduler(new Store(target), () => now);
  const sent: string[] = [];
  const seen = new Set<string>();
  const timers = fakeTimer();
  const session: LiveSession = {
    target,
    eligible: () => true,
    pending: () => false,
    receipts: () => seen,
    timer: timers.schedule,
    send: text => {
      sent.push(text);
    },
    notify: () => {},
  };
  const job: ScheduledPrompt = {
    id: randomUUID(),
    revision: 0,
    target,
    prompt: 'Review status',
    schedule: { kind: 'interval', everyMs: minute, anchorAt: 0 },
    createdAt: 0,
    updatedAt: 0,
    nextRunAt: minute,
    state: 'enabled',
  };

  try {
    await store.update(target.sessionId, doc => {
      doc.schedules.push(job);
      return { changed: true, value: undefined };
    });
    first.start(session);
    second.start(session);
    await until(() => expect(timers.timers.size).toBeGreaterThan(0));
    timers.fire();
    await until(async () => {
      expect(sent).toHaveLength(1);
      expect((await store.read(target.sessionId)).executions.filter(active)).toHaveLength(1);
    });
    const id = receipt(sent[0] ?? '');
    if (!id) throw new Error('Missing run reference.');
    first.stop();
    second.stop();
    seen.add(id);
    first.start(session);
    await until(() => expect(timers.timers.size).toBeGreaterThan(0));
    timers.fire();
    await until(async () => {
      const doc = await store.read(target.sessionId);
      expect(doc.executions[0]?.dueAt).toBe(minute);
      expect(doc.executions[0]?.status).toBe('delivered');
      expect(doc.schedules[0]?.nextRunAt).toBe(101 * minute);
      expect(sent).toHaveLength(1);
    });
  } finally {
    first.stop();
    second.stop();
    await rm(profileDir, { recursive: true, force: true });
  }
});

test('refuses another target and never automatically retries an unconfirmed send', async () => {
  const profileDir = await realpath(await mkdtemp(join(tmpdir(), 'do-later-recovery-')));
  const target = { runtime: 'omp' as const, profileDir, sessionId: randomUUID(), cwd: '/project' };
  let now = 10;
  let sent = 0;
  const store = new Store(target);
  const scheduler = new Scheduler(store, () => now);
  const timers = fakeTimer();
  const session: LiveSession = {
    target,
    eligible: () => true,
    pending: () => false,
    receipts: () => new Set(),
    timer: timers.schedule,
    send: async () => {
      sent++;
    },
    notify: () => {},
  };
  const job: ScheduledPrompt = {
    id: randomUUID(),
    revision: 0,
    target,
    prompt: 'Review status',
    schedule: { kind: 'once', at: 1 },
    createdAt: 0,
    updatedAt: 0,
    nextRunAt: 1,
    state: 'enabled',
  };

  try {
    await store.update(target.sessionId, doc => {
      doc.schedules.push(job);
      return { changed: true, value: undefined };
    });
    scheduler.start({ ...session, target: { ...target, cwd: '/different' } });
    await expect(scheduler.run(job)).rejects.toThrow('original session');
    expect(sent).toBe(0);
    scheduler.start(session);
    await until(() => expect(timers.timers.size).toBeGreaterThan(0));
    timers.fire();
    await until(async () => {
      expect((await store.read(target.sessionId)).executions[0]?.status).toBe('queued');
    });
    scheduler.stop();
    now += 6 * minute;
    scheduler.start(session);
    await until(() => expect(timers.timers.size).toBeGreaterThan(0));
    timers.fire();
    await until(async () => {
      const doc = await store.read(target.sessionId);
      expect(doc.executions[0]?.status).toBe('unconfirmed');
      expect(doc.schedules[0]?.state).toBe('paused');
    });
    expect(sent).toBe(1);
  } finally {
    scheduler.stop();
    await rm(profileDir, { recursive: true, force: true });
  }
});

test('known host rejection is recorded without replaying a one-time prompt', async () => {
  const profileDir = await realpath(await mkdtemp(join(tmpdir(), 'do-later-failed-')));
  const target = { runtime: 'omp' as const, profileDir, sessionId: randomUUID(), cwd: '/project' };
  const store = new Store(target);
  const scheduler = new Scheduler(store, () => 10_000);
  const timers = fakeTimer();
  const session: LiveSession = {
    target,
    eligible: () => true,
    pending: () => false,
    receipts: () => new Set(),
    timer: timers.schedule,
    send: () =>
      Promise.reject(
        Object.assign(new Error('Dropped before enqueue.'), { name: 'PromptDroppedError' }),
      ),
    notify: () => {},
  };
  const job: ScheduledPrompt = {
    id: randomUUID(),
    revision: 0,
    target,
    prompt: 'Run only once',
    schedule: { kind: 'once', at: 1 },
    createdAt: 0,
    updatedAt: 0,
    nextRunAt: 1,
    state: 'enabled',
  };

  try {
    await store.update(target.sessionId, doc => {
      doc.schedules.push(job);
      return { changed: true, value: undefined };
    });
    scheduler.start(session);
    await until(() => expect(timers.timers.size).toBe(1));
    timers.fire();
    await until(async () => {
      const doc = await store.read(target.sessionId);
      expect(doc.executions[0]?.status).toBe('failed');
      expect(doc.schedules[0]?.state).toBe('completed');
    });
    if (timers.timers.size) timers.fire();
    await Bun.sleep(20);
    expect((await store.read(target.sessionId)).executions).toHaveLength(1);
  } finally {
    scheduler.stop();
    await rm(profileDir, { recursive: true, force: true });
  }
});

test('fake timers deliver one-time and recurring prompts once and stop cleans timers', async () => {
  const profileDir = await realpath(await mkdtemp(join(tmpdir(), 'do-later-fake-')));
  const target = { runtime: 'pi' as const, profileDir, sessionId: randomUUID(), cwd: '/project' };
  const now = Date.parse('2026-12-21T10:00:00Z');
  const store = new Store(target);
  const scheduler = new Scheduler(store, () => now);
  const timers = fakeTimer();
  const sent: string[] = [];
  const seen = new Set<string>();
  const session: LiveSession = {
    target,
    eligible: () => true,
    pending: () => false,
    receipts: () => seen,
    timer: timers.schedule,
    send: text => {
      sent.push(text);
    },
    notify: () => {},
  };
  const recurring: ScheduledPrompt = {
    id: randomUUID(),
    revision: 0,
    target,
    prompt: 'Daily fixture',
    schedule: { kind: 'daily', time: '10:00', timeZone: 'UTC' },
    createdAt: 0,
    updatedAt: 0,
    nextRunAt: now - minute,
    state: 'enabled',
  };
  const once: ScheduledPrompt = {
    id: randomUUID(),
    revision: 0,
    target,
    prompt: 'One-time fixture',
    schedule: { kind: 'once', at: now - 2 * minute },
    createdAt: 0,
    updatedAt: 0,
    nextRunAt: now - 2 * minute,
    state: 'enabled',
  };

  try {
    await store.update(target.sessionId, doc => {
      doc.schedules.push(recurring, once);
      return { changed: true, value: undefined };
    });
    scheduler.start(session);
    await until(() => expect(timers.timers.size).toBe(1));
    timers.fire();
    await until(() => expect(sent).toHaveLength(1));
    const id = receipt(sent[0] ?? '');
    if (!id) throw new Error('Missing run reference.');
    seen.add(id);
    await scheduler.observe(id, target);
    await until(async () => {
      const doc = await store.read(target.sessionId);
      expect(doc.schedules.find(job => job.id === once.id)).toMatchObject({
        state: 'completed',
        nextRunAt: null,
      });
      expect(doc.schedules.find(job => job.id === recurring.id)?.nextRunAt).toBe(now - minute);
    });
    await until(() => expect(timers.timers.size).toBeGreaterThan(0));
    timers.fire();
    await until(() => expect(sent).toHaveLength(2));
    const recurringId = receipt(sent[1] ?? '');
    if (!recurringId) throw new Error('Missing recurring run reference.');
    seen.add(recurringId);
    await scheduler.observe(recurringId, target);
    await until(async () => {
      const doc = await store.read(target.sessionId);
      expect(doc.schedules.find(job => job.id === recurring.id)?.nextRunAt).toBeGreaterThan(now);
      expect(doc.executions.filter(run => run.status === 'delivered')).toHaveLength(2);
    });
    expect(sent).toHaveLength(2);
    scheduler.stop();
    expect(timers.timers.size).toBe(0);
  } finally {
    scheduler.stop();
    await rm(profileDir, { recursive: true, force: true });
  }
});
