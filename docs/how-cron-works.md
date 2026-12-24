# How the `cron` package works, and how bot agent uses it

This is the study behind the Blood port in this package. It reads the code bot agent runs:
`cron` 4.4.0 and `luxon` 3.7.2 from `~/code/bot-platform/bot-agent/node_modules/`, and the
three bot agent files that call them. Examples marked *observed* are outputs of that code under
Bun 1.5.0 on 2026-12-23. Paths starting with `cron/` or `luxon/` are inside
`bot-agent/node_modules/<package>/`.

## 1. How bot agent uses it

bot agent imports exactly one function, `sendAt`, in three files, and calls it one way:

| Where | Call | What happens with the result |
|---|---|---|
| `src/core/cron.ts:18-20` | `sendAt(schedule).toJSDate().getTime()` | `nextRunAt` in milliseconds, stored on the job |
| `src/tools/cron.ts:169, 268, 306` | same, for the LLM's `create`, `update` and `toggle` actions | the error text goes back to the model as `Invalid cron schedule '<expr>': <message>` |
| `src/server/http.ts:733, 814, 853` | same, for `POST /crons`, `PATCH /crons/:id`, `POST /crons/:id/toggle` | the error text becomes a 400 `Invalid cron schedule: <message>` |

So the contract the port has to keep is small and exact:

- **Input**: a string. Every caller `trim()`s it first (`src/tools/cron.ts:165`, `src/server/http.ts:729`), so a preset such as `@daily` arrives without blanks.
- **Output**: the next run strictly after "now", as an integer number of milliseconds since the epoch.
- **Failure**: a thrown error whose `message` is shown to users and to the model. The message text is part of the behavior.
- **Clock**: the machine's own time zone. No caller passes a zone, and bot agent never sets `TZ`.

What bot agent does **not** use:

- The scheduling classes `CronJob` and `CronTime`'s timers. `CronScheduler` in `src/core/cron.ts` polls every 30 s and compares `job.nextRunAt` with `Date.now()`; the package only computes dates.
- `timeZone` and `utcOffset` arguments, `validateCronExpression`, `timeout`, `getTimeout`, `toString`, `sendAt(count)`, a `Date` or `DateTime` as the expression (`realDate`), and the 250 ms missed-execution threshold.
- Any validation of its own. `createCronJob` in `src/db/database.ts:1786` stores whatever `schedule` it is given; the only check is that `sendAt` throws.

The expressions in bot agent's tests are all five-field ones: `0 9 * * *`, `*/5 * * * *`,
`0 * * * *`, `* * * * *` (`src/core/cron.test.ts`, `src/tools/cron-tool.test.ts`). The tool tells
the model: *"Cron expression (e.g. '*/5 * * * *' for every 5 minutes, '0 9 * * *' for daily at 9am)"*
(`src/tools/cron.ts:95`).

`CronScheduler.recomputeNextRunTimes` (`src/core/cron.ts:133-149`) and `fireJob`
(`src/core/cron.ts:235-245`) swallow the error and log a warning, leaving `nextRunAt` as it was
or setting it to `null`; a job whose expression stops parsing never fires again.

## 2. The entry point

`sendAt` is one line (`cron/dist/index.js:9-10`):

```js
const sendAt = (cronTime) => new CronTime(cronTime).sendAt();
```

`CronTime`'s constructor (`cron/dist/time.js:8-42`) does three things: it refuses a call with both
`timeZone` and `utcOffset`, validates a given `timeZone`, and with neither records the system zone
from `Intl.DateTimeFormat().resolvedOptions().timeZone`. Then, because bot agent passes a string
rather than a `Date`, it calls `_parse`, which is where every parse error is thrown.

## 3. Parsing: `_parse` and `_parseField`

`_parse` (`cron/dist/time.js:225-250`), in this order:

1. `source.toLowerCase()`. Unicode-aware, so `JAN` and `Jan` work.
2. If the whole lowercased string is a key of `PRESETS` (`cron/dist/constants.js:51-61`), it is replaced
   by the preset's fields. The comparison happens **before** trimming, so `" @daily "` is not a preset
   and then fails as `Unknown alias: dai` *(observed)*. The nine presets are `@yearly`, `@monthly`,
   `@weekly`, `@daily`, `@hourly`, `@minutely`, `@secondly`, `@weekends`, `@weekdays`. `@reboot`,
   `@annually` and `@midnight` do not exist and fail with `Unknown alias: reb` and so on.
