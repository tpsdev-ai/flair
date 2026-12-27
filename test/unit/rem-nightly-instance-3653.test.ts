/**
 * flair#3653: `schedulerStatus` reads the instance and the agent from the job file of the REM nightly, and the
 * reports show the address without user name, password, path and query. The real `enableScheduler` writes the job
 * files into a directory of their own. Nothing here loads a job or asks the service manager about one.
 */
import { beforeEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../helpers/temp-dir.ts";
import { enableScheduler, formatEnableReport, formatStatusReport, schedulerStatus, type EnableResult, type SchedulerStatusOpts } from "../../src/rem/scheduler.ts";

const PLATFORMS = ["darwin", "linux"] as const;
type Platform = (typeof PLATFORMS)[number];
const HERE = "http://127.0.0.1:19926";
const KNOWN = { instance: HERE, agentId: "agent-a" };
let home: string;
let shim: Record<Platform, string>;
let paths: { launchdPlistOverride: string; systemdTimerOverride: string; systemdServiceOverride: string };

beforeEach(() => {
  home = join(tempDir("nightly-3653-"), "a & b");
  mkdirSync(home);
  shim = { darwin: join(home, "shim"), linux: join(home, "..", "shim") }; // no blank in the Linux path
  paths = { launchdPlistOverride: join(home, "job.plist"), systemdTimerOverride: join(home, "job.timer"), systemdServiceOverride: join(home, "job.service") };
});

const enable = (plat: Platform, flairUrl = HERE): EnableResult => enableScheduler({
  agentId: "agent-a", flairUrl, hour: 3, minute: 0, platformOverride: plat, skipLoad: true, homeOverride: home, flairBin: "/unused/flair", nodeBin: "/unused/node", shimPathOverride: shim[plat], ...paths,
});
const fileOf = (plat: Platform) => plat === "darwin" ? paths.launchdPlistOverride : paths.systemdServiceOverride;
const statusOf = (plat: Platform, more: SchedulerStatusOpts = {}) => schedulerStatus({ platformOverride: plat, skipActiveCheck: true, shimPathOverride: shim[plat], ...paths, ...more });
/** What is known of the job. Both fields are absent when it is nothing. */
const known = (plat: Platform, more?: SchedulerStatusOpts) => Object.fromEntries(Object.entries(statusOf(plat, more)).filter(([key]) => key === "instance" || key === "agentId"));

for (const plat of PLATFORMS) {
  test.each([
    [HERE, HERE], ["http://localhost:19926/", "http://localhost:19926"], ["http://[::1]:19926", "http://[::1]:19926"], ["HTTP://LOCALHOST:80", "http://localhost"],
    ["https://hub.example/flair?a=1&b=2", "https://hub.example"], ["http://user:secret@127.0.0.1:19926/secret?secret#secret", HERE],
    ["http://a&amp;b.example", "http://a&amp;b.example"],
  ])(`${plat}: a job for %p names %p and the agent, in the report too`, (address, instance) => {
    enable(plat, address);
    expect(known(plat)).toEqual({ instance, agentId: "agent-a" });
    for (const active of [true, false, null]) {
      const { lines } = formatStatusReport({ ...statusOf(plat), active }, ["  the last run"]);
      expect(lines.slice(4, 8)).toEqual([`  Shim:        ${shim[plat]}`, `  Instance:    ${instance}`, "  Agent:       agent-a", "  the last run"]);
    }
  });

  test.each(["localhost:19926", "ftp://127.0.0.1:19926", "user:secret@127.0.0.1:19926", "http://a b", "http://127.0.0.1:99999", ""])(`${plat}: nothing is known of a job for %p`, (address) => {
    enable(plat, address);
    expect(known(plat)).toEqual({});
    expect(formatStatusReport(statusOf(plat)).lines.join("\n")).not.toMatch(/Instance|Agent/);
  });

  test(`${plat}: nothing is known without the file, with a directory in its place, with a folder of additions, or without the template`, () => {
    expect(known(plat)).toEqual({});
    mkdirSync(fileOf(plat));
    expect(known(plat)).toEqual({});
    paths = { ...paths, launchdPlistOverride: join(home, "other.plist"), systemdServiceOverride: join(home, "other.service") };
    enable(plat);
    expect(known(plat)).toEqual(KNOWN);
    expect(known(plat, { templateRootOverride: join(import.meta.dir, "..", "..", "templates") })).toEqual(KNOWN);
    expect(known(plat, { templateRootOverride: home })).toEqual({});
    mkdirSync(`${fileOf(plat)}.d`);
    expect(known(plat)).toEqual({});
  });

  test(`${plat}: a file over 16 KiB names nothing`, () => {
    for (const [size, is] of [[16 * 1024, KNOWN], [16 * 1024 + 1, {}]] as const) {
      enable(plat, `${HERE}/`);
      enable(plat, `${HERE}/${"x".repeat(size - statSync(fileOf(plat)).size)}`);
      expect(statSync(fileOf(plat)).size).toBe(size);
      expect(known(plat)).toEqual(is);
    }
  });
}

test.each([
  ["darwin", "http://127.0.0.1:19926/a b", true], ["darwin", "http://u:%40\"'@127.0.0.1:19926", true],
  ["linux", "http://127.0.0.1:19926/a b", false], ["linux", "http://127.0.0.1:19926/%41", false],
  ["linux", "http://127.0.0.1:19926/\"", false], ["linux", "http://127.0.0.1:19926/'", false], ["linux", "http://127.0.0.1:19926/\\", false],
] as const)("%s: a job for %p is known: %p", (plat, address, is) => {
  enable(plat, address);
  expect(known(plat)).toEqual(is ? KNOWN : {});
});

test.each([" ", "\t", "%", "\\", "$", "\"", "'"])("linux: nothing is known of a job whose program path has %p", (character) => {
  for (const [folder, is] of [["ab", KNOWN], [`a${character}b`, {}]] as const) {
    shim.linux = join(home, "..", folder, "shim");
    enable("linux");
    expect(readFileSync(fileOf("linux"), "utf8")).toContain(`\nExecStart=${shim.linux}\n`);
    expect(known("linux")).toEqual(is);
  }
});

test("linux: a service unit whose timer file is missing names the instance and the agent", () => {
  enable("linux");
  const status = statusOf("linux", { systemdTimerOverride: join(home, "missing.timer") });
  expect(status).toMatchObject({ ...KNOWN, installed: false });
  expect(formatStatusReport(status).lines).toContain(`  Instance:    ${HERE}`);
});

const OTHER = "http://127.0.0.1:20641";
const PAIR = `    <key>FLAIR_URL</key>\n    <string>${HERE}</string>\n`;
test.each([
  ["darwin", "the pair in a comment", (text: string) => text.replace(PAIR, `    <!--\n${PAIR}    -->\n`)],
  ["darwin", "a comment in the value", (text: string) => text.replace(HERE, `${HERE}<!-- -->`)],
  ["darwin", "a second address", (text: string) => text.replace(PAIR, PAIR + PAIR.replace(HERE, OTHER))],
  ["darwin", "a character written as a number", (text: string) => text.replace(HERE, "http://127.0.0.1&#58;19926")],
  ["darwin", "tabs in place of the spaces", (text: string) => text.replaceAll("    ", "\t\t")],
  ["darwin", "another first line", (text: string) => `\n${text}`],
  ["darwin", "the end is missing", (text: string) => text.replace("</plist>\n", "")],
  ["darwin", "text after the end", (text: string) => `${text}<!-- -->\n`],
  ["darwin", "two values for the home", (text: string) => text.replace("a &amp; b/.flair", "other/.flair")],
  ["darwin", "a tag in every value of the home", (text: string) => text.replaceAll("a &amp; b/.flair", "a &amp; b</string><string>/.flair").replaceAll("a &amp; b</string>\n", "a &amp; b</string><string></string>\n")],
  ["darwin", "another program", (text: string) => text.replace("/shim<", "/other<")],
  ["darwin", "the shim of another home", (text: string) => text.replace("a &amp; b/shim<", "other/shim<")],
  ["darwin", "CRLF", (text: string) => text.replaceAll("\n", "\r\n")],
  ["darwin", "an agent that `enable` refuses", (text: string) => text.replace("agent-a", "agent a")],
  ["linux", "a second address", (text: string) => text.replace(HERE, `${HERE}\nEnvironment=FLAIR_URL=${OTHER}`)],
  ["linux", "a later address", (text: string) => text.replace("\n[Install]", `Environment=FLAIR_URL=${OTHER}\n\n[Install]`)],
  ["linux", "a file of assignments", (text: string) => text.replace("Environment=", "EnvironmentFile=/unused\nEnvironment=")],
  ["linux", "a file of assignments in every value of the home", (text: string) => text.replaceAll("append:", "append:/unused\nEnvironmentFile=/unused\nStandardOutput=append:")],
  ["linux", "another address after a CR in every value of the home", (text: string) => text.replaceAll("append:", `append:/unused\rEnvironment=FLAIR_URL=${OTHER}\rStandardOutput=append:`)],
  ["linux", "another agent after a NUL in every value of the home", (text: string) => text.replaceAll("append:", "append:/unused\0Environment=FLAIR_AGENT_ID=agent-b\0StandardOutput=append:")],
  ["linux", "another address after a tab", (text: string) => text.replace(HERE, `${HERE}/\tFLAIR_URL=${OTHER}`)],
  ["linux", "another program", (text: string) => text.replace(/^ExecStart=.*$/m, "ExecStart=/bin/other")],
  ["linux", "another address before the program", (text: string) => text.replace("ExecStart=", `ExecStart=/usr/bin/env FLAIR_URL=${OTHER} `)],
  ["linux", "CRLF", (text: string) => text.replaceAll("\n", "\r\n")],
  ["linux", "two agents", (text: string) => text.replace("(agent-a)", "(agent-b)")],
  ["linux", "an agent that `enable` refuses", (text: string) => text.replaceAll("agent-a", "\"agent-a\"")],
  ["linux", "text before the start", (text: string) => `#${text}`],
  ["linux", "text after the end", (text: string) => `${text}[Service]\n`],
] as const)("%s: this edit makes the instance and agent unknown: %s", (plat, _what, change) => {
  enable(plat);
  expect(known(plat)).toEqual(KNOWN);
  const text = readFileSync(fileOf(plat), "utf8"), changed = change(text);
  expect(changed).not.toBe(text);
  writeFileSync(fileOf(plat), changed);
  expect(known(plat)).toEqual({});
});

test("the three reports of `enable` show the origin of the address, or that it is not shown", () => {
  const written = enable("linux");
  const reports: EnableResult[] = [
    { ...written, loadResult: { code: 1, stdout: "", stderr: "" } }, { ...written, loadResult: { code: 0, stdout: "", stderr: "" } },
    { ...written, loadResult: { code: 0, stdout: "", stderr: "" }, firstRunVerified: true },
  ];
  const headlines = reports.map((report) => {
    const lines = (flairUrl: string) => formatEnableReport(report, { hour: 3, minute: 0, agentId: "agent-a", flairUrl, lingerEnabled: null }).lines;
    expect(lines("http://user:secret@127.0.0.1:19926/secret?secret")).toEqual(lines(HERE));
    expect(lines(HERE)).toContain(`   Flair URL:   ${HERE}`);
    for (const address of ["user:secret@127.0.0.1:19926", "http://user:secret@"]) {
      expect(lines(address)).toContain("   Flair URL:   not shown: not a valid http or https address");
      expect(lines(address).join("\n")).not.toContain("secret");
    }
    return lines(HERE)[0];
  });
  expect(new Set(headlines).size).toBe(3);
});

test("control and format characters in the paths of the status report are escaped", () => {
  const { lines, ok } = formatStatusReport({
    platform: "linux", installed: false, missingUnit: "/a\x1b", active: null, activeReason: "b\u202e", schedulerPath: "/c\nd", shimPath: "/e\x07", shimExists: true,
  });
  expect(ok).toBe(false);
  expect(lines.slice(1, 5)).toEqual([
    "  Active:      unknown (b\\u{202e})", "  Installed:   no (missing: /a\\u{1b})", "  Scheduler:   /c\\u{0a}d", "  Shim:        /e\\u{07}",
  ]);
});
