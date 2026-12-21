import { expect, test } from 'bun:test';
import { nextRun, parseTime, splitDraft } from '../src/schedule.ts';

const now = Date.parse('2026-12-21T03:00:00Z');
test('resolves explicit relative, calendar, weekday, and interval expressions', () => {
  for (const [phrase, expected] of [
    ['in 30 minutes', '2026-12-21T03:30:00Z'],
    ['in 10 seconds', '2026-12-21T03:00:10Z'],
    ['tomorrow at 9am', '2026-12-22T02:00:00Z'],
    ['every monday at 10am', '2026-12-28T03:00:00Z'],
    ['every 30 minutes', '2026-12-21T03:30:00Z'],
    ['every weekday at 08:30', '2026-12-22T01:30:00Z'],
    ['every day at 09:00', '2026-12-22T02:00:00Z'],
  ] as const)
    expect(nextRun(parseTime(phrase, now, 'Asia/Jakarta'), now)).toBe(Date.parse(expected));
});
test('rejects ambiguity, overflow, non-IANA zones and trailing prompt tokens', () => {
  for (const phrase of [
    'every monday',
    'tomorrow morning',
    'today at 9',
    '2027-02-30 at 09:00',
    'in 0 minutes',
    'every 10 seconds',
    'tomorrow at 9am in CST',
    'every other monday at 9am',
  ]) {
    expect(() => parseTime(phrase, now, 'UTC')).toThrow();
  }
  expect(() => splitDraft('in 30 minutes "check" extra')).toThrow();
  expect(splitDraft(String.raw`in 30 minutes "check \"quotes\" and \\slashes"`).prompt).toBe(
    'check "quotes" and \\slashes',
  );
});
test('skips a DST gap and uses only the early slot in an overlap', () => {
  const beforeGap = Date.parse('2027-03-14T05:00:00Z');
  const beforeOverlap = Date.parse('2027-11-07T04:00:00Z');
  const zone = 'America/New_York';
  expect(() => parseTime('today at 02:30', beforeGap, zone)).toThrow('does not exist');
  expect(() => parseTime('today at 01:30', beforeOverlap, zone)).toThrow('twice');
  expect(nextRun(parseTime('every day at 02:30', beforeGap, zone), beforeGap)).toBe(
    Date.parse('2027-03-15T06:30:00Z'),
  );
  const daily = parseTime('every day at 01:30', beforeOverlap, zone);
  expect(nextRun(daily, beforeOverlap)).toBe(Date.parse('2027-11-07T05:30:00Z'));
  expect(nextRun(daily, Date.parse('2027-11-07T05:30:00Z'))).toBe(
    Date.parse('2027-11-08T06:30:00Z'),
  );
});