3. Every run of one to three ASCII letters (`/[a-z]{1,3}/gi`, greedy, left to right) is replaced by
   its number from `ALIASES` (`jan`..`dec` = 1..12, `sun`..`sat` = 0..6), or the first one that is
   not an alias throws `Unknown alias: <run>`. A longer run is cut three letters at a time, so
   `sunday` is `sun` + `day` and fails with `Unknown alias: day`, and `january` fails with
   `Unknown alias: uar` *(observed)*. The replacement is textual: `1jan` becomes `11`, `sunmon`
   becomes `01`. Two characters outside ASCII lowercase into the run: the Kelvin sign `K` (U+212A)
   is `k`, and `İ` (U+0130) is `i` followed by a combining mark, so `aİ` fails as `Unknown alias: ai`.
   Every other non-ASCII letter ends the run: `ſ` (U+017F, long s) is already lowercase, so `ſun`
   fails as `Unknown alias: un` *(observed)*.
4. `trim().split(/\s+/)` with JavaScript's `\s` (Unicode whitespace), then a field count check:
   fewer than five fields is `Too few fields`, more than six is `Too many fields`. Both come after
   the alias step, so `a b` fails with `Unknown alias: a`, not with the field count.
5. The six units are read in the order second, minute, hour, dayOfMonth, month, dayOfWeek
   (`TIME_UNITS`, `constants.js:41-49`). Six fields map onto them directly. With five fields the
   **first** field is the minute and the second defaults to `0` (`PARSE_DEFAULTS`, `constants.js:12-19`),
   so `*/5 * * * *` prints back as `0 0,5,10,... * * * *`. Four fields or fewer are refused, so
   `0 0 0 * *` is five fields and fails with `Field value (0) is out of range` because its third
   field, `0`, is a day of month.

`_parseField` (`cron/dist/time.js:251-308`) reads one field into an object whose keys are the
allowed values:

1. Each comma-separated piece with a `*` that is not its first character throws
   `Field (<piece>) has an invalid wildcard expression`. The piece is printed with names already
   replaced: `5-*` gives `Field (5-*) ...`, and `sun-*` would give `Field (0-*) ...`.
2. Every `*` is replaced by `<low>-<high>` for the unit (`CONSTRAINTS`, `constants.js:4-11`:
   second and minute 0-59, hour 0-23, dayOfMonth 1-31, month 1-12, dayOfWeek 0-7). The text is
   replaced in place, so `*5` in minutes is `0-595` and fails with `Field value (0-595) is out of range` *(observed)*.
3. Each piece must match `^(\d+)(?:-(\d+))?(?:\/(\d+))?$` (`RE_RANGE`, `constants.js:63`) or it throws
   `Field (<unit>) cannot be parsed`. That is the whole grammar: `n`, `n-m`, `n/s`, `n-m/s`, and
   lists of those. There is no `L`, `W`, `#`, `?`, year field, or open range such as `5-`.
4. A step of `0` throws `Field (<unit>) has a step of zero`. This is checked before the values,
   so `60-70/0` fails on the step.
5. A range whose start is past its end throws `Field (<unit>) has an invalid range`. `sun-sat`
   is `0-6` and works; `sat-sun` is `6-0` and fails.
6. A value outside the unit throws `Field value (<whole field>) is out of range`, where the field is
   printed with names replaced and `*` expanded: `sun,9` gives `Field value (0,9) is out of range`.
7. The values are collected with `do { set(pointer); pointer += step } while (pointer <= upper)`.
   `lower` is clamped into range and `upper` to the top; without a range and without a step the
   piece is the single value `lower`; with a step and no range it runs to the top, so `5/15` in
   minutes is `5,20,35,50` *(observed)*.
8. For dayOfWeek only, after each piece: if `7` is set and `0` is not, `0` is set; then `7` is
   deleted. So `7`, `0-7` and `sun` all mean Sunday, and the field's values are always within 0..6.

Consequences worth knowing when porting:

