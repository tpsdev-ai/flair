/**
 * scheduler-disable-3618.test.ts — `disable` and `status` of the two scheduled
 * drivers go by the service manager's own answer (flair#3618).
 *
 * SAFETY: every path is in a scratch directory, and a stand-in `launchctl` and
 * `systemctl` are first on PATH, with the repo's service-manager tripwire behind
 * them. No case reaches the host's service manager or ~/.flair, and the CLI
 * cases name a closed port, so none reaches a Flair on the machine.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import * as federation from "../../src/federation/scheduler.ts";
import * as rem from "../../src/rem/scheduler.ts";
import { interpretActiveResult } from "../../src/lib/scheduler-platform.ts";
import { purgeFlairInstall } from "../../src/lib/uninstall-purge.ts";
import { childOverranDeadline, cliLeg } from "../helpers/child-deadline.ts";
import { installServiceManagerTripwire } from "../helpers/fake-launchctl.ts";
import { tempDir } from "../helpers/temp-dir.ts";

const CLI_SOURCE = join(import.meta.dir, "..", "..", "src", "cli.ts");
const CHILD_DEADLINE_MS = 30_000;
const UID = process.getuid?.() ?? "";
const HOST = process.platform === "darwin" ? "darwin" : "linux";
const NO_BUS = "Failed to connect to bus: No medium found";
/** Port 1 on loopback: nothing listens there. */
const CLOSED = "http://127.0.0.1:1";

type Platform = "darwin" | "linux";
/** How the stand-in answers "is the driver active?": by its state, or in one of these ways. */
type Answer = "state" | "no-bus" | "no-domain" | "other-word" | "hangs";

const q = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

interface Manager {
  dir: string;
  calls(): string[];
  /** The driver is loaded, or not. */
  load(loaded: boolean): void;
  loaded(): boolean;
  /** The stop commands exit 0 and unload, or (the default) exit 5 and change nothing. */
  stops(works: boolean): void;
  answers(answer: Answer): void;
  /** What `loginctl` says about lingering; "no" by default. */
  lingers(value: "yes" | "no"): void;
}

/** A `launchctl` and a `systemctl` that share one driver state and log every call. */
function standIn(root: string): Manager {
  const dir = join(root, "service-manager");
  mkdirSync(dir, { recursive: true });
  const log = join(dir, "calls.log");
  const state = join(dir, "loaded");
  const works = join(dir, "stop-works");
  const answer = join(dir, "answer");
  writeFileSync(log, "");
  writeFileSync(answer, "state");
  const script = (name: string, stop: string, ask: string, yes: string, no: string) => [
    "#!/bin/sh",
    `printf '%s %s\\n' ${name} "$*" >> ${q(log)} || exit 1`,
    `case " $* " in`,
    `  ${stop})`,
    `    if [ -e ${q(works)} ]; then /bin/rm -f ${q(state)}; exit 0; fi`,
    `    printf 'stand-in: refused to stop\\n' >&2; exit 5;;`,
    `  ${ask})`,
    `    read -r answer < ${q(answer)}`,
    `    case "$answer" in`,
    `      no-bus) printf '%s\\n' ${q(NO_BUS)} >&2; exit 1;;`,
    `      no-domain) printf 'Bad request.\\nCould not find domain for user gui: 0\\n' >&2; exit 112;;`,
    `      other-word) printf 'deactivating\\n'; exit 3;;`,
    `      hangs) exec /bin/sleep 30;;`,
    "    esac",
    `    if [ -e ${q(state)} ]; then ${yes}; fi`,
    `    ${no};;`,
    "esac",
    "exit 0",
    "",
  ].join("\n");
  writeFileSync(join(dir, "launchctl"), script("launchctl", `*" bootout "*`, `*" print "*`,
    "printf 'state = waiting\\n'; exit 0", "printf 'Bad request.\\nCould not find service in domain\\n' >&2; exit 113"));
  writeFileSync(join(dir, "systemctl"), script("systemctl", `*" disable "*|*" stop "*`, `*" is-active "*`,
    "printf 'active\\n'; exit 0", "printf 'inactive\\n'; exit 3"));
  const lingers = (value: "yes" | "no") => writeFileSync(join(dir, "loginctl"), `#!/bin/sh\necho Linger=${value}\n`);
  lingers("no");
  for (const name of ["launchctl", "systemctl", "loginctl"]) chmodSync(join(dir, name), 0o755);
  const flag = (path: string, on: boolean) => { if (on) writeFileSync(path, ""); else rmSync(path, { force: true }); };
  return {
    dir,
    calls: () => readFileSync(log, "utf8").split("\n").filter(Boolean),
    load: (loaded) => flag(state, loaded),
    loaded: () => existsSync(state),
    stops: (ok) => flag(works, ok),
    answers: (value) => writeFileSync(answer, `${value}\n`),
    lingers,
  };
}

