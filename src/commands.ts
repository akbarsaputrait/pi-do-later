import { randomUUID } from 'node:crypto';
import { active, confirmsBeforeSave, issue, sameTarget, within } from './model.ts';
import type { ExecutionRecord, ScheduledPrompt, SessionDocument, SessionTarget } from './model.ts';
import {
  describe,
  formatTime,
  localZone,
  nextRun,
  parseTime,
  promptSchema,
  splitDraft,
  zone,
} from './schedule.ts';
import type { ScheduleDefinition } from './schedule.ts';
import type { Scheduler } from './scheduler.ts';

export const commandName = 'do-later';
export const commandDescription = 'Schedule prompts for this session';
const help =
  '/do-later [list | add | edit <id> | pause <id> | resume <id> | run <id> | skip <id> | delete <id> | settings | help]\\n' +
  '/do-later tomorrow at 9am "Review my project"\n' +
  'Also: in 30 minutes; every 30 minutes; every day at 09:00; every monday at 10am; every weekday at 08:30. ' +
  'Use “in Asia/Jakarta” after a calendar time to override its time zone. Prompts wait for their original open session. ' +
  'Use /do-later settings for the default time zone and confirmation behavior.';

const commandOptions = [
  { value: 'list', label: 'list', description: 'List schedules in this profile' },
  { value: 'add', label: 'add', description: 'Create a schedule interactively' },
  { value: 'settings', label: 'settings', description: 'Change time zone and confirmation' },
  { value: 'edit ', label: 'edit <id>', description: 'Edit a schedule prompt or timing' },
  { value: 'pause ', label: 'pause <id>', description: 'Stop future automatic delivery' },
  { value: 'resume ', label: 'resume <id>', description: 'Re-enable future delivery' },
  { value: 'run ', label: 'run <id>', description: 'Send one schedule now' },
  { value: 'skip ', label: 'skip <id>', description: 'Skip the next recurring occurrence' },
  { value: 'delete ', label: 'delete <id>', description: 'Delete a schedule and its history' },
  { value: 'help', label: 'help', description: 'Show accepted time expressions' },
];

export function commandCompletions(
  prefix: string,
): { value: string; label: string; description: string }[] | null {
  const query = prefix.trimStart().toLowerCase();
  if (/\s/.test(query)) return null;
  const matches = commandOptions.filter(option => option.label.startsWith(query));
  return matches.length ? matches : null;
}

interface NativeUI {
  select(title: string, options: string[]): Promise<string | undefined>;
  input(title: string, placeholder?: string): Promise<string | undefined>;
  confirm(title: string, message: string): Promise<boolean>;
  notify(message: string, level?: 'info' | 'warning' | 'error'): void;
}
export interface CommandSession {
  ui: NativeUI;
  target: SessionTarget;
  current(): boolean;
  resumable(): boolean;
  fallback?(draft: { when: string; prompt: string; problem: string }): void | Promise<void>;
}

