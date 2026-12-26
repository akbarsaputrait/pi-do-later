import { expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Commands, commandCompletions } from '../src/commands.ts';
import type { CommandSession } from '../src/commands.ts';
import { Scheduler } from '../src/scheduler.ts';
import { Store } from '../src/store.ts';

test('unsaved sessions cannot create a durable pi-do-later schedule', async () => {
  const profileDir = await realpath(await mkdtemp(join(tmpdir(), 'pi-do-later-unsaved-')));
  const target = { runtime: 'pi' as const, profileDir, sessionId: randomUUID(), cwd: '/project' };
  const store = new Store(target);
  const commands = new Commands(new Scheduler(store));
  const notices: string[] = [];
  const ctx: CommandSession = {
    target,
    current: () => true,
    resumable: () => false,
    ui: {
      select: async () => undefined,
      input: async () => undefined,
      confirm: async () => true,
      notify: text => {
        notices.push(text);
      },
    },
  };

  try {
    await commands.handle('in 1 minute "Test pi-do-later"', ctx);

    expect(notices.at(-1)).toContain('pi-do-later needs a saved session');
    expect((await store.read(target.sessionId)).schedules).toHaveLength(0);
  } finally {
    await rm(profileDir, { recursive: true, force: true });
  }
});

test('argument completions offer subcommands and filter by typed prefix', () => {
  const all = commandCompletions('');
  expect(all?.map(option => option.label)).toEqual([
    'list',
    'add',
    'settings',
    'edit <id>',
    'pause <id>',
    'resume <id>',
    'run <id>',
    'skip <id>',
    'delete <id>',
    'help',
  ]);
  expect(commandCompletions('s')?.map(option => option.value)).toEqual(['settings', 'skip ']);
  expect(commandCompletions('e')?.map(option => option.value)).toEqual(['edit ']);
  expect(commandCompletions('DELETE')?.[0]?.value).toBe('delete ');
  expect(commandCompletions('unknown')).toBeNull();
  expect(commandCompletions('edit ')).toBeNull();
});

test('unparsed direct time expressions fall back to the agent with the full draft', async () => {
  const profileDir = await realpath(await mkdtemp(join(tmpdir(), 'do-later-fallback-')));
  const target = { runtime: 'pi' as const, profileDir, sessionId: randomUUID(), cwd: '/project' };
  const store = new Store(target);
  const commands = new Commands(new Scheduler(store));
  const drafts: { when: string; prompt: string; problem: string }[] = [];
  const ctx: CommandSession = {
    target,
    current: () => true,
    resumable: () => true,
    fallback: draft => {
      drafts.push(draft);
    },
    ui: {
      select: async () => undefined,
      input: async () => undefined,
      confirm: async () => true,
      notify: () => {},
    },
  };
  try {
    await commands.handle('10s "run `whoami`"', ctx);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.when).toBe('10s');
    expect(drafts[0]?.prompt).toBe('run `whoami`');
    expect(drafts[0]?.problem).toContain('Specify a time');
    expect((await store.read(target.sessionId)).schedules).toHaveLength(0);
    await commands.handle('in 10 seconds "Review status"', ctx);
    expect(drafts).toHaveLength(1);
  } finally {
    await rm(profileDir, { recursive: true, force: true });
  }
});

