# cron for Blood

A Blood port of the expression handling of the npm `cron` package (version 4.4.0), the package
bot agent uses through `sendAt`. It keeps the same grammar, aliases, error messages and
daylight-saving behavior, including the package's quirks.

The port is pure except for loading TZif zone rules from the system's zoneinfo directory and
finding the machine's time zone. It takes the start time as an argument instead of reading the
clock, so the same call always returns the same run.

## Adding to another package

Blood derives the dependency name from the repository name, and `blood-lib-cron` is not a valid
Blood package identifier because of its hyphens. Pass `--name cron` to use the package's manifest
name. The zone helpers read system zoneinfo and the `TZ` environment variable, so grant the `cron`
dependency `.Fs` and `.Env`:

```sh
blood pkg add github:sankalpmukim/blood-lib-cron@v0.1.0 --name cron --caps Fs,Env
blood pkg lock
```

The `time` dependency used for TZif rules also needs filesystem access. That transitive dependency
requires a grant, so add this to `package.blood` (or `workspace.blood` when using a workspace)
before running `blood pkg add`:

```blood
grants: [
    Grant { via: ["cron", "time"], caps: [.Fs] }
]
```

The package is imported under its manifest name, `cron` (for example `cron.Schedule.parse` and
`cron.next_from`). Zone functions that read the system's zoneinfo files or environment need
`std.sys.Fs` and `std.sys.Env` where they are called.

## Usage

Start times and runs are milliseconds since the Unix epoch (`i64`), the unit JavaScript `Date`
values and bot agent's `nextRunAt` use.

```blood
let schedule = cron.Schedule.parse("*/5 * * * *")?
let start_ms: i64 = 1_798_020_450_500
let run_ms = schedule.next_from(start_ms, cron.Zone.system()?)?
```

For a five-field expression with no zone, `cron.next_from` is the direct equivalent of bot agent's
`sendAt(expr).toJSDate().getTime()`:

```blood
let run_ms = cron.next_from("0 9 * * *", start_ms, cron.Zone.system()?)?
```

If no run is found within eight years, or the expression or zone is invalid, the call fails with
`cron.Error`. Its message is the text the npm package throws:

```blood
let message = try {
    let _ = cron.next_from("0 0 31 2 *", start_ms, cron.Zone.utc())?
    ""
} catch {
    e => cron.Error.message(e),
}
```

### API

| Item | Behavior |
|---|---|
| `Schedule.parse(expr)` | Parses a preset, five fields or six fields. Fails with `Error`; the message matches the npm package. |
| `validate(expr)` | The same as `Schedule.parse`, returned as `Result<Schedule, Error>`. |
| `Schedule.source(schedule)` | The original expression text. |
| `schedule.to_string()` (via `std.Show`) | The normalized expression `CronTime.toString()` prints. |
| `schedule.next_from(start_ms, zone)` | First run strictly after `start_ms` on `zone`'s clock, in milliseconds. |
| `schedule.next_runs(start_ms, zone, count)` | The first `count` consecutive runs, in milliseconds. |
| `next_from(expr, start_ms, zone)` | Parse and find the first run in one call. |
| `Error.message(error)` | The npm package's message string. |

Zones:

| Item | Behavior |
|---|---|
| `Zone.utc()` | Fixed UTC, like `Zone.fixed(0)`. |
| `Zone.fixed(minutes)` | Fixed offset in minutes east of UTC, within ±99:59. |
| `Zone.named(name)` | An IANA zone loaded from `/usr/share/zoneinfo` (for example `America/New_York`). |
| `Zone.load(dir, name)` | The same from another zoneinfo directory. |
| `Zone.system()` | The machine's zone, from `TZ` or `/etc/localtime`, with UTC as the fallback. This is what `sendAt` uses with no zone. |
| `Zone.parse(spec)` | A zone string as luxon reads it: `utc`, `gmt`, `utc+5:30`, `local`/`system`/`default`, `""`, or an IANA name. |
| `Zone.name(zone)` | The IANA name of a named or system zone, or `.None`. |
| `Zone.offset_minutes(zone, ts_ms)` | The zone's offset from UTC at an instant, in minutes east. |

`Zone.named`, `Zone.load` need `std.sys.Fs`; `Zone.system` and `Zone.parse` need `std.sys.Fs` and
`std.sys.Env`.

## Behavior kept from the npm package

[`docs/how-cron-works.md`](docs/how-cron-works.md) is the study of `cron` and luxon and the three
bot agent call sites. The port repeats their parsing and next-run search step by step, including:

- Presets (`@daily`, `@weekly`, ...), names (`jan`, `mon`, ...), ranges, steps, lists, Sunday as
  both `0` and `7`, and six-field expressions with seconds.
- The exact parser error strings, such as `Unknown alias: ...`, `Field (minute) has a step of zero`
  and `Field value (0) is out of range`.
- JavaScript's Unicode-aware `toLowerCase()` quirks while reading three-letter aliases.
- The wall-clock search and luxon `fixOffset` behavior across spring-forward gaps, fall-back
  repeated hours, half-hour transitions (Lord Howe Island), southern-hemisphere transitions, month
  ends and leap years.
- The debug string of the eight-year no-run error, including its seven-tab indentation, zone text
  and ISO timestamp.
- The machine zone's two clocks: `cron` searches on the IANA rules (`Intl`'s zone name) while its
  eight-year limit and error timestamp use JavaScript's local `Date` clock, whose offsets are whole
  minutes. `local`/`system`/`default` zones use the local clock throughout, and the empty zone
  string searches on UTC but still uses the local clock for its limit and message.

Differences that follow from the port's pure API:

- The eight-year window and `current Date` are measured from `start_ms`, not the real clock. This
  matches every bot agent call, which evaluates at the current time and passes no zone.
- A run that would fall in year 10000 or later returns `ERROR: You specified an invalid date.`
  where the npm package's search does not terminate.
- A start time outside JavaScript `Date`'s range (`±8.64e15` ms) fails with
  `ERROR: You specified an invalid date.`.

## Development

Requires Blood 0.0.20 and Bun. Zone tests and the differential harness need the system's zoneinfo
files at `/usr/share/zoneinfo`.

```sh
blood check    # compile-check the package and tests
blood test     # unit tests (parser, search, daylight saving, zones, errors)
```

### Differential test

`diff/cases.ts` runs the real `cron` package (from bot agent's `node_modules`) on the same cases as
this package and records the answers in a TSV file. `diff/runner.blood` evaluates every case with
this package and compares them. The current suite has 134,769 cases: parse cases, next-run cases
across fixed and named zones, and cases around 1,893 DST transitions found in 33 daylight-saving
zones from 1999 to 2034.

```sh
./diff/run.sh
```

`diff/run.sh` regenerates `diff/expected.tsv`, builds `diff/runner`, runs it, prints the last line
(`cases=... mismatches=0`) and exits non-zero if any case differs. It looks for the npm packages at
`../bot-agent/node_modules`, or set `CRON_NODE_MODULES` to another directory containing `cron` and
`luxon`. The generated `diff/expected.tsv`, `diff/runner` and `diff/last-run.txt` are gitignored.