- Numbers are read with `parseInt`, so leading zeros are fine and a very long digit string is a
  large float that is simply out of range, or as a step selects the first value alone.
- A day that no year has parses. `0 0 31 2 *` is accepted and fails only when a run is looked for.
- Nothing is normalized: `to_string` re-prints the sets, which is how `5/1` in minutes prints all of
  `5,6,...,59`.

## 4. `sendAt` and `getNextDateFrom`

`sendAt` (`cron/dist/time.js:60-97`) takes `DateTime.utc()` as "now", moves it into the zone with
`setZone` (same instant, other clock), and calls `getNextDateFrom(date)`. For a string expression
there is no other branch: the `realDate` checks and the `i` count belong to the overloads bot agent
does not use.

`getNextDateFrom` (`cron/dist/time.js:109-203`) has two halves.

### 4.1 Walking a wall clock as if it were UTC

The start's wall clock (year, month, day, hour, minute, second) is formatted to text and parsed
again with `DateTime.fromFormat(..., { zone: 'UTC' })`. The result is a date-time whose **fields**
are local time but whose **zone** is UTC. Milliseconds are dropped on the way. The loop then
advances that value field by field, so it never meets a gap or a repeated hour:

```js
while (true) {
  if (date > maxMatch) throw new CronError('Something went wrong. No execution date was found in the next 8 years. ...');
  if (!(date.month in this.month) && Object.keys(this.month).length !== 12) {
    date = date.plus({ month: 1 }); date = date.set({ day: 1, hour: 0, minute: 0, second: 0 }); continue;
  }
  if (day does not match)  { date = date.plus({ days: 1 });   date = date.set({ hour: 0, minute: 0, second: 0 }); continue; }
  if (hour does not match) { date = date.plus({ hour: 1 });   date = date.set({ minute: 0, second: 0 }); continue; }
  if (minute does not match) { date = date.plus({ minute: 1 }); date = date.set({ second: 0 }); continue; }
  if (date.toMillis() === firstDate || second does not match) { date = date.plus({ second: 1 }); continue; }
  break;
}
```

- A field matches when the value is in its set, **or** when the set has every value the unit allows
  (`Object.keys(...).length` 12, 31, 7, 24, 60, 60). The length test is how `*` is recognized.
- The day test is the standard cron rule: when both dayOfMonth and dayOfWeek are restricted, the
  day matches if **either** does; when one is `*`, the other decides alone. The two clauses of the
  condition are the two directions of that rule.
- `date.toMillis() === firstDate` skips the second the search started in, so a run is always
  strictly after "now", even for `* * * * * *`.
- `maxMatch` is `DateTime.now().plus({ years: 8 })`, a real instant, compared with a wall clock read
  as UTC. For a zone east of UTC the window is therefore a little shorter than eight years, by the
  zone's offset. This only matters for expressions that never match: they throw either way.

### 4.2 Turning the wall clock into an instant

The found wall clock is parsed again, this time in the real zone. That is where daylight saving
shows up, and three corrections follow (`cron/dist/time.js:176-202`):

1. **A skipped wall clock** (spring forward): if the hour or minute changed in the conversion and the
   zone's offset on January 1st differs from the offset at the found instant, the instant is moved
   back one minute at a time until the minute before it has the January offset. That is the instant
   the clocks jumped.
2. **A repeated wall clock** (fall back): if one real hour earlier shows the same hour, or two hours
   earlier shows the same hour as one hour earlier, and that is still after the start, the earlier
   instant is used. The same is tried with thirty minutes for the half-hour zones.
3. If neither applies the later occurrence stays.

Each `minus` is luxon's, and luxon's `minus` first rebuilds the instant from its own wall clock with
its own offset as a guess (section 5), so across a fold it lands on the other occurrence. The
corrections depend on that, and on the time of year, in ways that are best shown:

