// basic-gate-lookup-fault — TEST-ONLY resource for the real-Harper integration
// test test/integration/basic-gate-lookup-fault.test.ts.
//
// test/helpers/component-with-replay-probe.ts copies this file into a PRIVATE
// composed copy of the built component as
// dist/resources/zz-basic-gate-lookup-fault.js, so the component's own
// `jsResource` glob loads it next to the real resources. Nothing under
// resources/ references it and it is never packed or shipped.
//
// Once armed (POST /BasicGateLookupFault) it:
//  - makes the Agent-table read FAIL for exactly one principal id;
//  - makes Harper's user lookup (`server.getUser`) throw an error WITHOUT
//    Harper's credential-rejection tag for exactly one username, and appends
//    one line per such call to <ROOTPATH>/basic-gate-lookup-fault/user-lookups;
//  - serves a WebSocket resource (BasicGateWsTarget) that sends one message
//    when a connection reaches it, and appends a line to
//    <ROOTPATH>/basic-gate-lookup-fault/connects.
// Every other id and username reads normally.
import { Resource, databases, server } from "harper";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const FAIL_AGENT_ID = "basic-gate-agent-fault";
const FAIL_USER = "basic-gate-user-fault";
const ROOT = process.env.ROOTPATH;
const OUT = ROOT ? join(ROOT, "basic-gate-lookup-fault") : null;

function record(name, line) {
  if (!OUT) return;
  mkdirSync(OUT, { recursive: true });
  appendFileSync(join(OUT, name), line + "\n");
}

function installAgentReadFault() {
  const Agent = databases?.flair?.Agent;
  if (!Agent || typeof Agent.get !== "function") return false;
  if (Agent.__basicGateFaultInstalled) return true;
  const original = Agent.get.bind(Agent);
  const failGet = (id, ...rest) =>
    id === FAIL_AGENT_ID
      ? Promise.reject(new Error("injected Agent read failure (test-only)"))
      : original(id, ...rest);
  try {
    Agent.get = failGet;
  } catch {
    return false;
  }
  if (Agent.get !== failGet) return false;
  Agent.__basicGateFaultInstalled = true;
  return true;
}

function installUserLookupFault() {
  if (!server || typeof server.getUser !== "function") return false;
  if (server.__basicGateFaultInstalled) return true;
  const original = server.getUser;
  const failGetUser = function (username, password, request) {
    if (username === FAIL_USER) {
      record("user-lookups", request?.isWebSocket === true ? "ws" : "http");
      return Promise.reject(new Error("injected user lookup failure (test-only)"));
    }
    return original.call(this, username, password, request);
  };
  try {
    server.getUser = failGetUser;
  } catch {
    return false;
  }
  if (server.getUser !== failGetUser) return false;
  server.__basicGateFaultInstalled = true;
  return true;
}

export class BasicGateLookupFault extends Resource {
  async post() {
    return { installed: installAgentReadFault() && installUserLookupFault() };
  }
}

export class BasicGateWsTarget extends Resource {
  static connect() {
    record("connects", "reached");
    return (async function* () {
      yield { reached: true };
    })();
  }
}
