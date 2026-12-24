// Differential test oracle. Evaluates cron cases with the `cron` npm package that bot agent
// installs (and its luxon), and writes the expected results as TSV lines for `diff/runner.blood`
// to check this package against.
//
//   bun diff/cases.ts [OUT]              # OUT defaults to diff/expected.tsv
//   CRON_NODE_MODULES=... bun diff/cases.ts
//
// "now" is frozen at each case's start time (luxon `Settings.now`), and luxon's default zone is set
// to the case's zone, because the Blood library measures its eight-year search window and its
// error text from the zone it is given.
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import * as url from "node:url";

const here = path.dirname(url.fileURLToPath(import.meta.url));
const modules =
  process.env.CRON_NODE_MODULES ?? path.resolve(here, "..", "..", "bot-agent", "node_modules");
const out = process.argv[2] ?? path.resolve(here, "expected.tsv");

// The same module instances `cron` loads: its own `require("luxon")`, so that freezing luxon's
// clock reaches the code under test.
const require = createRequire(path.join(modules, "cron", "package.json"));
const cron: any = require("cron");
const { DateTime, Settings, SystemZone } = require("luxon") as typeof import("luxon");

const SYSTEM_ZONE: string = Intl.DateTimeFormat().resolvedOptions().timeZone;
const realNow = Settings.now;

type Case = { kind: "p" | "n"; expr: string; zone: string; start: number };

function escape(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t");
}

function* splitFields(text: string): Generator<string> {
  let at = 0;
  while (at < text.length) {
    const tab = text.indexOf("\t", at);
    if (tab === -1) {
      yield text.slice(at);
      return;
    }
    yield text.slice(at, tab);
    at = tab + 1;
  }
}

function fieldAt(text: string, index: number): string | undefined {
  let i = 0;
  for (const f of splitFields(text)) {
    if (i === index) return f;
    i += 1;
  }
  return undefined;
}

const TRACE = process.env.CRON_TRACE === "1";
let evaluated = 0;

function evaluate(c: Case): string {
  evaluated += 1;
  if (TRACE) {
    // Written before the call, so a case the package never returns from is the last line.
    process.stderr.write(`case ${evaluated} kind=${c.kind} expr=${JSON.stringify(c.expr)} zone=${c.zone} start=${c.start}\n`);
  }
  const began = performance.now();
  try {
    return evaluateInner(c);
  } finally {
    const took = performance.now() - began;
    if (took > 500) process.stderr.write(`slow: ${took.toFixed(0)} ms kind=${c.kind} expr=${JSON.stringify(c.expr)} zone=${c.zone} start=${c.start}\n`);
  }
}

function evaluateInner(c: Case): string {
  if (c.kind === "p") {
    try {
      return "OK\t" + escape(new cron.CronTime(c.expr).toString());
    } catch (e) {
      return "ERR\t" + escape((e as Error).message);
    }
  }
  Settings.now = () => c.start;
  try {
    if (c.zone === "sys") {
      Settings.defaultZone = SystemZone.instance;
      // Exactly what bot agent calls: `sendAt(schedule).toJSDate().getTime()`.
      const ms = cron.sendAt(c.expr).toJSDate().getTime();
      // The Blood library names the system zone after its file; Intl names it its own way.
      return "OK\t" + ms;
    }
    const spec = c.zone.startsWith("spec:") ? c.zone.slice(5) : c.zone;
    // An empty zone string is "no zone" to cron, which then runs on UTC; luxon has no zone for it.
    if (spec !== "") Settings.defaultZone = spec;
    if (c.zone.startsWith("spec:")) {
      const ms = new cron.CronTime(c.expr, spec).sendAt().toJSDate().getTime();
      return "OK\t" + ms;
    }
    const ct = new cron.CronTime(c.expr, spec);
    const next = ct.getNextDateFrom(DateTime.fromMillis(c.start, { zone: spec }));
    return "OK\t" + next.toJSDate().getTime();
  } catch (e) {
    let message = (e as Error).message;
    // For the system zone, Intl's zone name and the zoneinfo file name can differ
    // (Asia/Calcutta and Asia/Kolkata); compare the rest of the message exactly. Only the
    // system-zone cases get this mark: an explicit `spec:Asia/Calcutta` keeps its own name.
    if (c.zone === "sys") {
      message = message.replace(`Time Zone: ${SYSTEM_ZONE} -`, "Time Zone: <sys> -");
    }
    return "ERR\t" + escape(message);
  } finally {
    Settings.now = realNow;
    Settings.defaultZone = SystemZone.instance;
  }
}