interface Driver {
  name: string;
  module: typeof federation | typeof rem;
  title: string;
  disable: string;
  label: string;
  timer: string;
  shim: string;
}

const DRIVERS: Driver[] = [
  { name: "federation sync", module: federation, title: "Federation sync driver", disable: "flair federation sync disable", label: federation.LAUNCHD_LABEL, timer: federation.SYSTEMD_TIMER_UNIT, shim: "flair-federation-sync" },
  { name: "REM nightly", module: rem, title: "REM nightly scheduler", disable: "flair rem nightly disable", label: rem.LAUNCHD_LABEL, timer: rem.SYSTEMD_TIMER_UNIT, shim: "flair-rem-nightly" },
];

/** The paths of one driver under `home`, where the CLI looks for them too. */
function paths(home: string, driver: Driver) {
  const units = join(home, ".config", "systemd", "user");
  return {
    shim: join(home, ".flair", "bin", driver.shim),
    plist: join(home, "Library", "LaunchAgents", `${driver.label}.plist`),
    timer: join(units, driver.timer),
    service: join(units, driver.timer.replace(".timer", ".service")),
  };
}

function put(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "placeholder\n");
}

const realPath = process.env.PATH;
afterEach(() => { process.env.PATH = realPath; });

/** One driver on one platform in a scratch home, asked through the module. */
function scene(driver: Driver, platform: Platform) {
  const home = tempDir("flair-driver-3618-");
  const p = paths(home, driver);
  const units = platform === "darwin" ? [p.plist] : [p.timer, p.service];
  const manager = standIn(home);
  const guard = installServiceManagerTripwire();
  const path = `${manager.dir}:${guard.dir}:${realPath}`;
  const empty = join(home, "empty-bin");
  mkdirSync(empty);
  process.env.PATH = path;
  const opts = {
    platformOverride: platform,
    shimPathOverride: p.shim,
    launchdPlistOverride: p.plist,
    systemdTimerOverride: p.timer,
    systemdServiceOverride: p.service,
  };
  const module = driver.module as typeof federation;
  return {
    units,
    shim: p.shim,
    manager,
    guard,
    install() { for (const path of [...units, p.shim]) put(path); },
    /** Whether `launchctl` and `systemctl` are on PATH. */
    managerOnPath(there: boolean) { process.env.PATH = there ? path : empty; },
    disable: (removeShim = false) => module.disableScheduler({ ...opts, removeShim }),
    report: (r: ReturnType<typeof federation.disableScheduler>) => {
      const { lines, ok } = module.formatDisableReport(r);
      return { text: lines.join("\n"), ok };
    },
    status: (more: { onlyIfInstalled?: boolean } = {}) => module.schedulerStatus({ ...opts, ...more }),
    stop: platform === "darwin"
      ? `launchctl bootout gui/${UID}/${driver.label}`
      : `systemctl --user stop ${driver.timer}`,
    check: platform === "darwin"
      ? `launchctl print gui/${UID}/${driver.label}`
      : `systemctl --user is-active ${driver.timer}`,
  };
}

