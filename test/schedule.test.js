import test from 'node:test';
import assert from 'node:assert/strict';

const SCHEDULE_URL = new URL('../src/schedule.js', import.meta.url);
const { parseCronExpression, nextCronOccurrence } = await import(SCHEDULE_URL);

// nextCronOccurrence may return a Date or an ISO string; normalize to Date so
// assertions stay about scheduling semantics rather than representation.
function asDate(value, label = 'nextCronOccurrence result') {
  const date = value instanceof Date ? value : new Date(value);
  assert.ok(!Number.isNaN(date.getTime()), `${label} should be a valid date/ISO string, got ${JSON.stringify(value)}`);
  return date;
}

function nextIso(expr, from, timeZone = 'Asia/Shanghai') {
  const fromDate = from instanceof Date ? from : new Date(from);
  return asDate(nextCronOccurrence(expr, fromDate, timeZone)).toISOString();
}

function localParts(date, timeZone) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23',
  });
  const out = {};
  for (const part of fmt.formatToParts(date)) {
    if (part.type !== 'literal') out[part.type] = part.value;
  }
  return out;
}

test('parseCronExpression accepts standard five-field expressions', () => {
  for (const expr of [
    '30 2 * * *',
    '* * * * *',
    '0,15,30,45 9 * * 1-5',
    '*/15 * * * *',
    '5-20/5 1-3 * * *',
    '0 0 1 1 *',
    '@daily',
    '@hourly',
    '@weekly',
    '@monthly',
    '@yearly',
  ]) {
    const parsed = parseCronExpression(expr);
    assert.ok(parsed !== null && typeof parsed === 'object', `parseCronExpression(${JSON.stringify(expr)}) should return a parsed object`);
    for (const key of ['minute', 'hour', 'dom', 'month', 'dow']) {
      assert.ok(Array.isArray(parsed[key]) && parsed[key].length > 0, `${expr}: ${key} should be a non-empty array`);
    }
    for (const key of ['minuteSet', 'hourSet', 'domSet', 'monthSet', 'dowSet']) {
      assert.ok(parsed[key] instanceof Set, `${expr}: ${key} should be a Set`);
    }
  }

  const nightly = parseCronExpression('30 2 * * *');
  assert.equal(nightly.expression, '30 2 * * *');
  assert.deepEqual(nightly.minute, [30]);
  assert.deepEqual(nightly.hour, [2]);
  assert.deepEqual(nightly.dom, Array.from({ length: 31 }, (_, i) => i + 1));
  assert.deepEqual(nightly.month, Array.from({ length: 12 }, (_, i) => i + 1));
  assert.deepEqual(nightly.dow, [0, 1, 2, 3, 4, 5, 6]);
  assert.equal(nightly.domStar, true);
  assert.equal(nightly.dowStar, true);
  assert.equal(nightly.minuteSet.has(30), true);
  assert.equal(nightly.hourSet.has(2), true);

  const mixed = parseCronExpression('0,15,30,45 9 1-5 1,7,12 1-5');
  assert.deepEqual(mixed.minute, [0, 15, 30, 45]);
  assert.deepEqual(mixed.hour, [9]);
  assert.deepEqual(mixed.dom, [1, 2, 3, 4, 5]);
  assert.deepEqual(mixed.month, [1, 7, 12]);
  assert.deepEqual(mixed.dow, [1, 2, 3, 4, 5]);
  assert.equal(mixed.domStar, false);
  assert.equal(mixed.dowStar, false);

  assert.deepEqual(parseCronExpression('*/15 * * * *').minute, [0, 15, 30, 45]);
  assert.deepEqual(parseCronExpression('5-20/5 1-3 * * *').minute, [5, 10, 15, 20]);
  assert.deepEqual(parseCronExpression('5-20/5 1-3 * * *').hour, [1, 2, 3]);

  assert.equal(parseCronExpression('@daily').expression, '0 0 * * *');
  assert.equal(parseCronExpression('@hourly').expression, '0 * * * *');
  assert.equal(parseCronExpression('@weekly').expression, '0 0 * * 0');
  assert.equal(parseCronExpression('@monthly').expression, '0 0 1 * *');
  assert.equal(parseCronExpression('@yearly').expression, '0 0 1 1 *');
  assert.equal(parseCronExpression('@annually').expression, '0 0 1 1 *');
  assert.equal(parseCronExpression('@midnight').expression, '0 0 * * *');
});