test('confirmation can be disabled for new schedules without bypassing management dialogs', async () => {
  const profileDir = await realpath(await mkdtemp(join(tmpdir(), 'do-later-confirm-')));
  const target = { runtime: 'pi' as const, profileDir, sessionId: randomUUID(), cwd: '/project' };
  const store = new Store(target);
  const commands = new Commands(new Scheduler(store));
  let confirms = 0;
  const notices: string[] = [];
  const ctx: CommandSession = {
    target,
    current: () => true,
    resumable: () => true,
    ui: {
      select: async () => undefined,
      input: async () => undefined,
      confirm: async () => {
        confirms++;
        return false;
      },
      notify: text => {
        notices.push(text);
      },
    },
  };
  try {
    await commands.handle('in 10 minutes "Needs confirmation"', ctx);
    expect(confirms).toBe(1);
    expect((await store.read(target.sessionId)).schedules).toHaveLength(0);
    await store.setConfirmation(false);
    await commands.handle('in 10 minutes "Saved immediately"', ctx);
    expect(confirms).toBe(1);
    const saved = (await store.read(target.sessionId)).schedules[0];
    if (!saved) throw new Error('Missing schedule saved without confirmation.');
    expect(saved.prompt).toBe('Saved immediately');
    expect(notices.at(-1)).toContain('created');
    await commands.handle(`delete ${saved.id}`, ctx);
    expect(confirms).toBe(2);
    expect((await store.read(target.sessionId)).schedules).toHaveLength(1);
  } finally {
    await rm(profileDir, { recursive: true, force: true });
  }
});

test('expired one-time drafts cannot be saved on create or edit', async () => {
  const profileDir = await realpath(await mkdtemp(join(tmpdir(), 'do-later-expiry-')));
  const target = { runtime: 'pi' as const, profileDir, sessionId: randomUUID(), cwd: '/project' };
  const store = new Store(target);
  const commands = new Commands(new Scheduler(store));
  let now = Date.now();
  const clock = spyOn(Date, 'now').mockImplementation(() => now);
  const inputs = ['Changed prompt', 'in 2 seconds'];
  const notices: string[] = [];
  const ctx: CommandSession = {
    target,
    current: () => true,
    resumable: () => true,
    ui: {
      select: async () => undefined,
      input: async () => inputs.shift(),
      confirm: async () => {
        now += 2000;
        return true;
      },
      notify: text => {
        notices.push(text);
      },
    },
  };

  try {
    await commands.handle('in 2 seconds "Expired"', ctx);
    expect(notices.at(-1)).toContain('future');
    expect((await store.read(target.sessionId)).schedules).toHaveLength(0);

    const expectedRunAt = now + 10 * 60_000;
    await commands.handle('in 10 minutes "Original"', ctx);
    const original = (await store.read(target.sessionId)).schedules[0];
    if (!original) throw new Error('Missing original schedule.');
    expect(original.nextRunAt).toBe(expectedRunAt);

    await commands.handle(`edit ${original.id}`, ctx);
    expect(notices.at(-1)).toContain('future');
    expect((await store.read(target.sessionId)).schedules).toEqual([original]);

    await store.setConfirmation(false);
    const read = store.read.bind(store);
    spyOn(store, 'read').mockImplementation(async id => {
      const doc = await read(id);
      now += 2001;
      return doc;
    });

    await commands.handle('in 2 seconds "Expired without confirmation"', ctx);
    expect(notices.at(-1)).toContain('future');
    expect((await read(target.sessionId)).schedules).toEqual([original]);
  } finally {
    clock.mockRestore();
    await rm(profileDir, { recursive: true, force: true });
  }
});

test('manager settings toggles confirmation and shows the stored state', async () => {
  const profileDir = await realpath(await mkdtemp(join(tmpdir(), 'do-later-settings-ui-')));
  const target = { runtime: 'pi' as const, profileDir, sessionId: randomUUID(), cwd: '/project' };
  const store = new Store(target);
  const commands = new Commands(new Scheduler(store));
  const choices: (string | undefined)[] = [
    'Settings',
    'Confirm before saving: On',
    'Off — save immediately',
    'Settings',
    'Back',
    undefined,
  ];
  const notices: string[] = [];
  const ctx: CommandSession = {
    target,
    current: () => true,
    resumable: () => true,
    ui: {
      select: async () => choices.shift(),
      input: async () => undefined,
      confirm: async () => true,
      notify: text => {
        notices.push(text);
      },
    },
  };
  try {
    await commands.handle('', ctx);
    expect((await store.settings()).confirmBeforeSave).toBe(false);
    expect(notices.at(-1)).toContain('confirmation disabled');
  } finally {
    await rm(profileDir, { recursive: true, force: true });
  }
});