for (const driver of DRIVERS) {
  for (const platform of ["darwin", "linux"] as const) {
    describe(`${driver.name} on ${platform}`, () => {
      it("keeps every file while the driver is still loaded, and removes them once it is stopped", () => {
        const s = scene(driver, platform);
        s.install();
        s.manager.load(true);

        const refused = s.disable(true);
        expect(refused.removed).toEqual([]);
        for (const path of [...s.units, s.shim]) expect(existsSync(path), path).toBe(true);
        const { text, ok } = s.report(refused);
        expect(ok).toBe(false);
        expect(text).toContain(`${driver.title} NOT disabled (${platform}): it is still loaded`);
        expect(text).not.toContain("✅");
        expect(text).toContain("stand-in: refused to stop");
        expect(text).not.toContain("another Flair installation");
        for (const path of [...s.units, s.shim]) expect(text).toContain(path);
        expect(text).toContain(`Stop it:     ${s.stop}`);
        expect(text).toContain(`\`${driver.disable}\``);
        expect(s.status()).toMatchObject({ installed: true, active: true });

        s.manager.load(false); // the operator stopped it with the printed command
        const done = s.disable(true);
        expect(done.removed.sort()).toEqual([...s.units, s.shim].sort());
        for (const path of [...s.units, s.shim]) expect(existsSync(path), path).toBe(false);
        expect(s.report(done).ok).toBe(true);
        expect(s.status()).toMatchObject({ installed: false, active: false });
        s.guard.assertClear();
      });

      it("removes the files when the stop command fails and the driver is not active", () => {
        const s = scene(driver, platform);
        s.install();
        const r = s.disable();
        expect(r.removed.sort()).toEqual([...s.units].sort());
        const { text, ok } = s.report(r);
        expect(ok).toBe(true);
        expect(text).toContain(`✅ ${driver.title} disabled (${platform})`);
        expect(text).toContain("→ code 5; the driver was not active");
        expect(s.manager.calls()).toContain(s.check);
      });

      it("trusts a stop command that succeeds, and asks nothing", () => {
        const s = scene(driver, platform);
        s.install();
        s.manager.load(true);
        s.manager.stops(true);
        const r = s.disable();
        expect(r.removed.sort()).toEqual([...s.units].sort());
        expect(s.report(r).ok).toBe(true);
        expect(s.report(r).text).not.toContain("Unload:");
        expect(s.manager.loaded()).toBe(false);
        expect(s.manager.calls()).not.toContain(s.check);
      });

      const unreadable: Array<[string, Answer | "missing", string]> = [
        ["no user bus", "no-bus", NO_BUS],
        platform === "darwin"
          ? ["another launchctl error", "no-domain", "Could not find domain"]
          : ["a unit state in between", "other-word", "deactivating"],
        ["no service manager", "missing", "is missing, or gave no answer"],
      ];
      for (const [why, answer, reason] of unreadable) {
        it(`keeps the files when the answer cannot be read: ${why}`, () => {
          const s = scene(driver, platform);
          s.install();
          if (answer === "missing") s.managerOnPath(false); else s.manager.answers(answer);
          const r = s.disable(true);
          expect(r.removed).toEqual([]);
          for (const path of [...s.units, s.shim]) expect(existsSync(path), path).toBe(true);
          const { text, ok } = s.report(r);
          expect(ok).toBe(false);
          expect(text).toContain(`${driver.title} NOT disabled (${platform}): it may still run`);
          for (const part of [s.check, reason, s.stop]) expect(text).toContain(part);
          const status = s.status();
          expect(status).toMatchObject({ installed: true, active: null });
          expect(status.activeReason).toContain(reason);
        });
      }

      it("shows a driver that is active without its files, and says first who can own it", () => {
        const s = scene(driver, platform);
        s.manager.load(true);
        expect(s.status()).toMatchObject({ installed: false, active: true });
        const { text, ok } = s.report(s.disable());
        expect(ok).toBe(false);
        expect(text).toContain("it is still loaded");
        expect(text).not.toContain("was not installed");
        const owner = text.indexOf("If another Flair installation owns the driver, leave it running.");
        expect(owner).toBeGreaterThan(0);
        expect(text.indexOf(s.stop)).toBeGreaterThan(owner);
        // Nothing was asked of the service manager but the state.
        expect(s.manager.loaded()).toBe(true);
        expect(s.manager.calls().filter((c) => c !== s.check)).toEqual([]);
      });

      it("whatever is on disk, following the report of disable ends in exit 0", () => {
        const s = scene(driver, platform);
        const some = platform === "darwin" ? [] : s.units.map((unit) => [unit]);
        for (const units of [[], ...some, s.units]) for (const shim of [[], [s.shim]]) for (const removeShim of [false, true]) {
          for (const answer of ["loaded", "no-bus", "missing"] as const) {
            const files = [...units, ...shim];
            const state = JSON.stringify({ files, removeShim, answer });
            files.forEach(put);
            s.manager.load(answer === "loaded");
            s.manager.answers(answer === "no-bus" ? "no-bus" : "state");
            s.managerOnPath(answer !== "missing");
            const { text, ok } = s.report(s.disable(removeShim));
            if (answer !== "loaded" && files.length === 0) {
              // No driver was ever installed here: a container, CI.
              expect({ text, ok }, state).toEqual({ text: `(${driver.title} was not installed on ${platform})`, ok: true });
            } else {
              expect(ok, state).toBe(false);
              expect(text.split("\n").filter((line) => line.startsWith("     /")).map((line) => line.trim()), state).toEqual(files);
              expect(text.includes("delete the kept files by hand"), state).toBe(answer !== "loaded");
              expect(s.status().active, state).toBe(answer === "loaded" ? true : null);
              if (answer === "loaded") s.manager.load(false); // the printed stop command
              else for (const path of files) rmSync(path);
              expect(s.report(s.disable(removeShim)).ok, state).toBe(true);
            }
            expect(s.status(), state).toMatchObject({ installed: false, active: false });
            rmSync(s.shim, { force: true });
          }
        }
        s.guard.assertClear();
      }, 30_000);

      it("onlyIfInstalled asks nothing without the scheduler files, and asks with them", () => {
        const s = scene(driver, platform);
        s.manager.load(true);
        put(s.shim);
        expect(s.status({ onlyIfInstalled: true })).toMatchObject({ installed: false, active: false });
        expect(s.manager.calls()).toEqual([]);
        s.install();
        expect(s.status({ onlyIfInstalled: true })).toMatchObject({ installed: true, active: true });
        s.manager.answers("no-bus");
        expect(s.status({ onlyIfInstalled: true })).toMatchObject({ installed: true, active: null });
      });
    });
  }
}