| Zone, expression, start | Result *(observed)* | Why |
|---|---|---|
| New York, `30 2 * * *`, from 2026-03-07 | `2026-03-08T03:00:00-04:00` | 02:30 does not exist; correction 1 walks back to the jump. |
| New York, `59 59 2 * * *`, same start | `2026-03-08T03:00:59-04:00` | Only minutes are walked back; the seconds stay. |
| Sydney, `30 2 * * *`, from 2026-10-03 | `2026-10-04T03:30:00+11:00` | January is summer there, so the offsets match, correction 1 is skipped, and the clock stays an hour late. |
| New York, `0 1 * * *`, from 2026-10-31 | `2026-11-01T01:00:00-04:00` | 01:00 occurs twice; correction 2 takes the first. |
| New York, `30 1 * * *`, from 01:35 on 2026-11-01 | `2026-11-02T01:30:00-05:00` | The first 01:30 is in the past, and the wall clock never repeats itself, so it is tomorrow. |
| Sydney, `0 3 * * *`, from 2026-04-04 | `2026-04-05T02:00:00+10:00` | The two-hour test fires: the jump at 03:00 summer time is reported one hour early. |
| Lord Howe, `30 2 * * *`, on 2026-04-05 | `2026-04-05T01:30:00+11:00` | A 30-minute fold: both tests fire one after the other, an hour early. |

A port has to repeat these steps as they are. Replacing them with the usual "skip the gap, take the
first occurrence" rule would change when jobs fire.

## 5. The luxon operations underneath

`luxon/src/datetime.js` and `luxon/src/impl/util.js`:

- **`fixOffset(localTS, o, tz)`** (`datetime.js:101-125`) turns a wall clock into an instant. `localTS`
  is the wall clock read as UTC; `o` is an offset to try, in minutes. If the zone's offset at
  `localTS - o` is `o`, that is the answer. Otherwise the guess is moved by the difference and
  tested once more. If the two offsets found differ, the wall clock is skipped, and the answer is
  `localTS - min(o2, o3)` with offset `max(o2, o3)`: the instant just after the gap. A wall clock
  that exists twice resolves to the occurrence whose offset is **not** the guess.
- **`DateTime.fromFormat(text, fmt, { zone })`** ends in `fromObject` (`datetime.js:789-...`), whose
  guess is `zone.offset(Settings.now())`: the zone's offset **right now**. So the occurrence picked
  for a repeated wall clock depends on the time of year the call is made. `cron`'s correction 2
  then prefers the earlier occurrence, which makes the result the same either way.
- **`plus` and `minus`** (`datetime.js:1675-1692`) call `adjustTime` (`datetime.js:150-190`): months and
  days move the calendar fields, then `fixOffset` runs with the instant's own offset as the guess;
  hours, minutes and seconds are added to the instant. The calendar fields are then re-read in the
  zone. Across a fold, `fixOffset` with the instant's own offset gives the instant itself, so a
  `minus` of one hour from the later 01:30 lands in the earlier 01:00:30, with the same hour
  number as the later 01:30 only for the twenty minutes after the fold starts.
- **`set`** (`datetime.js:1613-1647`) replaces fields and runs `fixOffset` with the instant's offset.
  Inside the UTC-zone loop of section 4.1 all three are plain calendar arithmetic.
- **`IANAZone.offset(ts)`** (`luxon/src/zones/IANAZone.js`) asks `Intl.DateTimeFormat` for the zone's
  date and time at `ts` and subtracts. The zone rules are therefore whatever ICU data the JavaScript
  runtime carries, not the operating system's `/usr/share/zoneinfo`. `isValidZone` is a `try` around
  `new Intl.DateTimeFormat("en-US", { timeZone })`.
- **Zone strings** (`luxon/src/impl/zoneUtil.js`, `normalizeZone`): `local`, `system` and `default` are
  the system zone; `utc` and `gmt` are UTC; `utc+5:30`-style strings are fixed offsets with no limit
  on the numbers (`utc+99:99` is 100:39); anything else is an IANA name. `cron` accepts an empty
  string without checking it, and an empty zone means UTC for the rest of the run.

## 6. Time zones and the system zone

- With no `timeZone` argument, `CronTime` stores `Intl.DateTimeFormat().resolvedOptions().timeZone`
  (`cron/dist/time.js:29-32`). Under Bun on this machine that is `Asia/Calcutta`; Node 26 reports
  the same name. Both read `TZ` first and `/etc/localtime` otherwise, and they disagree on edge
  cases *(observed)*: `TZ=EST5EDT` is `America/New_York` under Bun and `EST5EDT` under Node, and an
  unknown `TZ` gives UTC under Bun and an unusable name under Node.
