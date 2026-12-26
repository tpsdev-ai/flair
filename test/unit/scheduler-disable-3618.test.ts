/**
 * scheduler-disable-3618.test.ts — `disable` and `status` of the two scheduled
 * drivers go by the service manager's own answer (flair#3618).
 *
 * SAFETY: every path of a driver is in a scratch directory, and a stand-in
 * `launchctl` and `systemctl` are first on PATH, with the repo's service-manager
 * tripwire behind them. No case reaches the host's service manager or ~/.flair,
 * and the CLI cases name port 1 or a local stub server, never a Flair.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import * as federation from "../../src/federation/scheduler.ts";
import * as rem from "../../src/rem/scheduler.ts";
import { shellQuotePath } from "../../src/lib/key-dir.ts";
import { interpretActiveResult, spawnReport } from "../../src/lib/scheduler-platform.ts";
import { purgeFlairInstall } from "../../src/lib/uninstall-purge.ts";
import { childOverranDeadline, cliLeg } from "../helpers/child-deadline.ts";
import { installServiceManagerTripwire } from "../helpers/fake-launchctl.ts";
import { tempDir } from "../helpers/temp-dir.ts";

const CLI_SOURCE = join(import.meta.dir, "..", "..", "src", "cli.ts");
const CHILD_DEADLINE_MS = 30_000;
const UID = process.getuid?.() ?? "";
const HOST = process.platform === "darwin" ? "darwin" : "linux";
const NO_BUS = "Failed to connect to bus: No medium found";
const BY_HAND = "If this machine has no service manager at all (a container, CI), nothing runs the driver: then delete the kept files by hand.";
const LOG_IN = "Log in directly as this user, not through su or sudo";
/** The advice after which the modeled service manager answers. */
const ANSWERS_AGAIN = /export XDG_RUNTIME_DIR=|Log in there and run `[^`]*` again in Terminal, without sudo|Log in directly as this user/;
/** Port 1 on loopback, where no Flair listens. */
const CLOSED = "http://127.0.0.1:1";

type Platform = "darwin" | "linux";
/** How the stand-in answers "is the driver active?": by its state, or in one of these ways ("no-domain": an error that the CLI does not know on Linux). */
type Answer = "state" | "no-bus" | "no-bus-257" | "no-domain" | "other-word" | "hangs" | `removes ${string}`;
/** What `loginctl` says about lingering. "unknown": it gives no answer, as in a container. */
type Linger = "yes" | "no" | "unknown";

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
  /** "no" by default. */
  lingers(value: Linger): void;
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
  // Per driver: the number of arguments and the arguments, joined with "|". Another text is refused: the code should not send it.
  const each = (args: (d: Driver) => string[]) => DRIVERS.map((d) => q([args(d).length, ...args(d)].join("|"))).join("|");
  const script = (name: string, stop: string, ask: string, yes: string, no: string) => [
    "#!/bin/sh",
    `printf '%s %s\\n' ${name} "$*" >> ${q(log)} || exit 1`,
    `given=$#; for arg in "$@"; do given="$given|$arg"; done`,
    `case "$given" in`,
    `  ${stop})`,
    `    if [ -e ${q(works)} ]; then /bin/rm -f ${q(state)}; exit 0; fi`,
    `    printf 'stand-in: refused to stop\\n' >&2; exit 5;;`,
    `  ${ask})`,
    `    read -r answer < ${q(answer)}`,
    `    case "$answer" in`,
    `      no-bus) printf '%s\\n' ${q(NO_BUS)} >&2; exit 1;;`,
    `      no-bus-257) printf '%s\\n' 'Failed to connect to user scope bus via local transport: No medium found' >&2; exit 1;;`,
    `      no-domain) printf 'Bad request.\\nCould not find domain for user gui: 0\\n' >&2; exit 112;;`,
    `      other-word) printf 'deactivating\\n'; exit 3;;`,
    `      hangs) exec /bin/sleep 30;;`,
    `      'removes '*) /bin/rm -f "\${answer#removes }";;`,
    "    esac",
    `    if [ -e ${q(state)} ]; then ${yes}; fi`,
    `    ${no};;`,
    ...(name === "systemctl" ? ["  '2|--user|daemon-reload') exit 0;;"] : []),
    "esac",
    `printf 'stand-in: unexpected arguments: %s\\n' "$*" >&2; exit 64`,
    "",
  ].join("\n");
  writeFileSync(join(dir, "launchctl"), script("launchctl",
    each((d) => ["bootout", `gui/${UID}`, paths(root, d).plist]), each((d) => ["print", `gui/${UID}/${d.label}`]),
    "printf 'state = waiting\\n'; exit 0", "printf 'Bad request.\\nCould not find service in domain\\n' >&2; exit 113"));
  writeFileSync(join(dir, "systemctl"), script("systemctl",
    each((d) => ["--user", "disable", "--now", d.timer]), each((d) => ["--user", "is-active", d.timer]),
    "printf 'active\\n'; exit 0", "printf 'inactive\\n'; exit 3"));
  const lingers = (value: Linger) =>
    writeFileSync(join(dir, "loginctl"), `#!/bin/sh\n${value === "unknown" ? "exit 1" : `echo Linger=${value}`}\n`);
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
const BUS_ENV = ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"];
const realEnv = ["PATH", ...BUS_ENV].map((key) => [key, process.env[key]] as const);
afterEach(() => {
  for (const [key, value] of realEnv) if (value === undefined) delete process.env[key]; else process.env[key] = value;
});

