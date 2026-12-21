import { realpathSync, statSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import * as z from 'zod/mini';
import { Commands } from './commands.ts';
import type { CommandSession } from './commands.ts';
import { issue, sameTarget } from './model.ts';
import type { SessionTarget } from './model.ts';
import { localZone, resolve, weekdays } from './schedule.ts';
import { Scheduler, userReceipt } from './scheduler.ts';
import type { LiveSession } from './scheduler.ts';
import { Store } from './store.ts';

export type HostContext = {
  mode: string;
  hasUI: boolean;
  ui: CommandSession['ui'];
  sessionManager: {
    getSessionId(): string;
    getSessionFile(): string | undefined;
    getCwd(): string;
    getEntries(): readonly { type: string; message?: { role: string; content?: unknown } }[];
  };
  hasPendingMessages(): boolean;
};

type Host = Pick<LiveSession, 'send'> & {
  runtime: SessionTarget['runtime'];
  profile(): string;
  active(): boolean;
};

export const toolUnits = ['second', 'minute', 'hour', 'day'] as const;
const unit = z.enum(toolUnits);
const time = { time: z.string(), timeZone: z.optional(z.string()) };
const prompt = { prompt: z.string() };
const toolRequest = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('delay'), ...prompt, amount: z.number(), unit }),
  z.strictObject({ kind: z.literal('interval'), ...prompt, amount: z.number(), unit }),
  z.strictObject({ kind: z.literal('instant'), ...prompt, timestamp: z.string() }),
  z.strictObject({ kind: z.literal('local'), ...prompt, date: z.string(), ...time }),
  z.strictObject({ kind: z.literal('daily'), ...prompt, ...time }),
  z.strictObject({ kind: z.literal('weekdays'), ...prompt, ...time }),
  z.strictObject({ kind: z.literal('weekly'), ...prompt, day: z.enum(weekdays), ...time }),
]);

export const toolName = 'do_later';
export const toolDescription =
  'Create a scheduled prompt only when the user explicitly asks to schedule or follow up. Supply a structured delay, exact date/time, interval or calendar rule. Ask for clarification instead of guessing an hour or recurrence. Use singular duration units.';
export const toolKinds = [
  'delay',
  'interval',
  'instant',
  'local',
  'daily',
  'weekdays',
  'weekly',
] as const;
export const toolFieldHelp = {
  kind: 'Schedule type: delay (in 30 minutes), interval (every 30 minutes), instant (ISO timestamp), local (today, tomorrow, or exact date), daily, weekdays, or weekly.',
  prompt: 'Prompt delivered later as a user message.',
  amount: 'Positive whole number of units for delay or interval.',
  unit: 'Duration unit for delay or interval; intervals need at least 1 minute.',
  date: 'YYYY-MM-DD, today, or tomorrow for kind local.',
  timestamp: 'ISO date and time with an explicit offset for kind instant.',
  time: 'Exact time for calendar kinds, such as 09:00 or 9am.',
  timeZone: 'IANA time zone such as Asia/Jakarta; omit to use the host default.',
  day: 'Weekday name for kind weekly.',
} as const;

export class Integration {
  #live:
    | {
        scheduler: Scheduler;
        commands: Commands;
        capture: () => SessionTarget;
        target: SessionTarget;
        timer: LiveSession['timer'];
      }
    | undefined;
  constructor(readonly host: Host) {}

  start(ctx: HostContext, timer: LiveSession['timer']): void {
    this.stop();
    if (ctx.mode !== 'tui' || !ctx.hasUI) return;
    const storeName = this.host.profile();
    const systemRoot = realpathSync(storeName);
    const capture = (): SessionTarget => {
      const locator = ctx.sessionManager.getSessionFile();
      return {
        runtime: this.host.runtime,
        profileDir: systemRoot,
        sessionId: ctx.sessionManager.getSessionId(),
        cwd: realpathSync(ctx.sessionManager.getCwd()),
        ...(locator ? { sessionFile: resolvePath(locator) } : {}),
      };
    };
    const target = capture();
    const scheduler = new Scheduler(new Store(target));
    const live = { scheduler, commands: new Commands(scheduler), capture, target, timer };
    this.#live = live;
    scheduler.start({
      target,
      timer,
      eligible: () => this.#live === live && this.host.active() && sameTarget(target, capture()),
      pending: () => ctx.hasPendingMessages(),
      receipts: () => {
        const ids = new Set<string>();
        for (const entry of ctx.sessionManager.getEntries()) {
          const id = entry.type === 'message' && entry.message && userReceipt(entry.message);
          if (id) ids.add(id);
        }
        return ids;
      },
      send: this.host.send,
      notify: (message, kind) => ctx.ui.notify(message, kind),
    });
  }

  stop(): void {
    this.#live?.scheduler.stop();
    this.#live = undefined;
  }

  refreshed(ctx: HostContext): void {
    const live = this.#live;
    if (!live) return;
    if (sameTarget(live.target, live.capture())) live.scheduler.wake();
    else this.start(ctx, live.timer);
  }

  async message(ctx: HostContext, message: { role: string; content?: unknown }): Promise<void> {
    const id = userReceipt(message);
    const live = this.#live;
    if (live && id) {
      const target = live.capture();
      if (ctx.sessionManager.getSessionId() === target.sessionId)
        await live.scheduler.observe(id, target);
    }
  }

  #command(ctx: HostContext) {
    const live = this.#live;
    if (!live || !ctx.hasUI || ctx.mode !== 'tui')
      throw new Error('pi-do-later needs an interactive terminal session.');
    const target = live.capture();
    const session: CommandSession = {
      target,
      ui: ctx.ui,
      current: () =>
        this.#live === live &&
        this.host.active() &&
        sameTarget(target, live.capture()) &&
        target.sessionId === ctx.sessionManager.getSessionId(),
      resumable: () => {
        if (!target.sessionFile) return false;
        try {
          return statSync(target.sessionFile).isFile();
        } catch (error) {
          if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
          throw error;
        }
      },
      fallback: async ({ when, prompt, problem }) => {
        if (!session.current()) throw new Error('Session changed. Reopen /do-later.');
        await this.host.send(
          `[pi-do-later] The time expression ${JSON.stringify(when)} could not be parsed by /do-later (${problem}). Schedule the prompt ${JSON.stringify(prompt)} for this session with the do_later tool. Pass that prompt verbatim. If the time is ambiguous, unsupported, or in the past, ask the user for clarification instead of guessing.`,
        );
      },
    };
    return { ...live, session };
  }

  async command(ctx: HostContext, args: string): Promise<void> {
    try {
      const { commands, session } = this.#command(ctx);
      await commands.handle(args, session);
    } catch (error) {
      ctx.ui.notify(`pi-do-later: ${issue(error)}`, 'error');
    }
  }

  async tool(ctx: HostContext, params: unknown, signal?: AbortSignal): Promise<string> {
    const { commands, session, scheduler } = this.#command(ctx);
    const { prompt, ...request } = toolRequest.parse(params);
    const tz = (await scheduler.store.settings()).defaultTimeZone ?? localZone();
    const valid = { ...session, current: () => !signal?.aborted && session.current() };
    const job = await commands.create(valid, prompt, resolve(request, Date.now(), tz), tz);
    return job ? `Scheduled prompt saved: ${job.id}` : 'Not saved: user cancelled.';
  }
}