// ---------------------------------------------------------------- case generation

const cases: Case[] = [];
const add = (kind: "p" | "n", expr: string, zone: string, start = 0) => cases.push({ kind, expr, zone, start });

const PARSE_CASES: string[] = [
  // presets, case, and the blanks that stop them matching
  "@yearly", "@monthly", "@weekly", "@daily", "@hourly", "@minutely", "@secondly", "@weekends", "@weekends",
  "@annually", "@midnight", "@reboot", "@DAILY", "@WeekDays", " @daily ", "@daily ", "\t@daily\t", "@daily\n", "@",
  // field counts
  "", "   ", "\t\n", "* * * *", "* * *", "*", "* * * * * * *", "0 0 0 * *", "1 2 3 4", "1 2 3 4 5 6 7",
  "0 0 0 0 *", "0 0 0 * * *", "59 59 23 31 12 *", "0  0  12  *  *  *", "0\t0\t12\t*\t*", " 0 0 12 * * ",
  "0\u00a00\u00a012\u00a0*\u00a0*", "0 0 12 * *\u3000", "0 0 12 * *\u2028", "0 0 12 * *\ufeff", "0 0 12 * *\u2003",
  // ranges, steps, lists
  "*/5 * * * *", "5/15 * * * *", "1-5/2 * * * *", "*/0 * * * *", "1-5/0 * * * *", "5-1 * * * *", "5-* * * * *",
  "*5 * * * *", "1,* ,2 * * *", "0-59 * * * *", "0-58 * * * *", "0-58/1 * * * *", "*/59 * * * *", "*/60 * * * *",
  "*/61 * * * *", "5-7/2 * * * *", "5-7/2 * * * 7", "* * * * * 5-7/2", "* * * * * 0-7/3", "* * * * * 7/2",
  "* * * * * 7/9", "* * * * * 6-7", "* * * * * 7-6", "* * * * * 1-5,7", "* * * * * 7,0", "* * * * * 7,1",
  "* * * * * 7,7", "5-5 * * * *", "5/1 * * * *", "*/1 * * * *", "1-1 * * * *", "0-59/2 * * * *", "1-0/2 * * * *",
  "*/* * * * *", "*,* * * * *", "** * * * *", "*-5 * * * *", "*/sun * * * *", "*/2,1 * * * *", "1,*/2 * * * *",
  "1-2,3-4/2 * * * *", "55-59 * * * *", "59,0 * * * *", "0,59 23,0 1 * *", "1-3/99999999999999999999 * * * *",
  // names
  "sun * * * *", "SUN * * * *", "sunday * * * *", "mon-fri * * * *", "jan * * * *", "jan-mar * * * *", "jan,mar * * * *",
  "1-7 * * * *", "7 * * * *", "0-7 * * * *", "7,1 * * * *", "7-7 * * * *", "jAn * * * *", "sept * * * *", "tue * * * *",
  "tues * * * *", "mon * * * *", "mond * * * *", "mo * * * *", "m * * * *", "* * * jan *", "* * * january *",
  "* * * * 7-7", "* * * * 0,7", "monday * * * *", "jan 1 * * *", "0 0 0 * * MON", "* * * * mon-sun", "* * * * sun-sat",
  "* * * * sat-sun", "* * * * fri-mon", "* * * 2 mon", "* * * 1,7 *", "* * * 3-jun *", "* * * * *-jun", "* * * * j",
  "* * * * ju", "* * * * jun-", "* * * * 1-jan", "* * * 0 *", "* * * 00 *", "00 00 00 * *", "sunmon * * * *",
  "janfeb * * *", "1jan * * * *", "jan1 * * * *", "jan-1 * * *", "1-sun * * * *", "sun/2 * * * *", "feb-sun * * * *",
  "sun-feb * * * *", "* * * * sun-sat-mon", "SUN-SAT * * * *", "sUn-SaT * * * *", "* * * * wed-thu-fri",
  // things that do not parse
  "1,,2 * * * *", ",1 * * * *", "1, * * * *", "1-2-3 * * * *", "1/2/3 * * * *", "1--3 * * * *", "-1 * * * *",
  "1- * * * *", "/2 * * * *", "1/ * * * *", "1-/2 * * * *", "1.5 * * * *", "1e1 * * * *", "0x1 * * * *", "+1 * * * *",
  "１ * * * *", "a * * * *", "not a cron", "%%%invalid%%%", "bad", "invalid@@@", "60 * * * *", "* 24 * * *",
  "* * 32 * *", "* * * 13 *", "* * * * 8", "* * * 0 *", "* * * * 8-10", "* * * * sun-8", "60-70 * * * *",
  "60-70/0 * * * *", "5-1/0 * * * *", "*/60-70 * * * *", "L * * * *", "? * * * *", "0 0 L * *", "0 0 15W * *",
  "0 0 * * 5#3", "0 0 12 1 jan-feb 2027", "0 0 12 * * 2027", "0 0 12 * * * 2027",
  // numbers past what a field holds
  "99999999999999999999 * * * *", "00000000000000000000000000005 * * * *", "1/99999999999999999999 * * * *",
  "1-59/999999999999999999999 * * * *", "*/9999999999999999999 * * * *", "1-3/1e300 * * * *",
  "1-3/9007199254740993 * * * *", "5/9007199254740991 * * * *", "5/9007199254740993 * * * *", "007 * * * *",
  "0000000000000000000000000000000000000000000000000000000000000000000000000000000005 * * * *",
  "5/000000000000000000000000000000000000000000000000000000000000000000000000000000000000 * * * *",
  // letters outside ASCII
  "é * * * *", "* * * é", "* * * * é", "suń * * * *", "\u212ba * * * *", "ja\u017f * * * *", "\u017fun * * * *",
  "\u0130 * * * *", "jan\u0130 * * * *", "a\u0130 * * * *", "\u0130jan * * * *", "* * * *\u212b", "\uff41 * * * *",
  // impossible dates parse
  "0 0 31 2 *", "0 0 30 2 *", "0 0 31 4 *", "0 0 31 6 *", "0 0 29 2 *", "0 0 31 12 *", "0 0 31 2 0", "0 0 30 2 sat",
  // how CronTime.toString prints near-full fields and joined lists
  "@weekdays", "0-58 * * * *", "0-58/1 * * * *", "1-58 * * * *", "* * 1-30 * *", "* * * 1-11 * *", "* * * 1-11 *",
  "* * * * 0-5", "* 0-22 * * *", "1,*/2 * * * *", "1-2,3-4/2 * * * *", "7 * * * *", "* * * sun-sat", "* * * * 1,7",
  "0-57 * * * *", "0-59/1 * * * *", "0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28,29,30,31,32,33,34,35,36,37,38,39,40,41,42,43,44,45,46,47,48,49,50,51,52,53,54,55,56,57,58 * * * *",
  "* * 1-30/1 * *", "* 0-22/1 * * *", "* * * 1-11/1 *", "* * * * 0-5/1", "0-58 0-22 1-30 1-11 0-5", "59-0 * * * *",
  "0-59 0-23 1-31 1-12 0-6", "0-60 * * * *", "0-54/10 * * * *", "5-50/10 * * * *", "50-5/10 * * * *",
];
for (const expr of PARSE_CASES) add("p", expr, "utc");