type Row = { job: ScheduledPrompt; history: ExecutionRecord[] };
const clean = (text: string) =>
  text.replace(/[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, ' ');
const unfinished = (doc: SessionDocument, id: string) =>
  doc.executions.some(run => run.scheduleId === id && active(run));

function requireCurrent(ctx: CommandSession): void {
  if (!ctx.current()) throw new Error('Session changed. Reopen /do-later.');
}
function displayDate(rule: ScheduleDefinition, at: number, fallback: string): string {
  return formatTime(at, 'timeZone' in rule ? rule.timeZone : fallback);
}
function result(run: ExecutionRecord | undefined): string {
  if (!run) return 'No runs yet';
  return (
    {
      submitting: 'Submitting',
      queued: 'Queued',
      delivered: 'Delivered',
      failed: 'Failed',
      unconfirmed: 'Delivery unconfirmed',
      skipped: 'Skipped',
    }[run.status] + (run.failure ? `: ${run.failure.message}` : '')
  );
}

export class Commands {
  constructor(readonly scheduler: Scheduler) {}

  async create(
    ctx: CommandSession,
    prompt: string,
    rule: ScheduleDefinition,
    timeZone: string,
  ): Promise<ScheduledPrompt | undefined> {
    requireCurrent(ctx);
    if (!ctx.resumable())
      throw new Error(
        'pi-do-later needs a saved session. Send a regular message and wait for its reply, then try again.',
      );
    if (within(ctx.target.cwd, this.scheduler.store.root))
      throw new Error('pi-do-later storage must be outside the working directory.');

    const content = promptSchema.parse(prompt);
    const at = nextRun(rule, Date.now());
    if (at === null) throw new Error('Choose a future date and time.');

    const settings = await this.scheduler.store.settings();
    if (
      confirmsBeforeSave(settings) &&
      !(await ctx.ui.confirm(
        'Save scheduled prompt?',
        `${clean(content)}\n${this.#preview(rule, at, timeZone)}\n${clean(ctx.target.cwd)} · ${clean(ctx.target.sessionId)}`,
      ))
    )
      return;

    const job = await this.scheduler.store.update(ctx.target.sessionId, doc => {
      requireCurrent(ctx);
      const now = Date.now();
      const nextRunAt = rule.kind === 'once' ? nextRun(rule, now) : at;
      if (nextRunAt === null) throw new Error('Choose a future date and time.');

      const job: ScheduledPrompt = {
        id: randomUUID(),
        revision: 0,
        target: ctx.target,
        prompt: content,
        schedule: rule,
        state: 'enabled',
        createdAt: now,
        updatedAt: now,
        nextRunAt,
      };

      doc.schedules.push(job);
      return { changed: true, value: job };
    });

    this.scheduler.wake();
    ctx.ui.notify(
      `pi-do-later: created ${job.id.slice(0, 8)} · ${displayDate(rule, at, timeZone)}`,
    );
    return job;
  }

  async handle(args: string, ctx: CommandSession): Promise<void> {
    try {
      requireCurrent(ctx);
      const timeZone = (await this.scheduler.store.settings()).defaultTimeZone ?? localZone();
      const text = args.trim();
      const [name = '', ...rest] = text.split(/\s+/);
      const action = name.toLowerCase();

      if (action === 'help') {
        if (rest.length) throw new Error('Use /do-later help without arguments.');
        ctx.ui.notify(help);
        return;
      }

      if (!text) {
        await this.#manager(ctx, timeZone);
        return;
      }

      if (action === 'add') {
        if (rest.length) throw new Error('Use /do-later add, or /do-later <when> "<prompt>".');
        await this.#add(ctx, timeZone);
        return;
      }

      if (action === 'settings') {
        if (rest.length) throw new Error('Use /do-later settings without arguments.');
        await this.#settings(ctx, timeZone);
        return;
      }

      if (action === 'list') {
        if (rest.length) throw new Error('Use /do-later list without arguments.');
        const rows = await this.#rows(ctx);
        ctx.ui.notify(
          rows.length
            ? rows.map(row => this.#label(row, ctx, timeZone)).join('\n')
            : 'No schedules. Use /do-later add.',
        );
        return;
      }
      if (
        action === 'edit' ||
        action === 'pause' ||
        action === 'resume' ||
        action === 'run' ||
        action === 'skip' ||
        action === 'delete'
      ) {
        if (!rest[0] || rest.length !== 1) throw new Error(`Use /do-later ${action} <id>.`);
        const row = await this.#find(ctx, rest[0]);
        await this.#manage(action, row, ctx, timeZone);
        return;
      }

      const draft = splitDraft(text);
      let rule: ScheduleDefinition;
      try {
        rule = parseTime(draft.when, Date.now(), timeZone);
      } catch (error) {
        const problem = issue(error);
        if (ctx.fallback) {
          await ctx.fallback({ when: draft.when, prompt: draft.prompt, problem });
          return;
        }
        await this.#add(ctx, timeZone, draft, problem);
        return;
      }

      await this.create(ctx, draft.prompt, rule, timeZone);
    } catch (error) {
      ctx.ui.notify(`pi-do-later: ${issue(error)}`, 'error');
    }
  }

  async #rows(ctx: CommandSession): Promise<Row[]> {
    const docs = await this.scheduler.store.list();
    return docs
      .flatMap(doc =>
        doc.schedules.map(job => ({
          job,
          history: doc.executions.filter(run => run.scheduleId === job.id),
        })),
      )
      .sort(
        (a, b) =>
          Number(sameTarget(b.job.target, ctx.target)) -
            Number(sameTarget(a.job.target, ctx.target)) ||
          (a.job.nextRunAt ?? Infinity) - (b.job.nextRunAt ?? Infinity) ||
          a.job.id.localeCompare(b.job.id),
      );
  }

  async #find(ctx: CommandSession, prefix: string): Promise<Row> {
    const rows = (await this.#rows(ctx)).filter(row => row.job.id.startsWith(prefix.toLowerCase()));
    if (rows.length > 1) throw new Error('That ID prefix is ambiguous. Use the full ID.');
    if (!rows[0]) throw new Error('Schedule not found. Use /do-later list.');
    return rows[0];
  }

  #label(row: Row, ctx: CommandSession, tz: string): string {
    const { job, history } = row;
    const next =
      job.state === 'completed' || job.nextRunAt === null
        ? 'No next run'
        : displayDate(job.schedule, job.nextRunAt, tz);
    const target = sameTarget(ctx.target, job.target)
      ? 'This session'
      : `Other session ${clean(job.target.sessionId).slice(0, 12)}`;
    const pending =
      job.state === 'enabled' && !sameTarget(ctx.target, job.target)
        ? ' · Pending: open original session'
        : '';
    return `${next} · ${job.state}${pending} · ${clean(job.prompt).slice(0, 56)} · ${describe(job.schedule)} · ${target} · ${result(history.at(-1))} · ${job.id.slice(0, 8)}`;
  }

  #preview(rule: ScheduleDefinition, at: number, tz: string): string {
    const calendar =
      'timeZone' in rule ? '\nClock changes: skip missing times; use the first repeated time.' : '';
    return `${describe(rule)}\nNext: ${displayDate(rule, at, tz)}${calendar}`;
  }

  async #settings(ctx: CommandSession, tz: string): Promise<string | undefined> {
    const settings = await this.scheduler.store.settings();
    const confirm = confirmsBeforeSave(settings);
    const setting = await ctx.ui.select('pi-do-later: Settings', [
      `Default time zone: ${tz}`,
      `Confirm before saving: ${confirm ? 'On' : 'Off'}`,
      'Back',
    ]);
    if (setting?.startsWith('Default time zone')) {
      const value = await ctx.ui.input('Default IANA time zone', tz);
      if (value === undefined) return;
      requireCurrent(ctx);
      const updated = zone(value.trim());
      await this.scheduler.store.setZone(updated);
      ctx.ui.notify(`pi-do-later: default time zone set to ${updated}.`);
      return updated;
    }
    if (setting?.startsWith('Confirm before saving')) {
      const next = await ctx.ui.select('Confirm before saving new schedules?', [
        'On — ask before saving',
        'Off — save immediately',
      ]);
      if (next === undefined) return;
      requireCurrent(ctx);
      const enabled = next.startsWith('On');
      await this.scheduler.store.setConfirmation(enabled);
      ctx.ui.notify(`pi-do-later: confirmation ${enabled ? 'enabled' : 'disabled'}.`);
    }
  }

  async #add(
    ctx: CommandSession,
    tz: string,
    draft?: { when: string; prompt: string },
    problem?: string,
  ): Promise<void> {
    if (problem) ctx.ui.notify(problem, 'warning');
    const when = await ctx.ui.input(
      problem ? 'Enter an exact schedule' : 'When should this run?',
      draft?.when ?? 'tomorrow at 9am',
    );
    if (when === undefined) return;
    const rule = parseTime(when, Date.now(), tz);
    const prompt = draft?.prompt ?? (await ctx.ui.input('Prompt to send'));
    if (prompt !== undefined) await this.create(ctx, prompt, rule, tz);
  }

  async #manager(ctx: CommandSession, initialZone: string): Promise<void> {
    let tz = initialZone;
    while (ctx.current()) {
      const rows = await this.#rows(ctx);
      const labels = rows.map(row => this.#label(row, ctx, tz));
      const choice = await ctx.ui.select(
        rows.length ? 'pi-do-later' : 'pi-do-later: No schedules',
        ['Add schedule', 'Settings', ...labels],
      );
      if (choice === undefined) return;
      requireCurrent(ctx);
      try {
        if (choice === 'Add schedule') {
          await this.#add(ctx, tz);
          continue;
        }
        if (choice === 'Settings') {
          tz = (await this.#settings(ctx, tz)) ?? tz;
          continue;
        }
        const row = rows[labels.indexOf(choice)];
        if (!row) continue;
        const { job, history } = row;
        const last = history.at(-1);
        const options = ['Edit', 'History', 'Delete'];
        if (job.state === 'enabled') options.push('Pause');
        if (job.state === 'paused' && job.nextRunAt !== null) options.push('Resume');
        if (job.schedule.kind !== 'once' && job.nextRunAt !== null) options.push('Skip next');
        if (
          sameTarget(job.target, ctx.target) &&
          (job.nextRunAt !== null || last?.status === 'unconfirmed' || last?.status === 'failed')
        )
          options.push('Run now');
        const next =
          job.nextRunAt === null
            ? 'No next run'
            : `Next: ${displayDate(job.schedule, job.nextRunAt, tz)}`;
        const selected = await ctx.ui.select(
          `${clean(job.prompt)}\n${next} · ${job.state}\n${describe(job.schedule)}\n${clean(job.target.cwd)} · ${clean(job.target.sessionId)}\n${result(last)}\nSchedule ID: ${job.id}`,
          options,
        );
        if (selected === 'History') {
          await ctx.ui.select(
            history.length ? 'Recent execution history' : 'No execution history',
            [...history]
              .reverse()
              .map(
                run =>
                  `${formatTime(run.attemptedAt, tz)} · ${run.trigger} · ${result(run)}${run.dueAt === undefined ? '' : ` · due ${formatTime(run.dueAt, tz)}`}`,
              )
              .concat('Back'),
          );
        } else if (
          selected === 'Edit' ||
          selected === 'Delete' ||
          selected === 'Pause' ||
          selected === 'Resume' ||
          selected === 'Run now' ||
          selected === 'Skip next'
        ) {
          const action = {
            Edit: 'edit',
            Delete: 'delete',
            Pause: 'pause',
            Resume: 'resume',
            'Run now': 'run',
            'Skip next': 'skip',
          } as const;
          await this.#manage(action[selected], row, ctx, tz);
        }
      } catch (error) {
        ctx.ui.notify(`pi-do-later: ${issue(error)}`, 'error');
      }
    }
  }

  async #manage(
    action: 'edit' | 'pause' | 'resume' | 'delete' | 'run' | 'skip',
    { job, history }: Row,
    ctx: CommandSession,
    tz: string,
  ): Promise<void> {
    requireCurrent(ctx);
    let edited: { prompt: string; schedule: ScheduleDefinition; at: number | null } | undefined;

    if (action === 'edit') {
      const prompt = await ctx.ui.input('New prompt (blank keeps existing)', clean(job.prompt));
      if (prompt === undefined) return;
      const when = await ctx.ui.input(
        'New time expression (blank keeps existing)',
        describe(job.schedule),
      );
      if (when === undefined) return;
      const schedule = when.trim() ? parseTime(when, Date.now(), tz) : job.schedule;
      const at = when.trim() ? nextRun(schedule, Date.now()) : job.nextRunAt;
      edited = { prompt: prompt.trim() ? promptSchema.parse(prompt) : job.prompt, schedule, at };
      const detail = at === null ? 'No future automatic run' : this.#preview(schedule, at, tz);
      if (
        !(await ctx.ui.confirm(
          'Save changes?',
          `${clean(edited.prompt)}\n${detail}\n${clean(job.target.cwd)} · ${clean(job.target.sessionId)}`,
        ))
      )
        return;
    } else if (action === 'delete') {
      if (!(await ctx.ui.confirm('Delete schedule and history?', clean(job.prompt)))) return;
    } else if (action === 'run') {
      if (!sameTarget(job.target, ctx.target))
        throw new Error('Reopen the original session to run this prompt.');
      const warning =
        history.at(-1)?.status === 'unconfirmed'
          ? '\nThe earlier prompt may already have run. This may repeat the work.'
          : '';
      if (!(await ctx.ui.confirm('Send prompt to this session?', `${clean(job.prompt)}${warning}`)))
        return;
      requireCurrent(ctx);
      await this.scheduler.run(job, history.at(-1));
      return;
    } else if (action === 'skip') {
      if (job.schedule.kind === 'once' || job.nextRunAt === null)
        throw new Error('Only a recurring schedule with a next run can be skipped.');
      const next = nextRun(job.schedule, Math.max(Date.now(), job.nextRunAt));
      const overdue =
        job.nextRunAt <= Date.now()
          ? '\\nSkipping this overdue run also clears missed catch-up occurrences.'
          : '';
      if (
        !(await ctx.ui.confirm(
          'Skip next occurrence?',
          `Skip: ${displayDate(job.schedule, job.nextRunAt, tz)}\\nNext: ${next === null ? 'No later occurrence' : displayDate(job.schedule, next, tz)}${overdue}`,
        ))
      )
        return;
      requireCurrent(ctx);
      const nextRunAt = await this.scheduler.skip(job);
      ctx.ui.notify(
        `pi-do-later: skipped ${displayDate(job.schedule, job.nextRunAt, tz)} · next ${displayDate(job.schedule, nextRunAt, tz)}.`,
      );
      return;
    } else if (action === 'resume' && history.at(-1)?.status === 'unconfirmed') {
      if (
        !(await ctx.ui.confirm(
          'Resume future occurrences?',
          'Check the original transcript and queue first. The unconfirmed occurrence is not replayed.',
        ))
      )
        return;
    }
    requireCurrent(ctx);

    await this.scheduler.store.update(job.target.sessionId, doc => {
      requireCurrent(ctx);
      const saved = doc.schedules.find(entry => entry.id === job.id);
      if (!saved || saved.revision !== job.revision || saved.updatedAt !== job.updatedAt)
        throw new Error('Schedule changed. Reopen the manager.');
      if (action !== 'pause' && unfinished(doc, job.id))
        throw new Error(
          'A submission is outstanding. Pause is available, but wait for a result before changing or deleting the schedule.',
        );
      const now = Date.now();
      if (action === 'delete') {
        doc.schedules = doc.schedules.filter(entry => entry !== saved);
        doc.executions = doc.executions.filter(run => run.scheduleId !== saved.id);
      } else if (action === 'pause') {
        if (saved.state !== 'enabled') throw new Error('Only an enabled schedule can be paused.');
        saved.state = 'paused';
      } else if (action === 'resume') {
        if (saved.state !== 'paused' || saved.nextRunAt === null)
          throw new Error('Nothing to resume. Edit to rearm a completed one-time schedule.');
        if (saved.schedule.kind !== 'once') saved.nextRunAt = nextRun(saved.schedule, now);
        saved.state = 'enabled';
      } else if (edited) {
        saved.prompt = edited.prompt;
        if (edited.schedule !== job.schedule) {
          const nextRunAt =
            edited.schedule.kind === 'once' ? nextRun(edited.schedule, now) : edited.at;
          if (nextRunAt === null) throw new Error('Choose a future time.');

          saved.schedule = edited.schedule;
          saved.nextRunAt = nextRunAt;
          if (saved.state === 'completed' || job.nextRunAt === null) saved.state = 'enabled';
        }
      }
      saved.updatedAt = now;
      if (action !== 'pause' || !unfinished(doc, job.id)) saved.revision++;
      return { changed: true, value: undefined };
    });

    this.scheduler.wake();
    ctx.ui.notify(
      `pi-do-later: ${{ edit: 'updated', pause: 'paused', resume: 'resumed', delete: 'deleted' }[action]} ${job.id.slice(0, 8)}.`,
    );
  }
}
