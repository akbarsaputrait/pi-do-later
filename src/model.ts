import { relative, isAbsolute } from 'node:path';
import * as z from 'zod/mini';
import { definition, instant, promptSchema, timeZoneSchema } from './schedule.ts';

const path = z.string().check(z.refine(isAbsolute));
const nonempty = z.string().check(z.minLength(1));
const revision = z.int().check(z.minimum(0));
export const targetSchema = z.strictObject({
  runtime: z.enum(['pi', 'omp']),
  profileDir: path,
  sessionId: nonempty,
  sessionFile: z.optional(path),
  cwd: path,
});
export type SessionTarget = z.infer<typeof targetSchema>;
export type Profile = Pick<SessionTarget, 'runtime' | 'profileDir'>;

const job = z.strictObject({
  id: z.uuid(),
  revision,
  target: targetSchema,
  prompt: promptSchema,
  schedule: definition,
  state: z.enum(['enabled', 'paused', 'completed']),
  createdAt: instant,
  updatedAt: instant,
  nextRunAt: z.nullable(instant),
});
export type ScheduledPrompt = z.infer<typeof job>;
const run = z.strictObject({
  id: z.uuid(),
  scheduleId: z.uuid(),
  revision,
  trigger: z.enum(['automatic', 'manual', 'skip']),
  dueAt: z.optional(instant),
  attemptedAt: instant,
  settledAt: z.optional(instant),
  status: z.enum(['submitting', 'queued', 'delivered', 'failed', 'unconfirmed', 'skipped']),
  failure: z.optional(z.strictObject({ code: nonempty, message: nonempty })),
});
export type ExecutionRecord = z.infer<typeof run>;
export const active = (record: ExecutionRecord) =>
  record.status === 'submitting' || record.status === 'queued';
export const documentSchema = z
  .strictObject({ schemaVersion: z.literal(1), schedules: z.array(job), executions: z.array(run) })
  .check(
    z.refine(doc => {
      const jobs = new Map(doc.schedules.map(job => [job.id, job]));
      const occurrences = new Set<string>();
      if (
        jobs.size !== doc.schedules.length ||
        new Set(doc.executions.map(run => run.id)).size !== doc.executions.length ||
        doc.executions.filter(active).length > 1
      )
        return false;
      for (const task of doc.schedules) {
        if (
          (task.state === 'enabled' && task.nextRunAt === null) ||
          (task.state === 'completed' && task.nextRunAt !== null)
        )
          return false;
        if (
          task.schedule.kind === 'once' &&
          task.nextRunAt !== null &&
          task.schedule.at !== task.nextRunAt
        )
          return false;
      }
      for (const record of doc.executions) {
        if (!jobs.has(record.scheduleId) || active(record) === (record.settledAt !== undefined))
          return false;
        if (
          (record.trigger === 'skip') !== (record.status === 'skipped') ||
          (record.trigger === 'skip' &&
            (record.dueAt === undefined || jobs.get(record.scheduleId)?.schedule.kind === 'once'))
        )
          return false;
        if (record.dueAt === undefined) {
          if (record.trigger === 'automatic') return false;
        } else {
          const key = `${record.scheduleId}:${record.revision}:${record.dueAt}`;
          if (occurrences.has(key)) return false;
          occurrences.add(key);
        }
      }
      return true;
    }, 'Inconsistent schedules or execution records'),
  );
export type SessionDocument = z.infer<typeof documentSchema>;
export const settingsSchema = z.strictObject({
  schemaVersion: z.literal(1),
  defaultTimeZone: z.optional(timeZoneSchema),
  confirmBeforeSave: z.optional(z.boolean()),
});
export type SchedulerSettings = z.infer<typeof settingsSchema>;
export const confirmsBeforeSave = (settings: SchedulerSettings): boolean =>
  settings.confirmBeforeSave !== false;

export function sameSession(a: SessionTarget, b: SessionTarget): boolean {
  return a.runtime === b.runtime && a.profileDir === b.profileDir && a.sessionId === b.sessionId;
}
export function sameTarget(a: SessionTarget, b: SessionTarget): boolean {
  return sameSession(a, b) && a.cwd === b.cwd && a.sessionFile === b.sessionFile;
}
export function within(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !isAbsolute(rel))
  );
}
export function issue(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