const ZONES = [
  "UTC", "America/New_York", "Europe/Paris", "Australia/Sydney", "Australia/Lord_Howe", "America/Santiago",
  "Pacific/Chatham", "America/St_Johns", "Europe/London", "Europe/Dublin", "Europe/Lisbon", "Asia/Kolkata",
  "Asia/Kathmandu", "Africa/Cairo", "Asia/Gaza", "Asia/Beirut", "America/Havana", "Asia/Jerusalem", "Atlantic/Azores",
  "Australia/Eucla", "Pacific/Apia", "Pacific/Kiritimati", "America/Adak", "Asia/Ust-Nera", "Africa/Casablanca",
  "Antarctica/Troll", "Antarctica/McMurdo", "Pacific/Easter", "America/Asuncion", "America/Sao_Paulo", "Asia/Tehran",
  "Asia/Damascus", "Europe/Kiev", "Asia/Choibalsan", "America/Caracas", "Pacific/Marquesas", "Etc/GMT+5",
  "Etc/GMT-14", "Asia/Shanghai", "Asia/Tokyo", "Africa/Johannesburg", "America/Los_Angeles", "Europe/Moscow",
  "Asia/Yekaterinburg", "Australia/Adelaide", "Australia/Broken_Hill", "Asia/Katmandu", "Pacific/Auckland",
  "Pacific/Tongatapu", "Pacific/Fiji", "America/Regina", "America/Phoenix", "America/Detroit", "Asia/Singapore",
  "Iran", "Israel", "Chile/Continental", "NZ-CHAT", "US/Eastern", "Turkey", "Poland", "Portugal", "Japan", "Hongkong",
  "Cuba", "Egypt",
];

