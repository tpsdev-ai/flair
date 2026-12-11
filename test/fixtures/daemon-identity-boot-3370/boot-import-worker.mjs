import { parentPort } from "node:worker_threads";

const moduleUrl = process.env.BOOT_MODULE_URL;
if (!moduleUrl) throw new Error("BOOT_MODULE_URL is required");
const loaded = await import(moduleUrl);
parentPort.postMessage(Boolean(globalThis[loaded.DAEMON_IDENTITY_BOOT_SYMBOL]));