for (const [lingers, advice, other] of [
  ["no", "loginctl enable-linger <user>", "export XDG_RUNTIME_DIR="],
  ["yes", "export XDG_RUNTIME_DIR=", "loginctl enable-linger <user>"],
] as const) {
  it(`without a user bus and with Linger=${lingers}, the report says \`${advice}\` (flair#1107)`, () => {
    const s = scene(DRIVERS[0], "linux");
    s.install();
    s.manager.answers("no-bus");
    s.manager.lingers(lingers);
    const saved = { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS };
    delete process.env.XDG_RUNTIME_DIR;
    delete process.env.DBUS_SESSION_BUS_ADDRESS;
    try {
      const { text } = s.report(s.disable());
      expect(text).toContain(advice);
      expect(text).not.toContain(other);
    } finally {
      for (const [key, value] of Object.entries(saved)) if (value !== undefined) process.env[key] = value;
    }
  });
}

it("an answer that does not come in time is not an answer", () => {
  const s = scene(DRIVERS[0], "linux");
  s.install();
  s.manager.answers("hangs");
  const r = s.disable();
  expect(r.removed).toEqual([]);
  expect(s.report(r).text).toContain("it may still run");
}, 20_000);

it("uninstall --purge removes the files of a driver that could not be stopped", () => {
  const home = tempDir("flair-driver-3618-");
  const manager = standIn(home);
  const guard = installServiceManagerTripwire();
  process.env.PATH = `${manager.dir}:${guard.dir}:${realPath}`;
  manager.load(true);
  const files = DRIVERS.flatMap((driver) => Object.values(paths(home, driver)));
  for (const file of files) put(file);
  purgeFlairInstall({ homeDir: home, omitNpmLeftover: true });
  for (const file of files) expect(existsSync(file), file).toBe(false);
  expect(manager.calls().length).toBeGreaterThan(0);
  guard.assertClear();
});