const NOW = Date.parse("2026-12-23T10:07:30.500Z");
const STARTS = [
  NOW,
  Date.parse("2026-01-01T00:00:00Z"),
  Date.parse("2026-02-28T12:00:00Z"),
  Date.parse("2028-02-28T23:59:59.999Z"),
  Date.parse("2028-02-29T23:59:59.000Z"),
  Date.parse("2026-04-30T22:30:00.123Z"),
  Date.parse("2026-12-31T23:00:01Z"),
  Date.parse("2027-12-31T23:59:59.999Z"),
  Date.parse("2026-09-01T00:00:00.001Z"),
  Date.parse("2027-07-04T18:30:45.678Z"),
  Date.parse("2100-02-28T00:00:00Z"),
  Date.parse("2000-02-28T00:00:00Z"),
  Date.parse("1970-01-01T00:00:00Z"),
  Date.parse("1999-12-31T23:59:59Z"),
  // A start late in 9999 would find a run in the year 10000, where the package never returns.
  Date.parse("9990-12-31T23:59:59Z"),
  Date.parse("0999-12-31T23:59:59Z"),
  Date.parse("1000-01-01T00:00:00Z"),
];
const EXPRS = [
  "* * * * *", "*/5 * * * *", "0 9 * * *", "0 0 * * *", "0 */6 * * *", "30 8-17 * * *", "0 0 29 2 *", "0 0 31 * *",
  "0 0 30 * *", "0 0 1 * *", "0 0 1 * 1", "0 0 * * 1", "0 0 * * 0", "0 0 * * 7", "0 0 * * 6", "0 0 * * 5-7",
  "0 0 1-7 * *", "0 0 15-21 * *", "0 0 */2 * *", "0 0 1,15 * *", "0 0 1 1 *", "0 0 1 12 *", "0 0 31 12 *",
  "0 0 0 1 1 *", "0 0 0 1 * *", "0 0 0 * * 0", "0 0 0 * * *", "0 0 * * * *", "0 * * * * *", "* * * * * *",
  "*/15 * * * * *", "0 30 8 * * *", "59 59 23 * * *", "0 0 0 * * 1-5", "0 0 0 * * 0,6", "0 0 12 1 * mon",
  "0 0 12 * * fri", "0 0 0 29 2 *", "0 0 0 29 2 1", "0 0 0 31 4 *", "0 0 0 30 2 *", "0 0 12 * jan",
  "0 0 12 * jan,jul", "0 0 12 * mar-jun", "0 0 12 1 * *", "5 4 3 2 1 *", "5 4 3 2 1 0", "5/10 4/20 3/8 2/2 1/3 *",
  "1-5/2,6 0 0 1 * *", "0 0 * * sun", "0 0 * * Sat", "0 0 0 * JAN *", "0 0 0 * DEC *", "0 0 0 * FEB mon",
];
for (const zone of ZONES) {
  for (const expr of EXPRS) {
    for (const start of [NOW, STARTS[3], STARTS[7], STARTS[9]]) add("n", expr, zone, start);
  }
}
// the system zone, through bot agent's own call
for (const expr of EXPRS) {
  for (const start of STARTS) add("n", expr, "sys", start);
}

// every hour of the day around each daylight-saving transition, in zones that have them
function transitions(zone: string, from: number, to: number): number[] {
  const found: number[] = [];
  let previous = DateTime.fromMillis(from, { zone }).offset;
  for (let t = from + 3_600_000; t <= to; t += 3_600_000) {
    const offset = DateTime.fromMillis(t, { zone }).offset;
    if (offset !== previous) {
      let low = t - 3_600_000;
      let high = t;
      while (high - low > 1000) {
        const mid = low + Math.floor((high - low) / 2000) * 1000;
        if (DateTime.fromMillis(mid, { zone }).offset === previous) low = mid;
        else high = mid;
      }
      found.push(high);
    }
    previous = offset;
  }
  return found;
}

