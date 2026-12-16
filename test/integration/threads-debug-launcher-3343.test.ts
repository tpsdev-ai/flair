// flair#3343 — a real Harper started by the launchd launcher (the file launchd
// runs) ends with the thread debugger off, even when the saved configuration
// says threads.debug is on.
//
// The scenario the fix addresses: an EXISTING install whose harper-config.yaml
// carries threads.debug: true. The launcher is spawned through sh with the
// arguments Flair's plist passes (sh <launcher> <admin-pass-file> <node>
// <harper entry>; the plist runs the launcher path directly), with an
// inherited environment that carries THREADS_DEBUG=true and DEV_MODE=true and a
// HARPER_SET_CONFIG without a threads key — the form older Flair plists carry.
// The launcher must set THREADS_DEBUG=false, unset DEV_MODE and exec Harper; the readback of the running
// instance's configuration must show threads.debug false.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import {
  getFreeAdjacentPorts,
  HARPER_START_BUDGET_MS,
  HARPER_STOP_BUDGET_MS,
  waitForChildExit,
} from "../helpers/harper-lifecycle.ts";
import { buildInitLaunchdConfig, initHarperSetConfig } from "../../src/lib/init-launch-auth.ts";

const LAUNCHER = join(import.meta.dir, "../../templates/launchd/start-flair-with-admin-pass.sh");
const NODE_BIN = process.env.NODE_BIN ?? "node";
const HARPER_BIN_CANDIDATES = [
  join(import.meta.dir, "../../node_modules/harper/dist/bin/harper.js"),
  join(import.meta.dir, "../../node_modules/@harperfast/harper/dist/bin/harper.js"),
  join(import.meta.dir, "../../node_modules/@harperfast/harper-pro/dist/bin/harper.js"),
];
const HARPER_BIN = HARPER_BIN_CANDIDATES.find((candidate) => existsSync(candidate)) ?? HARPER_BIN_CANDIDATES[0];

let installDir: string | undefined;
let child: ChildProcess | undefined;

afterAll(async () => {
  if (child) {
    child.kill("SIGTERM");
    const exited = await Promise.race([
      new Promise((resolve) => child!.once("exit", () => resolve(true))),
      new Promise((resolve) => setTimeout(() => resolve(false), 3_000)),
    ]);
    if (!exited) child.kill("SIGKILL");
  }
  if (installDir) rmSync(installDir, { recursive: true, force: true });
}, HARPER_STOP_BUDGET_MS);