it.each([
  ["linux", 0, "active\n", "", true],
  ["linux", 3, "activating\n", "", true],
  ["linux", 3, "inactive\n", "", false],
  ["linux", 3, "failed\n", "", false],
  ...["deactivating", "reloading", "refreshing", "maintenance", "unknown"].map((word) => ["linux", 3, `${word}\n`, "", null] as const),
  ["linux", 1, "", `${NO_BUS}\n`, null],
  ["linux", null, "inactive\n", "", null], // did not exit: no answer, whatever it printed
  ["darwin", 0, "state = waiting\n", "", true],
  ["darwin", 113, "", "Bad request.\nCould not find service \"x\" in domain for user gui: 501\n", false],
  ["darwin", 112, "", "Bad request.\nCould not find domain for user gui: 99999\n", null],
  ["darwin", 1, "", "", null],
  ["darwin", null, "", "Could not find service", null],
] as const)("interpretActiveResult(%p, %p, %p, %p) is %p", (platform, code, stdout, stderr, active) => {
  expect(interpretActiveResult(platform, code, stdout, stderr)).toBe(active);
});

it("the health endpoint's question reads a missing user bus as unknown too", async () => {
  const s = scene(DRIVERS[1], HOST);
  s.manager.answers("no-bus");
  expect(await rem.queryActiveStateAsync(HOST)).toBeNull();
  expect(s.manager.calls()).toEqual([s.check]);
});

describe("the reports of status", () => {
  const now = Date.parse("2026-12-25T12:00:00Z");
  const status = { platform: "linux" as const, installed: false, schedulerPath: "/x/driver.timer", shimPath: "/x/shim", shimExists: true, intervalSeconds: null };
  const assess = (active: boolean | null, more: object = {}) =>
    federation.assessDriver({ installed: false, active, intervalSeconds: null, lastSyncAt: null, now, ...more });

  it("federation: a driver without its files is active, and disable is the next step", () => {
    const a = assess(true);
    expect(a).toMatchObject({ verdict: "driver-without-files", driverActive: true, remedy: "flair federation sync disable" });
    const { lines, ok } = federation.formatStatusReport({ ...status, active: true }, a);
    expect(ok).toBe(false);
    for (const part of ["Active:      yes", "active, but its files are missing", "another Flair installation can own it"]) {
      expect(lines.join("\n")).toContain(part);
    }
    expect(assess(true, { contactUnknown: true }).headline).toContain("active, but its files are missing");
  });

  it("federation: no files and no readable answer is unknown, with the reason, and not NONE", () => {
    for (const lastSyncAt of [null, "2026-12-25T11:59:00Z"]) {
      const a = assess(null, { lastSyncAt });
      expect(a).toMatchObject({ verdict: "unknown", driverActive: false });
      const text = federation.formatStatusReport({ ...status, active: null, activeReason: NO_BUS }, a).lines.join("\n");
      expect(text).toContain(`Active:      unknown (${NO_BUS})`);
      expect(text).not.toContain("NONE");
    }
    expect(assess(null, { contactUnknown: true }).headline).toContain("not installed, state unknown");
  });

  it("REM: a job without its files, and one that cannot be asked", () => {
    for (const [active, activeReason, parts] of [
      [true, undefined, ["Active:      yes", "another Flair installation can own it"]],
      [null, NO_BUS, [`Active:      unknown (${NO_BUS})`, "may still run"]],
    ] as const) {
      const { lines, ok } = rem.formatStatusReport({ ...status, active, activeReason });
      expect(ok).toBe(false);
      for (const part of [...parts, "Run: flair rem nightly disable"]) expect(lines.join("\n")).toContain(part);
    }
  });
});