const DST_ZONES = [
  "America/New_York", "Europe/Paris", "Australia/Sydney", "Australia/Lord_Howe", "America/Santiago",
  "Pacific/Chatham", "America/St_Johns", "Europe/London", "Europe/Dublin", "Europe/Lisbon", "Africa/Cairo",
  "Asia/Gaza", "Asia/Beirut", "America/Havana", "Asia/Jerusalem", "Atlantic/Azores", "Antarctica/Troll",
  "Pacific/Easter", "America/Adak", "Asia/Ust-Nera", "Africa/Casablanca", "Pacific/Auckland", "America/Asuncion",
  "Australia/Adelaide", "Australia/Broken_Hill", "Asia/Tehran", "America/Los_Angeles", "Europe/Moscow",
  "Pacific/Fiji", "Pacific/Apia", "America/Caracas", "Asia/Katmandu", "America/Detroit",
];
const DST_FROM = Date.parse("1999-01-01T00:00:00Z");
const DST_TO = Date.parse("2034-01-01T00:00:00Z");
let transitionCount = 0;
let transitionCases = 0;
for (const zone of DST_ZONES) {
  for (const t0 of transitions(zone, DST_FROM, DST_TO)) {
    transitionCount += 1;
    // every transition from mid-2025 on (the window `sendAt` searches), a seventh of the older ones
    const recent = t0 >= Date.parse("2025-06-01T00:00:00Z");
    if (!recent && transitionCount % 7 !== 0) continue;
    const around = DateTime.fromMillis(t0 - 1000, { zone }).hour;
    // every hour of the day in 2026 and 2027; the six hours around the change otherwise
    const hours = recent && t0 < Date.parse("2028-01-01T00:00:00Z")
      ? Array.from({ length: 24 }, (_, h) => h)
      : [-2, -1, 0, 1, 2, 3].map((d) => (around + d + 24) % 24);
    for (const hour of hours) {
      for (const expr of [`0 ${hour} * * *`, `30 ${hour} * * *`, `59 59 ${hour} * * *`, `0 ${hour}-0 * * *`]) {
        for (const start of [t0 - 6 * 3_600_000, t0 - 5_400_000 + 1, t0 + 1_800_000, t0 + 6 * 3_600_000]) {
          add("n", expr, zone, start);
          transitionCases += 1;
        }
      }
    }
    // the day as a whole, and a run every minute across the change
    for (const expr of ["0 0 * * *", "*/15 * * * *", "0 0 * * 0", "0 0 * * 6", "* * * * * *"]) {
      for (const start of [t0 - 6 * 3_600_000, t0 - 3_600_000 + 500, t0 - 600_000, t0 + 600_000, t0 + 3_600_000]) {
        add("n", expr, zone, start);
        transitionCases += 1;
      }
    }
  }
}

// runs no calendar has: the eight-year failure and its message
const NEVER = ["0 0 31 2 *", "0 0 30 2 *", "0 0 31 4 *", "0 0 31 6 *", "0 0 31 9 *", "0 0 31 11 *", "0 0 31 2 0",
  "0 0 30 2 0", "59 59 23 31 2 *", "0 0 29 2 30"];
for (const zone of [...ZONES.slice(0, 12), "sys"]) {
  for (const expr of NEVER) {
    for (const start of [NOW, Date.parse("2028-02-29T00:00:00Z"), Date.parse("2026-12-31T23:59:59.999Z"), STARTS[12], STARTS[13]]) {
      add("n", expr, zone, start);
    }
  }
}

// random expressions, zones and start times, from a fixed seed so a run can be repeated
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const random = rng(20261223);
const pick = <T>(xs: T[]): T => xs[Math.floor(random() * xs.length)];
const MONTH_NAMES = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

function number(low: number, high: number): string {
  const roll = random();
  if (roll < 0.08) return String(low + Math.floor(random() * (high - low + 1)) + (random() < 0.5 ? high - low + 1 : 0)); // sometimes out of range
  if (roll < 0.12) return "0".repeat(Math.floor(random() * 3)) + String(low + Math.floor(random() * (high - low + 1)));
  return String(low + Math.floor(random() * (high - low + 1)));
}

