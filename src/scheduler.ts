import { randomUUID } from 'node:crypto';
import { active, issue, sameTarget } from './model.ts';
import type { ExecutionRecord, ScheduledPrompt, SessionDocument, SessionTarget } from './model.ts';
import { minute, nextRun } from './schedule.ts';
import type { Store } from './store.ts';

const receiptWindow = 5 * minute;
const recheck = minute;
const marker = (id: string) => `[pi-do-later run: ${id}]`;
export function receipt(text: string): string | undefined {
  return /\n\n\[(?:pi-do-later|Do Later) run: ([a-f0-9-]{36})\]$/.exec(text)?.[1];
}
export function userReceipt(message: { role: string; content?: unknown }): string | undefined {
  if (message.role !== 'user') return;
  if (typeof message.content === 'string') return receipt(message.content);
  if (!Array.isArray(message.content)) return;
  return receipt(
    message.content
      .filter(
        (part): part is { type: 'text'; text: string } =>
          part?.type === 'text' && typeof part.text === 'string',
      )
      .map(part => part.text)
      .join('\n'),
  );
}

export interface LiveSession {
  target: SessionTarget;
  eligible(): boolean;
  pending(): boolean;
  receipts(): ReadonlySet<string>;
  timer(callback: () => void, delay: number): () => void;
  send(prompt: string): void | Promise<void>;
  notify(text: string, kind?: 'info' | 'warning' | 'error'): void;
}

function pruneHistory(doc: SessionDocument, job: ScheduledPrompt): void {
  const recent = doc.executions.filter(entry => entry.scheduleId === job.id);
  if (recent.length <= 20) return;
  const keep = new Set(recent.slice(-20));
  const lastDelivered = recent.findLast(entry => entry.status === 'delivered');
  if (lastDelivered && !keep.has(lastDelivered)) {
    const oldest = recent.at(-20);
    if (oldest && !active(oldest)) keep.delete(oldest);
    keep.add(lastDelivered);
  }
  doc.executions = doc.executions.filter(
    entry => entry.scheduleId !== job.id || keep.has(entry) || active(entry),
  );
}

function settle(
  doc: SessionDocument,
  run: ExecutionRecord,
  status: 'delivered' | 'failed' | 'unconfirmed',
  at: number,
): void {
  const job = doc.schedules.find(job => job.id === run.scheduleId);
  if (!job) throw new Error('Missing schedule for execution');
  const late = !active(run);
  run.status = status;
  run.settledAt = at;
  if (status === 'delivered') delete run.failure;
  if (!late) {
    if (status === 'unconfirmed') {
      job.state = 'paused';
      run.failure = {
        code: 'receipt_missing',
        message: 'Inspect the original transcript and queue before retrying.',
      };
    } else if (status === 'failed') {
      run.failure = {
        code: 'host_rejected',
        message: 'The host rejected the prompt before it entered the queue.',
      };
    }
    if (job.schedule.kind === 'once') {
      job.nextRunAt = null;
      if (status !== 'unconfirmed') job.state = 'completed';
    } else if (run.dueAt !== undefined) {
      job.nextRunAt = nextRun(job.schedule, Math.max(at, run.dueAt));
    }
    job.updatedAt = at;
  }

  pruneHistory(doc, job);
}

type Loop = {
  session: LiveSession;
  stopWatch?: () => void;
  stopTimer?: () => void;
  running: boolean;
  dirty: boolean;
  nextAt?: number;
};

export class Scheduler {
  #state: Loop | undefined;
  constructor(
    readonly store: Store,
    readonly now = Date.now,
  ) {}