test('settings subcommand opens the same settings dialog directly', async () => {
  const profileDir = await realpath(await mkdtemp(join(tmpdir(), 'do-later-settings-cmd-')));
  const target = { runtime: 'pi' as const, profileDir, sessionId: randomUUID(), cwd: '/project' };
  const store = new Store(target);
  const commands = new Commands(new Scheduler(store));
  const choices: (string | undefined)[] = ['Confirm before saving: On', 'Off — save immediately'];
  const ctx: CommandSession = {
    target,
    current: () => true,
    resumable: () => true,
    ui: {
      select: async () => choices.shift(),
      input: async () => undefined,
      confirm: async () => true,
      notify: () => {},
    },
  };
  try {
    await commands.handle('settings', ctx);
    expect((await store.settings()).confirmBeforeSave).toBe(false);
  } finally {
    await rm(profileDir, { recursive: true, force: true });
  }
});

test('reserved commands are not schedules, and confirmation applies to the current session only', async () => {
  const profileDir = await realpath(await mkdtemp(join(tmpdir(), 'do-later-commands-')));
  const target = { runtime: 'pi' as const, profileDir, sessionId: randomUUID(), cwd: '/project' };
  const store = new Store(target);
  const commands = new Commands(new Scheduler(store));
  const notices: string[] = [];
  let confirm = false;
  let current = true;
  let switchOnConfirm = false;
  const inputs: string[] = [];
  const ctx: CommandSession = {
    target,
    current: () => current,
    resumable: () => true,
    ui: {
      select: async () => undefined,
      input: async () => inputs.shift(),
      confirm: async () => {
        if (switchOnConfirm) current = false;
        return confirm;
      },
      notify: text => {
        notices.push(text);
      },
    },
  };
  try {
    await commands.handle('list "in 10 minutes"', ctx);
    expect(notices.at(-1)).toContain('without arguments');
    await commands.handle('in 10 minutes "Review status"', ctx);
    expect((await store.read(target.sessionId)).schedules).toHaveLength(0);
    confirm = true;
    switchOnConfirm = true;
    await commands.handle('in 10 minutes "Review status"', ctx);
    expect(notices.at(-1)).toContain('Session changed');
    expect((await store.read(target.sessionId)).schedules).toHaveLength(0);
    current = true;
    switchOnConfirm = false;
    await commands.handle('in 10 minutes "Review status"', ctx);
    const saved = (await store.read(target.sessionId)).schedules[0];
    if (!saved) throw new Error('Missing confirmed schedule.');
    inputs.push('Review pending tasks', 'every weekday at 09:00 in Asia/Jakarta');
    await commands.handle(`edit ${saved.id}`, ctx);
    expect((await store.read(target.sessionId)).schedules[0]).toMatchObject({
      id: saved.id,
      prompt: 'Review pending tasks',
      target,
      schedule: { kind: 'weekdays', time: '09:00', timeZone: 'Asia/Jakarta' },
    });
  } finally {
    await rm(profileDir, { recursive: true, force: true });
  }
});