test(
  "a real Harper started by the launcher reads threads.debug false despite a saved threads.debug: true",
  async () => {
    installDir = mkdtempSync(join(tmpdir(), "flair-3343-launcher-"));

    // 1. A real existing install: harper install creates the database, the
    //    admin user and the saved configuration. It is run exactly as the test
    //    helper runs it (fresh temp ROOTPATH, dev defaults), so the saved
    //    configuration is the one a real existing dev install carries —
    //    threads.debug: true, with the rootPath the boot path needs.
    const installEnv: Record<string, string> = {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: installDir,
      ROOTPATH: installDir,
      FLAIR_MODELS_DIR: join(process.cwd(), "models"),
      DEFAULTS_MODE: "dev",
      HDB_ADMIN_USERNAME: "admin",
      HDB_ADMIN_PASSWORD: "test123",
      THREADS_COUNT: "1",
      NODE_HOSTNAME: "127.0.0.1",
      MQTT_NETWORK_PORT: "null",
      MQTT_NETWORK_SECUREPORT: "null",
      MQTT_WEBSOCKET: "false",
      LOCAL_STUDIO: "false",
    };
    const install = spawn(NODE_BIN, [HARPER_BIN, "install"], {
      cwd: installDir,
      env: installEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let installLog = "";
    install.stdout?.on("data", (d: Buffer) => (installLog += d.toString()));
    install.stderr?.on("data", (d: Buffer) => (installLog += d.toString()));
    let installExitCode: number | null = null;
    install.on("exit", (code) => {
      installExitCode = code;
    });
    try {
      await waitForChildExit(install, 60_000, 5_000);
    } catch (err) {
      throw new Error(`Harper install did not exit within 60s: ${(err as Error).message}. Output:\n${installLog}`);
    }
    expect(installExitCode as number | null, installLog).toBe(0);

    // 2. The saved configuration says the debugger is on — an existing install's
    //    state, the scenario the fix addresses. The dev install writes this
    //    block itself; assert it rather than re-pinning the file, because a
    //    config file without rootPath cannot boot.
    const configPath = [join(installDir, "harper-config.yaml"), join(installDir, "harperdb-config.yaml")].find((p) => existsSync(p));
    if (!configPath) throw new Error(`harper install wrote no config file under ${installDir}`);
    const savedConfig = readFileSync(configPath, "utf-8");
    expect(savedConfig, savedConfig).toMatch(/threads:[\s\S]*?debug:\s*true/);

    // 3. The admin-pass file the launcher reads (owner-only).
    const adminPassFile = join(installDir, "admin-pass");
    writeFileSync(adminPassFile, "test123\n");
    chmodSync(adminPassFile, 0o600);

    // 4. Ports for the launcher-spawned instance.
    const [httpPort, opsPort] = await getFreeAdjacentPorts();

    // 5. The production payload minus the threads key — the form older Flair
    //    plists carry.
    const configWithoutThreads = buildInitLaunchdConfig({ rootPath: installDir }) as Record<string, unknown>;
    delete configWithoutThreads.threads;
    const setConfig = initHarperSetConfig(configWithoutThreads);

    // 6. The inherited environment: THREADS_DEBUG=true and DEV_MODE=true, which
    //    the launcher must override (THREADS_DEBUG=false) and unset (DEV_MODE)
    //    before exec'ing Harper.
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: installDir,
      ROOTPATH: installDir,
      FLAIR_MODELS_DIR: join(process.cwd(), "models"),
      HARPER_SET_CONFIG: setConfig,
      DEFAULTS_MODE: "dev",
      HDB_ADMIN_USERNAME: "admin",
      THREADS_COUNT: "1",
      THREADS_DEBUG: "true",
      DEV_MODE: "true",
      NODE_HOSTNAME: "127.0.0.1",
      HTTP_PORT: `127.0.0.1:${httpPort}`,
      OPERATIONSAPI_NETWORK_PORT: `127.0.0.1:${opsPort}`,
      LOCAL_STUDIO: "false",
      MQTT_NETWORK_PORT: "null",
      MQTT_NETWORK_SECUREPORT: "null",
      MQTT_WEBSOCKET: "false",
      FLAIR_TEST_ALLOW_BUN_HARPER: "spawn the launcher script with the plist's arguments, to verify a real Harper boots with the thread debugger off",
    };

    child = spawn("sh", [LAUNCHER, adminPassFile, NODE_BIN, HARPER_BIN], {
      cwd: installDir,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let log = "";
    child.stdout?.on("data", (d: Buffer) => (log += d.toString()));
    child.stderr?.on("data", (d: Buffer) => (log += d.toString()));
    let exited: { code: number | null; signal: string | null } | null = null;
    child.on("exit", (code, signal) => {
      exited = { code, signal };
    });

    // 7. Wait for the operations API, then read the saved configuration back.
    const opsURL = `http://127.0.0.1:${opsPort}`;
    const deadline = Date.now() + HARPER_START_BUDGET_MS;
    let res: Response | undefined;
    let lastText = "";
    while (Date.now() < deadline) {
      const exitedNow = exited as { code: number | null; signal: string | null } | null;
      if (exitedNow) {
        throw new Error(`launcher/Harper exited (code=${exitedNow.code} signal=${exitedNow.signal}) before ops readiness. Harper log:\n${log}`);
      }
      try {
        res = await fetch(opsURL, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Basic " + btoa("admin:test123"),
          },
          body: JSON.stringify({ operation: "get_configuration" }),
          signal: AbortSignal.timeout(5_000),
        });
        if (res.status === 200) break;
        lastText = await res.text().catch(() => "");
      } catch {
        // not ready yet
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (!res || res.status !== 200) {
      throw new Error(`ops readiness not reached within ${HARPER_START_BUDGET_MS}ms. Last response: ${lastText}\nHarper log:\n${log}`);
    }
    const text = await res.text();
    expect(res.status, text.slice(0, 300)).toBe(200);
    expect(JSON.parse(text).threads?.debug).toBe(false);
  },
  300_000,
);
