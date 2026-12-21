import { Temporal } from '@js-temporal/polyfill';
import * as z from 'zod/mini';

export const second = 1_000;
export const minute = 60 * second;
const units = { second, minute, hour: 60 * minute, day: 1440 * minute } as const;
export const weekdays = [
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday',
] as const;
export const instant = z.int().check(z.minimum(0), z.maximum(253402300799999));
export const promptSchema = z.string().check(z.trim(), z.minLength(1), z.maxLength(20_000));

export function zone(value: string): string {
  if (!/^(?:UTC|[a-z_+-]+\/[a-z0-9_+/.-]+)$/i.test(value))
    throw new Error('Use an IANA time zone, such as Asia/Jakarta or UTC.');
  try {
    return new Intl.DateTimeFormat('en', { timeZone: value }).resolvedOptions().timeZone;
  } catch {
    throw new Error('Unknown IANA time zone.');
  }
}

export function localZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

export const timeZoneSchema = z.string().check(
  z.refine(value => {
    try {
      zone(value);
      return true;
    } catch {
      return false;
    }
  }),
);
const calendar = {
  time: z.string().check(z.regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/)),
  timeZone: timeZoneSchema,
};
export const definition = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('once'), at: instant }),
  z.strictObject({
    kind: z.literal('interval'),
    everyMs: z.int().check(z.minimum(minute), z.maximum(365 * units.day)),
    anchorAt: instant,
  }),
  z.strictObject({ kind: z.literal('daily'), ...calendar }),
  z.strictObject({ kind: z.literal('weekly'), day: z.enum(weekdays), ...calendar }),
  z.strictObject({ kind: z.literal('weekdays'), ...calendar }),
]);
export type ScheduleDefinition = z.infer<typeof definition>;

export function nextRun(rule: ScheduleDefinition, after: number): number | null {
  switch (rule.kind) {
    case 'once':
      return rule.at > after ? rule.at : null;
    case 'interval':
      return instant.parse(
        rule.anchorAt +
          Math.max(1, Math.floor((after - rule.anchorAt) / rule.everyMs) + 1) * rule.everyMs,
      );
    default: {
      let date = Temporal.Instant.fromEpochMilliseconds(after)
        .toZonedDateTimeISO(rule.timeZone)
        .toPlainDate();
      for (;;) {
        if (
          rule.kind === 'daily' ||
          (rule.kind === 'weekdays' && date.dayOfWeek <= 5) ||
          (rule.kind === 'weekly' && weekdays[date.dayOfWeek - 1] === rule.day)
        ) {
          const wall = date.toPlainDateTime(rule.time);
          const early = wall.toZonedDateTime(rule.timeZone, { disambiguation: 'earlier' });
          if (early.epochMilliseconds > after && early.toPlainDateTime().equals(wall))
            return instant.parse(early.epochMilliseconds);
        }
        date = date.add({ days: 1 });
      }
    }
  }
}

function wallTime(text: string): string {
  if (/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(text)) return text;
  const match = /^(1[0-2]|[1-9])(?::([0-5]\d))?\s*(am|pm)$/i.exec(text);
  if (!match) throw new Error('Specify a time like 09:00 or 9am.');
  return `${String((Number(match[1]) % 12) + (match[3]?.toLowerCase() === 'pm' ? 12 : 0)).padStart(2, '0')}:${match[2] ?? '00'}`;
}

type ScheduleInput =
  | { kind: 'delay' | 'interval'; amount: number; unit: keyof typeof units }
  | { kind: 'instant'; timestamp: string }
  | { kind: 'local'; date: string; time: string; timeZone?: string | undefined }
  | { kind: 'daily' | 'weekdays'; time: string; timeZone?: string | undefined }
  | { kind: 'weekly'; day: (typeof weekdays)[number]; time: string; timeZone?: string | undefined };