test('parseCronExpression maps day-of-week 7 to Sunday 0', () => {
  const seven = parseCronExpression('0 2 * * 7');
  assert.deepEqual(seven.dow, [0]);
  assert.equal(seven.dowSet.has(0), true);
  assert.equal(seven.dowSet.has(7), false);
  assert.equal(seven.dowStar, false);
  const zero = parseCronExpression('0 2 * * 0');
  assert.deepEqual(seven.dow, zero.dow);
});

test('parseCronExpression rejects malformed expressions', () => {
  const invalid = [
    '',
    '   ',
    'not a cron',
    '* * * *',
    '* * * * * *',
    '60 * * * *',
    '* 24 * * *',
    '* * 0 * *',
    '* * 32 * *',
    '* * * 13 *',
    '* * * * 8',
    '@bogus',
    '*/0 * * * *',
  ];
  for (const expr of invalid) {
    assert.throws(() => parseCronExpression(expr), Error, `parseCronExpression(${JSON.stringify(expr)}) should throw`);
  }
});

test('nextCronOccurrence throws on malformed expressions', () => {
  const from = new Date('2026-12-17T00:00:00.000Z');
  for (const expr of ['', '* * * *', '61 * * * *', '@sometimes', 'bogus']) {
    assert.throws(() => nextCronOccurrence(expr, from, 'Asia/Shanghai'), Error, `nextCronOccurrence(${JSON.stringify(expr)}) should throw`);
  }
});

test('30 2 * * * fires at 02:30 Asia/Shanghai (18:30 UTC previous day)', () => {
  // 2026-12-17T00:00Z is 08:00 on 2026-12-17 in Shanghai -> 2026-12-17 02:30 CST = 2026-12-16T18:30Z? No, 02:30 CST on the 17th is 2026-12-16T18:30Z, already past.
  // From 08:00 local, the next 02:30 local is 2026-12-18 02:30 CST = 2026-12-17T18:30Z.
  assert.equal(nextIso('30 2 * * *', '2026-12-17T00:00:00.000Z'), '2026-12-17T18:30:00.000Z');
  // Strictly-after semantics: exactly at an occurrence moves to the next day.
  assert.equal(nextIso('30 2 * * *', '2026-12-17T18:30:00.000Z'), '2026-12-18T18:30:00.000Z');
  // 00:00 local (16:00Z previous day is 00:00 CST) schedules the same day 02:30 CST.
  assert.equal(nextIso('30 2 * * *', '2026-12-16T16:00:00.000Z'), '2026-12-16T18:30:00.000Z');
});

test('* * * * * fires on the next minute boundary', () => {
  assert.equal(nextIso('* * * * *', '2026-12-17T03:04:05.000Z'), '2026-12-17T03:05:00.000Z');
  assert.equal(nextIso('* * * * *', '2026-12-17T03:04:00.000Z'), '2026-12-17T03:05:00.000Z');
  assert.equal(nextIso('* * * * *', '2026-12-17T23:59:59.000Z'), '2026-12-18T00:00:00.000Z');
});

test('lists, ranges and steps are honoured', () => {
  // list: 0,15,30,45 each hour
  assert.equal(nextIso('0,15,30,45 9 * * *', '2026-12-17T01:16:00.000Z'), '2026-12-17T01:30:00.000Z');
  assert.equal(nextIso('0,15,30,45 9 * * *', '2026-12-17T01:31:00.000Z'), '2026-12-17T01:45:00.000Z');
  // range: minutes 0-5 every hour
  assert.equal(nextIso('0-5 * * * *', '2026-12-17T03:05:00.000Z'), '2026-12-17T04:00:00.000Z');
  assert.equal(nextIso('0-5 * * * *', '2026-12-17T03:05:30.000Z'), '2026-12-17T04:00:00.000Z');
  assert.equal(nextIso('0-5 * * * *', '2026-12-17T03:01:10.000Z'), '2026-12-17T03:02:00.000Z');
  // step: every 15 minutes
  assert.equal(nextIso('*/15 * * * *', '2026-12-17T00:00:01.000Z'), '2026-12-17T00:15:00.000Z');
  assert.equal(nextIso('*/15 * * * *', '2026-12-17T00:46:00.000Z'), '2026-12-17T01:00:00.000Z');
  // range + step: minutes 5,10,15,20 (00:05 CST = 16:05Z previous day)
  assert.equal(nextIso('5-20/5 1 * * *', '2026-12-16T17:11:00.000Z'), '2026-12-16T17:15:00.000Z');
  // hour list/range: local 02:30 and 03:30 on Dec 17, then 01:00 on Dec 18 (17:00Z Dec 17)
  assert.equal(nextIso('0 1-3 * * *', '2026-12-16T18:30:00.000Z'), '2026-12-16T19:00:00.000Z');
  assert.equal(nextIso('0 1-3 * * *', '2026-12-16T19:30:00.000Z'), '2026-12-17T17:00:00.000Z');
});