test('skip advances one recurring cadence slot and records the skipped occurrence', async () => {
  const profileDir = await realpath(await mkdtemp(join(tmpdir(), 'pi-do-later-skip-')));
  const target = { runtime: 'pi' as const, profileDir, sessionId: randomUUID(), cwd: '/project' };
  const now = Date.now();
  const rule = { kind: 'interval' as const, everyMs: 60_000, anchorAt: now };
  const dueAt = now + 60_000;
  const job = {
    id: randomUUID(),
    revision: 0,
    target,
    prompt: 'Review status',
    schedule: rule,
    state: 'enabled' as const,
    createdAt: now,
    updatedAt: now,
    nextRunAt: dueAt,
  };
  const store = new Store(target);
  const scheduler = new Scheduler(store, () => now);
  const commands = new Commands(scheduler);
  const confirmations: string[] = [];
  let approve = false;
  const ctx: CommandSession = {
    target,
    current: () => true,
    resumable: () => true,
    ui: {
      select: async () => undefined,
      input: async () => undefined,
      confirm: async (title, message) => {
        confirmations.push(`${title}\\n${message}`);
        return approve;
      },
      notify: () => {},
    },
  };

  try {
    await store.update(target.sessionId, doc => {
      doc.schedules.push(job);
      return { changed: true, value: undefined };
    });
    await commands.handle(`skip ${job.id}`, ctx);
    expect(confirmations[0]).toContain('Skip next occurrence?');
    expect((await store.read(target.sessionId)).executions).toHaveLength(0);
    approve = true;
    await commands.handle(`skip ${job.id}`, ctx);
    const doc = await store.read(target.sessionId);
    expect(doc.schedules[0]?.nextRunAt).toBe(now + 120_000);
    expect(doc.executions).toMatchObject([
      {
        scheduleId: job.id,
        trigger: 'skip',
        dueAt,
        status: 'skipped',
        settledAt: now,
      },
    ]);
    const menuOptions: string[][] = [];
    let menuStep = 0;
    const managerCtx: CommandSession = {
      ...ctx,
      ui: {
        ...ctx.ui,
        select: async (_title, options) => {
          menuOptions.push(options);
          if (menuStep === 0) {
            menuStep++;
            return options[2];
          }
          if (menuStep === 1) {
            menuStep++;
            return 'Skip next';
          }
          return undefined;
        },
      },
    };
    await commands.handle('', managerCtx);
    expect(menuOptions[1]).toContain('Skip next');
    expect((await store.read(target.sessionId)).schedules[0]?.nextRunAt).toBe(now + 180_000);
  } finally {
    await rm(profileDir, { recursive: true, force: true });
  }
});

test('one-time schedules reject skip without confirmation or mutation', async () => {
  const profileDir = await realpath(await mkdtemp(join(tmpdir(), 'pi-do-later-skip-once-')));
  const target = { runtime: 'pi' as const, profileDir, sessionId: randomUUID(), cwd: '/project' };
  const now = Date.now();
  const dueAt = now + 60_000;
  const job = {
    id: randomUUID(),
    revision: 0,
    target,
    prompt: 'Review status',
    schedule: { kind: 'once' as const, at: dueAt },
    state: 'enabled' as const,
    createdAt: now,
    updatedAt: now,
    nextRunAt: dueAt,
  };
  const store = new Store(target);
  const commands = new Commands(new Scheduler(store));
  const notices: string[] = [];
  let confirmations = 0;
  const ctx: CommandSession = {
    target,
    current: () => true,
    resumable: () => true,
    ui: {
      select: async () => undefined,
      input: async () => undefined,
      confirm: async () => {
        confirmations++;
        return true;
      },
      notify: text => {
        notices.push(text);
      },
    },
  };

  try {
    await store.update(target.sessionId, doc => {
      doc.schedules.push(job);
      return { changed: true, value: undefined };
    });
    await commands.handle(`skip ${job.id}`, ctx);
    const doc = await store.read(target.sessionId);
    expect(notices.at(-1)).toContain('Only a recurring schedule');
    expect(confirmations).toBe(0);
    expect(doc.schedules[0]).toMatchObject({ id: job.id, nextRunAt: dueAt, revision: 0 });
    expect(doc.executions).toHaveLength(0);
  } finally {
    await rm(profileDir, { recursive: true, force: true });
  }
});