/** One driver on one platform in a scratch home and in a session without a user bus, asked through the module. */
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
  for (const key of BUS_ENV) delete process.env[key];
  let linger: Linger = "no";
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
    /** Whether `launchctl`, `systemctl` and `loginctl` are on PATH. */
    managerOnPath(there: boolean) { process.env.PATH = there ? path : empty; },
    lingers(value: Linger) { linger = value; manager.lingers(value); },
    disable: (removeShim = false) => module.disableScheduler({ ...opts, removeShim }),
    report: (r: ReturnType<typeof federation.disableScheduler>) => {
      // Without an answer from loginctl the probe looks for a stamp file of the host, so "unknown" is passed in.
      const { lines, ok } = module.formatDisableReport(r, linger === "unknown" || process.env.PATH === empty ? { probeLinger: () => ({ yes: true, no: false, unknown: null })[linger] } : {});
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
        expect(text).toContain(`\`${driver.disable} --remove-shim\` again`);
        expect(s.status()).toMatchObject({ installed: true, active: true });

        s.manager.load(false); // it was stopped by hand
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

      it("shows a driver that is active without its scheduler files, and says first who can own it", () => {
        const s = scene(driver, platform);
        s.manager.load(true);
        s.manager.stops(true); // it would stop, so a stop that nobody asked for shows
        put(s.shim);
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

      it("whatever is on disk, the report of disable leads to exit 0 in the model", () => {
        const s = scene(driver, platform);
        const some = platform === "darwin" ? [] : s.units.map((unit) => [unit]);
        const answers: Array<[Answer | "missing", Linger]> = [
          ["state", "no"], ["no-bus", "yes"], ["no-bus", "no"], ["no-bus", "unknown"], ["other-word", "no"], ["no-domain", "no"], ["no-domain", "unknown"], ["missing", "unknown"],
          ["missing", "yes"], ["missing", "no"], ["no-bus-257", "yes"], ["no-bus-257", "no"], ["no-bus-257", "unknown"],
        ];
        for (const units of [[], ...some, s.units]) for (const shim of [[], [s.shim]]) for (const removeShim of [false, true]) {
          for (const [answer, linger] of answers) {
            const files = [...units, ...shim];
            const state = JSON.stringify({ files, removeShim, answer, linger });
            files.forEach(put);
            s.manager.load(true);
            s.manager.answers(answer === "missing" ? "state" : answer);
            s.managerOnPath(answer !== "missing");
            s.lingers(linger);
            const first = s.report(s.disable(removeShim));
            // No answer and no file: that counts as "not installed" (a container, CI).
            expect(first.ok, state).toBe(answer !== "state" && files.length === 0);
            if (first.ok) {
              expect(first.text, state).toBe(`(${driver.title} was not installed on ${platform})`);
            } else {
              expect(first.text.split("\n").filter((line) => /^     ['/]/.test(line)).map((line) => line.trim()), state).toEqual(files.map(shellQuotePath));
              expect(s.status().active, state).toBe(answer === "state" ? true : null);
            }
            // launchctl answered, or systemctl printed a state, or systemctl exists and loginctl knows this user: the report takes that for a service manager.
            const answered = platform === "darwin" || answer === "state" || answer === "other-word";
            const seen = answer !== "missing" && (answered || linger !== "unknown");
            expect(first.text.includes(BY_HAND), state).toBe(!first.ok && !seen);
            if (platform === "linux" && !first.ok && answer.startsWith("no-bus")) expect(first.text, state).toContain(linger === "yes" ? "export XDG_RUNTIME_DIR=" : LOG_IN);
            expect(first.text, state).not.toContain("loginctl enable-linger <user>"); // no setting is changed to switch something off
            if (answer === "missing") expect(first.text, state).not.toMatch(ANSWERS_AGAIN);
            if (platform === "linux" && answer === "other-word") expect(first.text, state).not.toMatch(ANSWERS_AGAIN); // it did answer
            if (platform === "linux" && !first.ok && answer === "no-domain" && linger === "unknown") { // an error that the CLI does not know: no specific advice for restoring manager access
              expect(first.text, state).toContain("Could not find domain");
              expect(first.text, state).not.toMatch(ANSWERS_AGAIN);
            }
            let { text, ok } = first;
            let byHand = false;
            for (let step = 0; step < 2 && !ok; step++) {
              byHand ||= text.includes(BY_HAND);
              if (text.includes(BY_HAND)) for (const path of files) rmSync(path);
              else if (ANSWERS_AGAIN.test(text)) s.manager.answers("state");
              else {
                expect(text, state).toContain(`Stop it:     ${s.stop}`);
                s.manager.load(false);
                // The model: a unit that was in between is inactive then. Nothing else changes how the service manager answers.
                if (answer === "other-word") s.manager.answers("state");
              }
              const retry = /`(flair [^`]* disable[^`]*)`/.exec(text)?.[1];
              expect(retry, `${state}\n${text}`).toBe(driver.disable + (removeShim ? " --remove-shim" : ""));
              ({ text, ok } = s.report(s.disable(retry?.endsWith(" --remove-shim"))));
            }
            expect(ok, `${state}\n${text}`).toBe(true);
            expect(s.status(), state).toMatchObject({ installed: false, active: false });
            if (shim.length > 0 && !byHand) expect(existsSync(s.shim), state).toBe(!removeShim);
            for (const path of [...s.units, s.shim]) rmSync(path, { force: true });
          }
        }
        s.guard.assertClear();
      }, 60_000);

      it("removes nothing that appears while the service manager is asked, when no file was there before", () => {
        const s = scene(driver, platform);
        const files = [...s.units, s.shim];
        for (const name of ["launchctl", "systemctl"]) {
          const appear = files.map((path) => `/bin/mkdir -p ${q(dirname(path))}; : > ${q(path)}`).join("\n");
          writeFileSync(join(s.manager.dir, name), `#!/bin/sh\n${appear}\necho ${q(NO_BUS)} >&2\nexit 1\n`);
        }
        expect(s.disable(true).removed).toEqual([]);
        for (const path of files) expect(existsSync(path), path).toBe(true);
      });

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

it.each([
  ["no", LOG_IN, "export XDG_RUNTIME_DIR=", false],
  ["yes", "export XDG_RUNTIME_DIR=", LOG_IN, false],
  ["unknown", LOG_IN, "export XDG_RUNTIME_DIR=", true],
] as const)("without a user bus and with Linger=%s, the report says `%s`, not `%s`; delete by hand: %p (flair#1107)", (linger, advice, other, byHand) => {
  const s = scene(DRIVERS[0], "linux");
  s.install();
  s.manager.answers("no-bus");
  s.lingers(linger);
  const { text } = s.report(s.disable());
  expect(text).toContain(advice);
  expect(text).not.toContain(other);
  expect(text.includes("by hand")).toBe(byHand);
  expect(text.includes(BY_HAND)).toBe(byHand);
});

it("what a caller passes in about the session wins over the probe and the environment", () => {
  for (const driver of DRIVERS) {
    const s = scene(driver, "linux"); // its loginctl says "no", and its environment has no user bus
    s.install();
    s.manager.answers("no-bus");
    const refused = s.disable();
    const report = (session: Parameters<typeof federation.formatDisableReport>[1]) =>
      (driver.module as typeof federation).formatDisableReport(refused, session).lines.join("\n");
    expect(report({ probeLinger: () => true })).toContain("export XDG_RUNTIME_DIR=");
    expect(report({ lingerEnabled: true, probeLinger: () => false })).toContain("export XDG_RUNTIME_DIR=");
    expect(report({ lingerEnabled: true, env: { XDG_RUNTIME_DIR: "/run/user/1", DBUS_SESSION_BUS_ADDRESS: "x" } })).toContain("Check that `$XDG_RUNTIME_DIR/bus` exists");
  }
});

it("a home with a space: the Unload line quotes the path of the plist", () => {
  const command = ["launchctl", "bootout", "gui/501", "/Users/a b/Library/LaunchAgents/x.plist"];
  const r = { platform: "darwin" as const, removed: ["x"], unloadCommand: command, unloadResult: { code: 5, stdout: "", stderr: "" } };
  for (const { module } of DRIVERS) {
    expect(module.formatDisableReport(r).lines.join("\n")).toContain("Unload:      launchctl bootout gui/501 '/Users/a b/Library/LaunchAgents/x.plist' → code 5");
  }
});

it("a stop command without a usable exit code is reported as that (flair#3629)", () => {
  const r = { platform: "linux" as const, removed: ["x"], unloadCommand: ["systemctl", "--user", "disable", "--now", "x.timer"], unloadResult: { code: null, stdout: "", stderr: "" } };
  for (const { module } of DRIVERS) {
    expect(module.formatDisableReport(r).lines.join("\n")).toContain("disable --now x.timer → no usable exit code");
  }
});

it("the list of kept files quotes a path for the shell where it needs it (flair#3629)", () => {
  const stillRunning = { active: true as const, checkCommand: ["print"], stopCommand: ["bootout"], kept: ["/Users/a b/x.plist", "/Users/a/shim"], removeShim: false };
  const r = { platform: "darwin" as const, removed: [], unloadCommand: ["bootout"], stillRunning };
  for (const { module } of DRIVERS) {
    expect(module.formatDisableReport(r).lines.join("\n")).toContain("   Kept:\n     '/Users/a b/x.plist'\n     /Users/a/shim\n");
    expect(module.formatDisableReport({ ...r, stillRunning: { ...stillRunning, kept: [] } }).lines.join("\n")).not.toContain("Kept:");
  }
});

it("status names the Linux unit file that is missing when the other one is there (flair#3629)", () => {
  for (const driver of DRIVERS) {
    const s = scene(driver, "linux");
    const installed = () => {
      const status = s.status();
      const lines = driver.module === rem
        ? rem.formatStatusReport(status).lines
        : federation.formatStatusReport(status, federation.assessDriver({ ...status, lastSyncAt: null, now: 0 })).lines;
      return lines.find((line) => line.startsWith("  Installed:"));
    };
    const [timer, service] = s.units as [string, string];
    expect(installed()).toBe("  Installed:   no");
    put(timer);
    expect(installed()).toBe(`  Installed:   no (missing: ${service})`);
    put(service);
    expect(installed()).toBe("  Installed:   yes");
    rmSync(timer);
    expect(installed()).toBe(`  Installed:   no (missing: ${timer})`);
    symlinkSync(timer, timer); // ELOOP: the lookup does not say that there is no file
    expect(installed()).toBe("  Installed:   no");
    // A file that goes while the service manager is asked: the report stays with what was there before.
    rmSync(timer);
    put(timer);
    s.manager.answers(`removes ${service}`);
    expect(installed()).toBe("  Installed:   yes");
    expect(existsSync(service)).toBe(false);
  }
  for (const driver of DRIVERS) expect(scene(driver, "darwin").status().missingUnit).toBeUndefined();
});

it.each([0, 3])("a command that is stopped at its deadline has no exit code, although it exits %p", (code) => {
  const child = join(tempDir("flair-driver-3618-"), "slow");
  writeFileSync(child, `#!/bin/sh\ntrap 'exit ${code}' TERM\necho inactive\nwhile :; do /bin/sleep 0.05; done\n`, { mode: 0o755 });
  expect(spawnReport([child], 1_000)).toMatchObject({ code: null, stdout: "inactive\n" });
});

it("an answer that does not come in time is not an answer", () => {
  const s = scene(DRIVERS[0], "linux");
  s.install();
  s.manager.answers("hangs");
  const r = s.disable();
  expect(r.removed).toEqual([]);
  const { text } = s.report(r);
  expect(text).toContain("it may still run");
  expect(text).toContain(LOG_IN); // it is there and silent, not missing: loginctl answers
  expect(text).not.toContain(BY_HAND);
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

  it("federation: no scheduler file and no readable answer is unknown, with the reason, and not NONE", () => {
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
    const cli = async (args: string[], more: Record<string, string> = {}, preload: string[] = []) => {
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(FLAIR_|HARPER_|HDB_|FABRIC_)/.test(key)));
      const started = Date.now();
      const child = Bun.spawn([process.execPath, ...preload, CLI_SOURCE, ...args], {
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

  const HUMAN = { FLAIR_OUTPUT: "human" };

  for (const driver of DRIVERS) {
    it(`${driver.disable} exits 1 and removes nothing while the driver may run, and the printed command removes its files later`, async () => {
      const { home, manager, cli } = machine();
      const verb = driver.disable.split(" ").slice(1, -1);
      const p = paths(home, driver);
      const units = HOST === "darwin" ? [p.plist] : [p.timer, p.service];
      const files = [...units, p.shim];
      const refused = async (args: string[], parts: string[]) => {
        const r = await cli([...verb, "disable", ...args]);
        expect(r.code, r.text).toBe(1);
        for (const part of ["NOT disabled", ...parts]) expect(r.text).toContain(part);
        return r.text;
      };
      const statusShows = async (parts: string[]) => {
        const r = await cli([...verb, "status"], HUMAN);
        expect(r.code, r.text).toBe(0);
        for (const part of parts) expect(r.text).toContain(part);
      };

      files.forEach(put);
      manager.load(true);
      await refused([], ["it is still loaded", `\`${driver.disable}\` again`]);
      await statusShows(["Active:      yes", "Installed:   yes"]);
      manager.answers("no-bus");
      const printed = await refused(["--remove-shim"], ["it may still run", `\`${driver.disable} --remove-shim\``]);
      await statusShows([`Active:      unknown (${NO_BUS})`, "Installed:   yes"]);
      for (const file of files) expect(existsSync(file), file).toBe(true);

      manager.answers("state");
      manager.load(false);
      const bare = await cli([...verb, "disable"]);
      expect(bare.code, bare.text).toBe(0);
      expect(bare.text).toContain(`✅ ${driver.title} disabled`);
      expect(files.filter((file) => existsSync(file))).toEqual([p.shim]);
      files.forEach(put);
      const all = await cli((/`flair ([^`]* --remove-shim)`/.exec(printed)?.[1] ?? "").split(" "));
      expect(all.code, all.text).toBe(0);
      expect(files.filter((file) => existsSync(file))).toEqual([]);

      manager.load(true); // for example by another installation
      manager.stops(true);
      await statusShows(["Active:      yes", "Installed:   no"]);
      await refused([], ["another Flair installation"]);
      expect(manager.loaded()).toBe(true);
    }, 270_000);
  }

  it("flair federation status and sync status show a driver that is active without its files, with and without a peer", async () => {
    let peers: object[] = [];
    const server = createServer((req, res) => {
      const route = new URL(req.url ?? "/", CLOSED).pathname;
      const body = {
        "/FederationInstance": { id: "flair_test", publicKey: "x", role: "spoke", status: "active" },
        "/FederationPeers": { peers },
        "/FederationRetries": { pending: [], terminal: [], malformed: [] },
      }[route];
      res.writeHead(body ? 200 : 404, { "content-type": "application/json" });
      res.end(JSON.stringify(body ?? {}));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    try {
      const { manager, cli } = machine();
      const target = ["--target", `http://127.0.0.1:${(server.address() as AddressInfo).port}`];
      const human = async () => {
        const r = await cli(["federation", "status", ...target], HUMAN);
        expect(r.code, r.text).toBe(0);
        return r.text;
      };
      const quiet = await human();
      expect(quiet).toContain("No peers configured");
      expect(quiet).not.toContain("Sync driver");
      manager.load(true);
      expect(await human()).toContain("Sync driver: active, but its files are missing");
      peers = [{ id: "hub_test", role: "hub", status: "paired", lastSyncAt: new Date().toISOString() }];
      const withPeer = await human();
      for (const part of ["Sync driver: active, but its files are missing", "hub_test"]) expect(withPeer).toContain(part);
      const status = JSON.parse((await cli(["federation", "status", "--json", ...target])).stdout);
      expect(status).toMatchObject({ driver: { installed: false, active: true }, driverAssessment: { verdict: "driver-without-files" } });
      const sync = JSON.parse((await cli(["federation", "sync", "status", "--json", ...target])).stdout);
      expect(sync).toMatchObject({ driver: { installed: false, active: true }, assessment: { verdict: "driver-without-files" } });
    } finally {
      server.close();
    }
  }, 180_000);

  it("flair federation sync status --json names the Linux unit file that is missing as driver.missingUnit (flair#3629)", async () => {
    const { home, cli } = machine();
    const linux = join(home, "linux.cjs");
    writeFileSync(linux, 'require("node:os").platform = () => "linux";\nrequire("node:module").syncBuiltinESMExports();\n');
    const missing = async () => {
      const { driver } = JSON.parse((await cli(["federation", "sync", "status", "--json"], {}, ["--preload", linux])).stdout);
      expect(driver.platform).toBe("linux");
      return driver.missingUnit;
    };
    const { timer, service } = paths(home, DRIVERS[0]);
    put(service);
    expect(await missing()).toBe(timer);
    put(timer);
    expect(await missing()).toBeUndefined();
    rmSync(service);
    expect(await missing()).toBe(service);
  }, 120_000);

  it("flair doctor asks about installed drivers only, and counts no issue for one whose state it cannot read", async () => {
    const { home, manager, cli } = machine();
    const asked = () => manager.calls().filter((call) => DRIVERS.some((d) => call.includes(d.label) || call.includes(d.timer)));
    const doctor = async (parts: string[]) => {
      const { text } = await cli(["doctor", "--port", "1"], { FLAIR_FEDERATION_HUB: "https://hub.example" });
      for (const part of parts) expect(text).toContain(part);
      return Number(/(\d+) issues? found/.exec(text)?.[1]);
    };
    manager.load(true);
    await doctor(["REM nightly driver: not installed", "A driver can stay loaded without its files. Check: flair rem nightly status"]);
    expect(asked()).toEqual([]);
    for (const d of DRIVERS) for (const file of HOST === "darwin" ? [paths(home, d).plist] : [paths(home, d).timer, paths(home, d).service]) put(file);
    manager.answers("no-bus");
    const unread = await doctor(["Federation sync driver: UNVERIFIED", "REM nightly driver: UNVERIFIED"]);
    expect(asked()).toHaveLength(2);
    manager.answers("state");
    manager.load(false);
    // The exit code is 1 from the first issue on (summarizeDoctorRun). Port 1 is an issue of its own here.
    expect(await doctor(["Federation sync driver", "REM nightly driver"])).toBe(unread + 2);
  }, 120_000);
});