test('@daily / @hourly / @weekly / @monthly / @yearly shorthands expand correctly', () => {
  // @daily = 0 0 * * * local (Asia/Shanghai) -> 16:00Z previous day
  assert.equal(nextIso('@daily', '2026-12-17T00:00:00.000Z'), '2026-12-17T16:00:00.000Z');
  // @hourly = 0 * * * * local
  assert.equal(nextIso('@hourly', '2026-12-17T00:00:01.000Z'), '2026-12-17T01:00:00.000Z');
  // @weekly = 0 0 * * 0 local: 2026-12-17 is Thursday -> next Sunday 2026-12-20 00:00 CST = 2026-12-19T16:00Z
  assert.equal(nextIso('@weekly', '2026-12-17T00:00:00.000Z'), '2026-12-19T16:00:00.000Z');
  // @monthly = 0 0 1 * * local
  assert.equal(nextIso('@monthly', '2026-12-17T00:00:00.000Z'), '2026-12-31T16:00:00.000Z');
  // @yearly = 0 0 1 1 * local
  assert.equal(nextIso('@yearly', '2026-12-17T00:00:00.000Z'), '2026-12-31T16:00:00.000Z');
});

test('day-of-week 0 and 7 both mean Sunday', () => {
  // 2026-12-17 is Thursday; next Sunday is 2026-12-20 02:00 CST = 2026-12-19T18:00Z
  const a = nextIso('0 2 * * 0', '2026-12-17T00:00:00.000Z');
  const b = nextIso('0 2 * * 7', '2026-12-17T00:00:00.000Z');
  assert.equal(a, '2026-12-19T18:00:00.000Z');
  assert.equal(b, a);
  // Monday = 1 on the following day
  assert.equal(nextIso('0 2 * * 1', '2026-12-17T00:00:00.000Z'), '2026-12-20T18:00:00.000Z');
});

test('month and year boundaries are handled', () => {
  // New Year: 2027-01-01 00:00 CST = 2026-12-31T16:00Z
  assert.equal(nextIso('0 0 1 1 *', '2026-12-17T00:00:00.000Z'), '2026-12-31T16:00:00.000Z');
  // Month end: next 1st after Dec 17 -> Jan 1 (already covered), and day 31 skips 30-day months.
  // From 2026-01-31 12:00 CST (04:00Z) the next day-31 at 02:00 CST is 2026-03-31 02:00 CST = 2026-03-30T18:00Z
  assert.equal(nextIso('0 2 31 * *', '2026-01-31T04:00:00.000Z'), '2026-03-30T18:00:00.000Z');
  // From Feb 1 2026, day 31 -> Mar 31
  assert.equal(nextIso('0 2 31 * *', '2026-02-01T00:00:00.000Z'), '2026-03-30T18:00:00.000Z');
  // Leap year: 2027 has no Feb 29; from early 2027 the next valid Feb 29 is 2028-02-29 02:00 CST = 2028-02-28T18:00Z.
  assert.equal(nextIso('0 2 29 2 *', '2027-01-01T00:00:00.000Z'), '2028-02-28T18:00:00.000Z');
  assert.equal(nextIso('0 2 29 2 *', '2027-03-01T00:00:00.000Z'), '2028-02-28T18:00:00.000Z');
  // After a leap year the next Feb 29 is four years away (2032-02-29 02:00 CST = 2032-02-28T18:00Z).
  assert.equal(nextIso('0 2 29 2 *', '2028-03-01T00:00:00.000Z'), '2032-02-28T18:00:00.000Z');
  // A syntactically valid but impossible date has no occurrence and must throw.
  assert.throws(() => nextCronOccurrence('0 0 30 2 *', new Date('2026-12-17T00:00:00.000Z'), 'Asia/Shanghai'), Error);
});