function field(low: number, high: number, names: string[] | null): string {
  // a value in range, now and then one out of it or with leading zeros
  const value = (): string => number(low, high);
  const end = (): string => (names !== null && random() < 0.3 ? pick(names) : number(low, high));
  const roll = random();
  if (roll < 0.15) return "*";
  if (roll < 0.2) return `*/${number(0, high + 5)}`;
  if (roll < 0.32) return value();
  if (roll < 0.5) return `${value()}-${end()}`;
  if (roll < 0.6) return `${value()}/${number(0, high + 5)}`;
  if (roll < 0.72) return `${value()}-${end()}/${number(0, high + 5)}`;
  const items: string[] = [];
  for (let i = 0, n = 1 + Math.floor(random() * 3); i < n; i += 1) items.push(end());
  return items.join(",");
}

for (let i = 0; i < 6000; i += 1) {
  const seconds = random() < 0.3 ? `${field(0, 59, null)} ` : "";
  const expr = seconds + [
    field(0, 59, null),
    field(0, 23, null),
    field(1, 31, null),
    field(1, 12, MONTH_NAMES),
    field(0, 7, DAY_NAMES),
  ].join(" ");
  const zone = pick([...ZONES, "sys"]);
  const start = Date.parse("2025-01-01T00:00:00Z") + Math.floor(random() * (Date.parse("2034-01-01T00:00:00Z") - Date.parse("2025-01-01T00:00:00Z")));
  add(random() < 0.25 ? "p" : "n", random() < 0.15 ? expr.toUpperCase() : expr, zone, start);
}
// the same grammar over a wide historical range, where zone rules changed most
for (let i = 0; i < 3000; i += 1) {
  const seconds = random() < 0.3 ? `${field(0, 59, null)} ` : "";
  const expr = seconds + [
    field(0, 59, null),
    field(0, 23, null),
    field(1, 31, null),
    field(1, 12, MONTH_NAMES),
    field(0, 7, DAY_NAMES),
  ].join(" ");
  const zone = pick(ZONES);
  const start = Date.parse("1900-01-01T00:00:00Z") + Math.floor(random() * (Date.parse("2100-01-01T00:00:00Z") - Date.parse("1900-01-01T00:00:00Z")));
  add("n", expr, zone, start);
}

// zone strings, as luxon reads them
const SPECS = ["UTC", "utc", "gmt", "GMT", "utc+5:30", "UTC-05:00", "utc-0", "utc+0", "utc+00:00", "utc+99:59",
  "utc-23:59", "utc+5", "utc+55", "utc+5:60", "utc+100", "utc+5:3", "utc+05:30:00", "utc+", "utc-", "gmt+2",
  "Not/AZone", "", "  UTC  ", "local", "system", "default", "EST5EDT", "US/Eastern", "Etc/GMT+5", "Etc/GMT-14",
  "America/Argentina/Buenos_Aires", "Asia/Kolkata", "Asia/Calcutta", "PST8PDT", "Europe/Kyiv", "Europe/Kiev",
  "Pacific/Kanton", "Pacific/Enderbury", "Zulu", "Greenwich", "UCT", "Universal", "Japan", "Israel", "Egypt",
  "Cuba", "NZ-CHAT", "W-SU", "ROC", "PRC", "Kwajalein", "Hongkong", "Iceland", "Factory", "localtime", "posixrules",
  "ATL", "Etc/Unknown", "asia/tokyo", "ASIA/TOKYO", "Asia/Tokyo", "America/Coyhaique", "Pacific/Kanton ", " utc+1:30",
  "utc+1:30 ", "UTC+1:30"];
for (const spec of SPECS) {
  for (const expr of ["0 12 * * *", "30 2 * * *", "0 0 31 2 *"]) {
    add("n", expr, `spec:${spec}`, NOW);
  }
}

// ---------------------------------------------------------------- output

const lines: string[] = [];
for (const c of cases) {
  const result = evaluate(c);
  const status = fieldAt(result, 0) ?? "";
  const payload = fieldAt(result, 1) ?? "";
  lines.push([c.kind, escape(c.expr), escape(c.zone), String(c.start), status, payload].join("\t"));
}
writeFileSync(out, lines.join("\n") + "\n");
const parse = cases.filter((c) => c.kind === "p").length;
console.log(`wrote ${lines.length} cases to ${out}: ${parse} parse, ${lines.length - parse} next-run, ${transitionCount} transitions scanned, ${transitionCases} of the cases around them`);
console.log(`runtime ${typeof Bun !== "undefined" ? "bun " + Bun.version : "node " + process.version}, system zone ${SYSTEM_ZONE}, luxon ${Settings.defaultZone.type}`);