test('skipping an overdue occurrence clears the catch-up window without shifting cadence', async () => {
  const profileDir = await realpath(await mkdtemp(join(tmpdir(), 'pi-do-later-skip-overdue-')));
  const target = { runtime: 'pi' as const, profileDir, sessionId: randomUUID(), cwd: '/project' };
  const now = Date.now();
  const rule = { kind: 'interval' as const, everyMs: 60_000, anchorAt: now - 300_000 };
  const dueAt = now - 180_000;
  const job = {
    id: randomUUID(),
    revision: 0,
    target,
    prompt: 'Review status',
    schedule: rule,
    state: 'enabled' as const,
    createdAt: now,
    updatedAt: now,
    nextRunAt: dueAt,
  };
  const store = new Store(target);
  const scheduler = new Scheduler(store, () => now);

  try {
    await store.update(target.sessionId, doc => {
      doc.schedules.push(job);
      return { changed: true, value: undefined };
    });
    const nextRunAt = await scheduler.skip(job);
    const doc = await store.read(target.sessionId);
    expect(nextRunAt).toBe(now + 60_000);
    expect(doc.schedules[0]?.nextRunAt).toBe(nextRunAt);
    expect(doc.executions[0]).toMatchObject({ dueAt, status: 'skipped' });
  } finally {
    await rm(profileDir, { recursive: true, force: true });
  }
});

test('pause, resume, run, and delete preserve schedule state', async () => {
  const profileDir = await realpath(await mkdtemp(join(tmpdir(), 'do-later-actions-')));
  const target = { runtime: 'omp' as const, profileDir, sessionId: randomUUID(), cwd: '/project' };
  const store = new Store(target);
  const scheduler = new Scheduler(store, () => Date.parse('2026-12-21T03:00:00Z'));
  const commands = new Commands(scheduler);
  const notices: string[] = [];
  const timers = new Map<number, () => void>();
  let nextTimer = 0;
  const sent: string[] = [];
  const session: CommandSession & {
    eligible: () => boolean;
    pending: () => boolean;
    receipts: () => ReadonlySet<string>;
    timer: (callback: () => void, delay: number) => () => void;
    send: (text: string) => void;
    notify: () => void;
  } = {
    target,
    current: () => true,
    resumable: () => true,
    ui: {
      select: async () => undefined,
      input: async () => undefined,
      confirm: async () => true,
      notify: text => {
        notices.push(text);
      },
    },
    eligible: () => true,
    pending: () => false,
    receipts: () => new Set(),
    timer: callback => {
      const id = ++nextTimer;
      timers.set(id, callback);
      return () => timers.delete(id);
    },
    send: text => {
      sent.push(text);
    },
    notify: () => {},
  };

  scheduler.start(session);
  try {
    await commands.handle('every monday at 10am "Review tasks"', session);
    const job = (await store.read(target.sessionId)).schedules[0];
    if (!job) throw new Error('Schedule creation failed.');
    expect(job.schedule.kind).toBe('weekly');
    await commands.handle(`pause ${job.id}`, session);
    expect((await store.read(target.sessionId)).schedules[0]?.state).toBe('paused');
    await commands.handle(`resume ${job.id}`, session);
    expect((await store.read(target.sessionId)).schedules[0]?.state).toBe('enabled');
    await commands.handle(`run ${job.id}`, session);
    expect(sent).toHaveLength(1);
    const run = (await store.read(target.sessionId)).executions[0];
    expect(run?.status).toBe('submitting');
    await commands.handle(`delete ${job.id}`, session);
    expect(notices.at(-1)).toContain('outstanding');
    if (!run) throw new Error('Execution record missing.');
    await scheduler.observe(run.id, target);
    await commands.handle(`delete ${job.id}`, session);
    expect((await store.read(target.sessionId)).schedules).toHaveLength(0);
    expect((await store.read(target.sessionId)).executions).toHaveLength(0);
    expect(notices.at(-1)).toContain('deleted');
  } finally {
    scheduler.stop();
    expect(timers.size).toBe(0);
    await rm(profileDir, { recursive: true, force: true });
  }
});