test('Asia/Shanghai crosses UTC date boundaries correctly', () => {
  // 08:00 CST on Dec 18 = 00:00Z Dec 18; from 10:00 CST Dec 17 (02:00Z) the next is 00:00Z Dec 18
  assert.equal(nextIso('0 8 * * *', '2026-12-17T02:00:00.000Z', 'Asia/Shanghai'), '2026-12-18T00:00:00.000Z');
  // 01:00 CST on Dec 18 = 17:00Z Dec 17; from 00:30 CST Dec 18 (16:30Z Dec 17) next is 17:00Z Dec 17
  assert.equal(nextIso('0 1 * * *', '2026-12-17T16:30:00.000Z', 'Asia/Shanghai'), '2026-12-17T17:00:00.000Z');
  // 23:30 CST Dec 17 = 15:30Z Dec 17; day-of-month is evaluated in local time
  assert.equal(nextIso('30 23 17 * *', '2026-12-17T00:00:00.000Z', 'Asia/Shanghai'), '2026-12-17T15:30:00.000Z');
  assert.equal(nextIso('30 23 17 * *', '2026-12-17T16:00:00.000Z', 'Asia/Shanghai'), '2027-01-17T15:30:00.000Z');
  // Sanity: result formatted in the requested zone has the expected wall-clock fields.
  const d = asDate(nextCronOccurrence('30 2 * * *', new Date('2026-12-17T00:00:00.000Z'), 'Asia/Shanghai'));
  const p = localParts(d, 'Asia/Shanghai');
  assert.deepEqual([p.year, p.month, p.day, p.hour, p.minute], ['2026', '12', '18', '02', '30']);
});

test('America/New_York respects DST offsets', () => {
  // 2026-03-08: clocks spring forward from 02:00 to 03:00 EST -> EDT.
  // 01:30 EST on Mar 8 = 06:30Z.
  assert.equal(nextIso('30 1 * * *', '2026-03-08T00:00:00.000Z', 'America/New_York'), '2026-03-08T06:30:00.000Z');
  // After the transition, 01:30 on Mar 9 is EDT (UTC-4) = 05:30Z.
  assert.equal(nextIso('30 1 * * *', '2026-03-08T07:00:00.000Z', 'America/New_York'), '2026-03-09T05:30:00.000Z');
  // 02:30 does not exist on Mar 8; the next valid wall-clock 02:30 is Mar 9 EDT = 06:30Z.
  const skipped = nextIso('30 2 * * *', '2026-03-08T00:00:00.000Z', 'America/New_York');
  assert.equal(skipped, '2026-03-09T06:30:00.000Z');
  // Fall back 2026-11-01: 02:00 EDT -> 01:00 EST; 01:30 occurs twice (05:30Z EDT and 06:30Z EST).
  assert.equal(nextIso('30 1 * * *', '2026-11-01T00:00:00.000Z', 'America/New_York'), '2026-11-01T05:30:00.000Z');
  // From the second 01:30 (06:30Z), strictly-after moves to Nov 2 01:30 EST = 06:30Z.
  assert.equal(nextIso('30 1 * * *', '2026-11-01T06:30:00.000Z', 'America/New_York'), '2026-11-02T06:30:00.000Z');
  // Wall-clock fields in New York after DST.
  const d = asDate(nextCronOccurrence('0 9 * * *', new Date('2026-07-01T00:00:00.000Z'), 'America/New_York'));
  const p = localParts(d, 'America/New_York');
  assert.deepEqual([p.year, p.month, p.day, p.hour, p.minute], ['2026', '07', '01', '09', '00']);
});

test('nextCronOccurrence does not mutate the supplied from date', () => {
  const from = new Date('2026-12-17T00:00:00.000Z');
  const before = from.getTime();
  nextCronOccurrence('30 2 * * *', from, 'Asia/Shanghai');
  assert.equal(from.getTime(), before);
});