describe("through the CLI", () => {
  /** A scratch home with the stand-in on PATH, and the CLI run in it. */
  function machine() {
    const home = tempDir("flair-driver-cli-3618-");
    const manager = standIn(home);
    const guard = installServiceManagerTripwire();
    const cli = async (args: string[], more: Record<string, string> = {}) => {
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(FLAIR_|HARPER_|HDB_|FABRIC_)/.test(key)));
      const started = Date.now();
      const child = Bun.spawn([process.execPath, CLI_SOURCE, ...args], {
        cwd: home, stdin: "ignore", stdout: "pipe", stderr: "pipe",
        env: { ...env, HOME: home, USERPROFILE: home, PATH: `${manager.dir}:${guard.dir}:${realPath}`, FLAIR_URL: CLOSED, NO_COLOR: "1", ...more },
        // Literal so the spawn-budget gate sees a deadline (flair#1807).
        timeout: 30_000,
      });
      const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      if (child.signalCode !== null) {
        throw new Error(childOverranDeadline("flair CLI", cliLeg(args), CHILD_DEADLINE_MS, { status: child.exitCode, signal: child.signalCode, stdout, stderr, elapsedMs: Date.now() - started }));
      }
      guard.assertClear();
      return { code: child.exitCode, stdout, text: stdout + stderr };
    };
    return { home, manager, cli };
  }

  for (const driver of DRIVERS) {
    const verb = driver.disable.split(" ").slice(1, -1);
    it(`${driver.disable} exits 1 while the driver is loaded, status shows it, and a later disable exits 0`, async () => {
      const { home, manager, cli } = machine();
      const p = paths(home, driver);
      const units = HOST === "darwin" ? [p.plist] : [p.timer, p.service];
      for (const file of [...units, p.shim]) put(file);
      manager.load(true);

      const refused = await cli([...verb, "disable"]);
      expect(refused.code, refused.text).toBe(1);
      expect(refused.text).toContain("NOT disabled");
      for (const file of units) expect(existsSync(file)).toBe(true);
      const status = await cli([...verb, "status"], { FLAIR_OUTPUT: "human" });
      expect(status.text).toContain("Active:      yes");
      expect(status.code, status.text).toBe(0);

      manager.load(false);
      const done = await cli([...verb, "disable"]);
      expect(done.code, done.text).toBe(0);
      expect(done.text).toContain(`✅ ${driver.title} disabled`);
      for (const file of units) expect(existsSync(file)).toBe(false);

      manager.load(true); // for example by another installation: status shows it without a scheduler file here
      const other = await cli([...verb, "status"], { FLAIR_OUTPUT: "human" });
      for (const part of ["Active:      yes", "Installed:   no"]) expect(other.text).toContain(part);
    }, 150_000);
  }

  it("flair federation status and sync status show a driver that is active without its files, also without peers", async () => {
    const server = createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(req.url?.startsWith("/FederationInstance") ? { id: "flair_test", publicKey: "x", role: "spoke", status: "active" } : { peers: [] }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    try {
      const { manager, cli } = machine();
      const target = ["--target", `http://127.0.0.1:${(server.address() as AddressInfo).port}`];
      const human = { FLAIR_OUTPUT: "human" };
      expect((await cli(["federation", "status", ...target], human)).text).not.toContain("Sync driver");
      manager.load(true);
      expect((await cli(["federation", "status", ...target], human)).text).toContain("Sync driver: active, but its files are missing");
      const status = JSON.parse((await cli(["federation", "status", "--json", ...target])).stdout);
      expect(status).toMatchObject({ driver: { installed: false, active: true }, driverAssessment: { verdict: "driver-without-files" } });
      const sync = JSON.parse((await cli(["federation", "sync", "status", "--json", ...target])).stdout);
      expect(sync).toMatchObject({ driver: { installed: false, active: true }, assessment: { verdict: "driver-without-files" } });
    } finally {
      server.close();
    }
  }, 150_000);

  it("flair doctor asks about an installed driver only, and warns when there is no answer", async () => {
    const { home, manager, cli } = machine();
    const asked = () => manager.calls().filter((call) => DRIVERS.some((d) => call.includes(d.label) || call.includes(d.timer)));
    manager.load(true);
    const none = await cli(["doctor", "--port", "1"]);
    expect(none.text).toContain("REM nightly driver: not enabled");
    expect(asked()).toEqual([]);
    const p = paths(home, DRIVERS[1]);
    for (const file of HOST === "darwin" ? [p.plist] : [p.timer, p.service]) put(file);
    manager.answers("no-bus");
    const unread = await cli(["doctor", "--port", "1"]);
    expect(unread.text).toContain("REM nightly driver: UNVERIFIED");
    expect(asked()).toHaveLength(1);
  }, 90_000);
});