  start(session: LiveSession): void {
    this.stop();
    const state: Loop = { session, running: false, dirty: false };
    this.#state = state;
    void this.store
      .watchSession(
        session.target.sessionId,
        () => this.#arm(state, 10),
        error => this.#report(state, error),
      )
      .then(stop => {
        if (this.#state === state) {
          state.stopWatch = stop;
          this.#arm(state, 10);
        } else stop();
      })
      .catch(error => this.#report(state, error));
  }

  stop(): void {
    const state = this.#state;
    this.#state = undefined;
    state?.stopTimer?.();
    state?.stopWatch?.();
  }

  wake(): void {
    if (this.#state) this.#arm(this.#state, 10);
  }

  #report(state: Loop, error: unknown): void {
    if (this.#state === state) state.session.notify(`pi-do-later: ${issue(error)}`, 'error');
  }

  #arm(state: Loop, delay: number): void {
    if (this.#state !== state) return;
    if (state.running) {
      state.dirty = true;
      return;
    }

    const nextAt = this.now() + delay;
    if (state.nextAt !== undefined && state.nextAt <= nextAt) return;

    state.stopTimer?.();
    state.nextAt = nextAt;
    state.stopTimer = state.session.timer(() => {
      delete state.nextAt;
      delete state.stopTimer;
      state.running = true;
      void this.#tick(state)
        .catch(error => {
          this.#report(state, error);
          return recheck;
        })
        .then(delay => {
          state.running = false;
          const dirty = state.dirty;
          state.dirty = false;
          if (dirty) this.#arm(state, 10);
          else if (delay !== undefined) this.#arm(state, delay);
        });
    }, delay);
  }

  async #tick(state: Loop): Promise<number | undefined> {
    const session = state.session;
    if (this.#state !== state) return;
    const { sessionId } = session.target;
    let doc = await this.store.read(sessionId);

    if (this.#state !== state) return;
    if (!session.eligible())
      return doc.schedules.some(job => job.state === 'enabled') ? recheck : undefined;

    const open = doc.executions.find(active);
    const uncertain = doc.executions.filter(run => run.status === 'unconfirmed');

    if (open || uncertain.length) {
      const seen = session.receipts();
      if (
        (open && (seen.has(open.id) || this.now() >= open.attemptedAt + receiptWindow)) ||
        uncertain.some(run => seen.has(run.id))
      ) {
        const reconciled = await this.store.update(sessionId, doc => {
          let delivered = false;
          let uncertain = false;
          for (const run of doc.executions) {
            const job = doc.schedules.find(entry => entry.id === run.scheduleId);
            if (
              job &&
              sameTarget(job.target, session.target) &&
              (active(run) || run.status === 'unconfirmed') &&
              seen.has(run.id)
            ) {
              settle(doc, run, 'delivered', this.now());
              delivered = true;
            } else if (active(run) && this.now() >= run.attemptedAt + receiptWindow) {
              settle(doc, run, 'unconfirmed', this.now());
              uncertain = true;
            }
          }
          return { changed: delivered || uncertain, value: { doc, delivered, uncertain } };
        });

        doc = reconciled.doc;
        if (this.#state !== state || !session.eligible()) return;
        if (reconciled.delivered) session.notify('pi-do-later: recovered a delivery receipt.');
        if (reconciled.uncertain)
          session.notify(
            'pi-do-later: delivery unconfirmed. Inspect the original transcript and queue.',
            'warning',
          );
      }
    }

    const waiting = doc.executions.find(active);
    if (waiting)
      return Math.max(10, Math.min(recheck, waiting.attemptedAt + receiptWindow - this.now()));

    const next = doc.schedules
      .filter(
        job =>
          job.state === 'enabled' &&
          job.nextRunAt !== null &&
          sameTarget(job.target, session.target),
      )
      .sort((a, b) => (a.nextRunAt ?? 0) - (b.nextRunAt ?? 0))[0];

    if (!next || next.nextRunAt === null) return;
    if (next.nextRunAt > this.now()) return Math.min(recheck, next.nextRunAt - this.now());
    if (session.pending() && doc.executions.some(run => run.status === 'unconfirmed'))
      return recheck;

    await this.#submit(state, next, false);
    return recheck;
  }

  async skip(job: ScheduledPrompt): Promise<number> {
    const now = this.now();
    let nextRunAt: number | undefined;
    await this.store.update(job.target.sessionId, doc => {
      const saved = doc.schedules.find(entry => entry.id === job.id);
      if (!saved || saved.revision !== job.revision || saved.updatedAt !== job.updatedAt)
        throw new Error('Schedule changed. Reopen the manager.');
      if (saved.schedule.kind === 'once' || saved.nextRunAt === null)
        throw new Error('Only a recurring schedule with a next run can be skipped.');
      if (doc.executions.some(run => run.scheduleId === job.id && active(run)))
        throw new Error('A submission is outstanding. Wait for a result before skipping.');
      const dueAt = saved.nextRunAt;
      const next = nextRun(saved.schedule, Math.max(now, dueAt));
      if (next === null) throw new Error('No later occurrence exists to skip.');
      nextRunAt = next;
      doc.executions.push({
        id: randomUUID(),
        scheduleId: saved.id,
        revision: saved.revision,
        trigger: 'skip',
        dueAt,
        attemptedAt: now,
        settledAt: now,
        status: 'skipped',
      });
      saved.nextRunAt = next;
      saved.updatedAt = now;
      saved.revision++;
      pruneHistory(doc, saved);
      return { changed: true, value: undefined };
    });
    if (nextRunAt === undefined) throw new Error('No later occurrence exists to skip.');
    this.wake();
    return nextRunAt;
  }

  async run(job: ScheduledPrompt, latest?: ExecutionRecord): Promise<void> {
    const state = this.#state;
    if (!state || !sameTarget(job.target, state.session.target) || !state.session.eligible())
      throw new Error('Reopen the original session in its recorded working directory.');
    await this.#submit(state, job, true, latest);
  }

  async #submit(
    state: Loop,
    selected: ScheduledPrompt,
    manual: boolean,
    latest?: ExecutionRecord,
  ): Promise<void> {
    const live = state.session;
    const { sessionId } = live.target;

    const claim = await this.store.update(sessionId, doc => {
      const job = doc.schedules.find(candidate => candidate.id === selected.id);
      const blocked = doc.executions.some(active);
      const last = doc.executions.findLast(run => run.scheduleId === selected.id);
      const retry = last?.status === 'failed' || last?.status === 'unconfirmed';
      const now = this.now();

      if (
        !job ||
        !sameTarget(job.target, live.target) ||
        job.revision !== selected.revision ||
        job.updatedAt !== selected.updatedAt ||
        blocked ||
        (!manual && (job.state !== 'enabled' || job.nextRunAt === null || job.nextRunAt > now)) ||
        (manual &&
          (last?.id !== latest?.id ||
            last?.status !== latest?.status ||
            (job.nextRunAt === null && !retry) ||
            (last?.status === 'unconfirmed' && live.pending())))
      ) {
        if (manual)
          throw new Error(
            'Schedule changed, already ran, or has an outstanding prompt. Refresh and check the original queue.',
          );
        return { changed: false, value: undefined };
      }

      const run: ExecutionRecord = {
        id: randomUUID(),
        scheduleId: job.id,
        revision: job.revision,
        trigger: manual ? 'manual' : 'automatic',
        attemptedAt: now,
        status: 'submitting',
      };
      if (job.nextRunAt !== null && (job.nextRunAt <= now || job.schedule.kind === 'once'))
        run.dueAt = job.nextRunAt;
      doc.executions.push(run);
      return {
        changed: true,
        value: {
          run,
          prompt: job.prompt,
          repeatsUnconfirmed: manual && last?.status === 'unconfirmed',
        },
      };
    });
    if (!claim) return;
    const { run, prompt, repeatsUnconfirmed } = claim;
    let blocked: string | undefined;
    try {
      if (this.#state !== state || !live.eligible())
        blocked = 'Target changed before dispatch. Prompt not sent.';
      else if (repeatsUnconfirmed && live.pending())
        blocked = 'The original queue is no longer clear. Prompt not sent.';
    } catch (error) {
      blocked = `Cannot verify delivery target. Prompt not sent: ${issue(error)}`;
    }
    if (blocked) {
      await this.store.update(sessionId, doc => {
        const index = doc.executions.findIndex(
          entry => entry.id === run.id && entry.status === 'submitting',
        );
        if (index >= 0) doc.executions.splice(index, 1);
        return { changed: index >= 0, value: undefined };
      });
      if (manual) throw new Error(blocked);
      this.#report(state, blocked);
      return;
    }
    let sending: void | Promise<void>;
    try {
      sending = live.send(`${prompt}\n\n${marker(run.id)}`);
    } catch {
      await this.#record(run.id, 'unconfirmed', live.target);
      return;
    }
    if (sending) {
      try {
        await sending;
      } catch (error) {
        await this.#record(
          run.id,
          error instanceof Error && error.name === 'PromptDroppedError' ? 'failed' : 'unconfirmed',
          live.target,
        );
        return;
      }
      await this.#record(run.id, 'queued', live.target);
    } else if (manual) live.notify('pi-do-later: submitted; waiting for the user message.');
    this.wake();
  }

  async observe(id: string, target: SessionTarget): Promise<void> {
    await this.#record(id, 'delivered', target);
  }

  async #record(
    id: string,
    status: 'queued' | 'delivered' | 'failed' | 'unconfirmed',
    target: SessionTarget,
  ): Promise<void> {
    const changed = await this.store.update(target.sessionId, doc => {
      const run = doc.executions.find(run => run.id === id);
      const job = run && doc.schedules.find(job => job.id === run.scheduleId);
      if (
        !job ||
        !run ||
        !sameTarget(job.target, target) ||
        (!active(run) && !(run.status === 'unconfirmed' && status === 'delivered'))
      ) {
        return { changed: false, value: false };
      }
      if (status === 'queued') run.status = status;
      else settle(doc, run, status, this.now());
      return { changed: true, value: true };
    });
    const live = this.#state?.session;
    if (changed && live && sameTarget(live.target, target)) {
      const detail = {
        delivered: 'Prompt delivered.',
        queued: 'Prompt queued.',
        failed: 'Host rejected the prompt.',
        unconfirmed: 'Delivery unconfirmed. Inspect the original transcript and queue.',
      };
      live.notify(
        `pi-do-later: ${detail[status]}`,
        status === 'failed' || status === 'unconfirmed' ? 'warning' : 'info',
      );
      this.wake();
    }
  }
}