- The zone named `UTC`, `gmt` or a `utc+5:30` string is a fixed-offset zone to luxon, and the
  no-run error then prints its minutes: `Time Zone: 0` for `UTC` *(observed)*.
- All offsets then come from ICU through `Intl` (section 5), for the system zone as for any other.
- `getNextDateFrom` prints the zone in its error as `start.zone.zoneName`, or as the fixed offset's
  minutes when the zone is a fixed one (`cron/dist/time.js:118`).

The Blood port in this package reads the same rules from TZif files instead (through Blood's `time`
package), and finds the system zone from `TZ` and `/etc/localtime` itself. The two rule sources
agree wherever the operating system's tzdata and the runtime's ICU data agree; `diff/cases.ts`
checks that they do for every zone and date in the differential test.

## 7. Errors

All parse and search failures are `CronError` (`cron/dist/errors.js`), a plain `Error` subclass, so
`error.message` is what bot agent shows:

| Message | Raised when |
|---|---|
| `Unknown alias: <letters>` | A run of one to three letters that is not a month or weekday name |
| `Too few fields` | Fewer than five fields (an empty or blank expression gives this) |
| `Too many fields` | More than six fields |
| `Field (<piece>) has an invalid wildcard expression` | A `*` not first in its comma-separated piece |
| `Field (<unit>) has a step of zero` | A step of `0` |
| `Field (<unit>) has an invalid range` | A range whose start is past its end |
| `Field value (<field>) is out of range` | A value outside its unit, with the field printed after replacement |
| `Field (<unit>) cannot be parsed` | A piece that is not `n`, `n-m`, `n/s` or `n-m/s` |
| `Invalid timezone.` | A `timeZone` argument luxon does not know |
| `ERROR: You specified an invalid UTC offset.` | An `utcOffset` argument of 100 hours or more, or one with a fraction of a minute *(observed)* |
| `ERROR: You specified an invalid date.` | A start date luxon cannot rebuild: a year under 1000 or past 9999, or beyond what a `Date` holds *(observed)* |
| `Something went wrong. No execution date was found in the next 8 years.` | No run within eight years |

`<unit>` is one of `second`, `minute`, `hour`, `dayOfMonth`, `month`, `dayOfWeek`, in the camelCase
the package uses internally.

The last message continues on two more lines, each indented with seven tabs, exactly as
`cron/dist/time.js:135-137` lays them out:

```
Something went wrong. No execution date was found in the next 8 years.
							Please provide the following string if you would like to help debug:
							Time Zone: America/New_York - Cron String: 0 0 31 2 * - UTC offset: 0 - current Date: 2026-12-23T10:30:00.000+05:30
```

`Time Zone` is the zone as passed or detected, `Cron String` is the original expression (a preset
prints as the preset), `UTC offset` is always `0` because the wall clock being compared lives in
UTC, and `current Date` is `DateTime.local().toString()`: the real current time in the **system**
zone, formatted like `2026-12-23T10:30:00.000+05:30`.

Two behaviors have no error. If the wall clock passes the year 9999 while searching, `fromFormat`
returns an invalid date, the comparisons are all false, and the walk in correction 1 never ends:
the package hangs *(observed; a start in the year 9999 with any matching expression)*. And
`ExclusiveParametersError`, `You can't specify both timeZone and utcOffset`, covers giving both;
bot agent gives neither.

## 8. What the port keeps, and what it changes

The Blood package in this repository repeats sections 3 and 4 step for step and produces every
message of section 7. It differs where JavaScript itself is the behavior:

- It takes the start time as an argument instead of reading the clock, so the same call gives the
  same run. bot agent will pass "now" once per computation.
- Eight years are counted from that start time, and the `current Date` in the last error is the
  start time in the zone being evaluated. The package counts from "now" and prints the system zone,
  which is the same thing for every way bot agent calls it.
- The year-9999 hang is `ERROR: You specified an invalid date.`
- A non-string expression cannot be written: the parser takes a `str`.
- Zone rules come from TZif files, and a zone name is valid when the system's zoneinfo directory has
  it, where the package asks Intl.