export function resolve(
  input: ScheduleInput,
  now: number,
  defaultZone: string,
): ScheduleDefinition {
  if (input.kind === 'delay' || input.kind === 'interval') {
    if (
      !Number.isSafeInteger(input.amount) ||
      input.amount < 1 ||
      !Object.hasOwn(units, input.unit)
    )
      throw new Error('Use a positive whole duration in seconds, minutes, hours, or days.');
    const duration = input.amount * units[input.unit];
    if (duration > 365 * units.day) throw new Error('Use a duration of at most 365 days.');
    if (input.kind === 'interval') {
      if (duration < minute) throw new Error('Use a recurring interval of at least 1 minute.');
      return { kind: 'interval', everyMs: duration, anchorAt: now };
    }
    return { kind: 'once', at: instant.parse(now + duration) };
  }

  if (input.kind === 'instant') {
    if (
      !/^\d{4}-\d\d-\d\dt\d\d:\d\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:z|[+-]\d\d:\d\d)$/i.test(
        input.timestamp,
      )
    )
      throw new Error('Use an ISO date and time with an explicit offset.');
    const at = Temporal.Instant.from(input.timestamp).epochMilliseconds;
    if (at <= now) throw new Error('Choose a future date and time.');
    return { kind: 'once', at: instant.parse(at) };
  }

  if (!('time' in input)) throw new Error('Choose a supported schedule type.');
  const timeZone = zone(input.timeZone ?? defaultZone);
  const time = wallTime(input.time);
  if (input.kind === 'weekly')
    return definition.parse({ kind: input.kind, day: input.day, time, timeZone });
  if (input.kind !== 'local') return { kind: input.kind, time, timeZone };

  const today = Temporal.Instant.fromEpochMilliseconds(now)
    .toZonedDateTimeISO(timeZone)
    .toPlainDate();
  let date: Temporal.PlainDate;
  if (input.date === 'today' || input.date === 'tomorrow')
    date = today.add({ days: input.date === 'today' ? 0 : 1 });
  else {
    if (!/^\d{4}-\d\d-\d\d$/.test(input.date))
      throw new Error('Use an exact date in YYYY-MM-DD format.');
    try {
      date = Temporal.PlainDate.from(input.date);
    } catch {
      throw new Error('Choose a valid calendar date.');
    }
  }

  const wall = date.toPlainDateTime(time);
  const early = wall.toZonedDateTime(timeZone, { disambiguation: 'earlier' });
  const late = wall.toZonedDateTime(timeZone, { disambiguation: 'later' });
  if (!early.toPlainDateTime().equals(wall))
    throw new Error(
      'That time does not exist because the clock moves forward. Choose another time.',
    );
  if (!early.equals(late))
    throw new Error('That time occurs twice. Use an ISO date and time with an explicit offset.');
  if (early.epochMilliseconds <= now) throw new Error('Choose a future date and time.');
  return { kind: 'once', at: instant.parse(early.epochMilliseconds) };
}

export function parseTime(text: string, now: number, defaultZone: string): ScheduleDefinition {
  const phrase = text.trim();
  const duration = /^(in|every) (\d+) (second|minute|hour|day)s?$/i.exec(phrase);
  if (duration)
    return resolve(
      {
        kind: duration[1]?.toLowerCase() === 'in' ? 'delay' : 'interval',
        amount: Number(duration[2]),
        unit: duration[3]?.toLowerCase() as keyof typeof units,
      },
      now,
      defaultZone,
    );
  if (/^\d{4}-\d\d-\d\dt/i.test(phrase))
    return resolve({ kind: 'instant', timestamp: phrase }, now, defaultZone);
  const calendar = /^(today|tomorrow|\d{4}-\d\d-\d\d|every [a-z]+) at (.+?)(?: in (\S+))?$/i.exec(
    phrase,
  );
  if (calendar?.[1] && calendar[2]) {
    const subject = calendar[1].toLowerCase();
    const fields = { time: calendar[2], timeZone: calendar[3] };
    if (subject === 'every day') return resolve({ kind: 'daily', ...fields }, now, defaultZone);
    if (subject === 'every weekday')
      return resolve({ kind: 'weekdays', ...fields }, now, defaultZone);
    const day = weekdays.find(day => `every ${day}` === subject);
    if (day) return resolve({ kind: 'weekly', day, ...fields }, now, defaultZone);
    if (!subject.startsWith('every '))
      return resolve({ kind: 'local', date: subject, ...fields }, now, defaultZone);
  }
  throw new Error(
    'Specify a time like “tomorrow at 9am”, “in 30 minutes”, or “every monday at 10:00”.',
  );
}

export function splitDraft(args: string): { when: string; prompt: string } {
  const match = /^([^"\r\n]+?)\s+"((?:[^"\\]|\\["\\])*)"$/s.exec(args.trim());
  if (!match?.[1] || match[2] === undefined)
    throw new Error('Use /do-later <when> "<prompt>" or /do-later help.');
  return {
    when: match[1].trim(),
    prompt: promptSchema.parse(match[2].replace(/\\(["\\])/g, '$1')),
  };
}

export function describe(rule: ScheduleDefinition): string {
  switch (rule.kind) {
    case 'once':
      return 'One time';
    case 'interval':
      return `Every ${rule.everyMs / minute} minutes`;
    case 'daily':
      return `Every day at ${rule.time} (${rule.timeZone})`;
    case 'weekdays':
      return `Every weekday at ${rule.time} (${rule.timeZone})`;
    case 'weekly':
      return `Every ${rule.day} at ${rule.time} (${rule.timeZone})`;
  }
}
export function formatTime(at: number, timeZone: string): string {
  const when = Temporal.Instant.fromEpochMilliseconds(at).toZonedDateTimeISO(timeZone);
  return `${when.toPlainDate()} ${when.toPlainTime().toString({ smallestUnit: 'second' })} ${when.offset} (${timeZone})`;
}
