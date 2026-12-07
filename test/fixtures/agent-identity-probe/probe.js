// agent-identity-probe — TEST-ONLY resource for
// test/integration/agent-account-on-start.test.ts.
//
// test/helpers/component-with-replay-probe.ts copies this file into a PRIVATE
// composed copy of the built component as
// dist/resources/zz-agent-identity-probe.js. Nothing under resources/
// references it and it is never packed or shipped.
//
// Every Memory get() that arrives over HTTP appends one JSON line to
// <ROOTPATH>/agent-identity-probe/reads.jsonl: the signed agent the gate
// annotated (tpsAgent), and the Harper user the read's context carries (its
// username, role name and whether that role is a super user). The read is
// delegated unchanged.
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { Memory } from "./Memory.js";

const ROOT = process.env.ROOTPATH;
const OUT = ROOT ? join(ROOT, "agent-identity-probe") : null;

const originalGet = Memory.prototype.get;

Memory.prototype.get = function probedMemoryGet(target, ...rest) {
  if (OUT) {
    const context = this.getContext?.() ?? null;
    const request = context?.request ?? context;
    if (request?.headers) {
      const user = context?.user ?? request?.user ?? null;
      mkdirSync(OUT, { recursive: true });
      appendFileSync(
        join(OUT, "reads.jsonl"),
        JSON.stringify({
          tpsAgent: request?.tpsAgent == null ? null : String(request.tpsAgent),
          username: user?.username == null ? null : String(user.username),
          role: user?.role?.role == null ? null : String(user.role.role),
          superUser: user?.role?.permission?.super_user === true,
          at: Date.now(),
        }) + "\n",
      );
    }
  }
  return originalGet.call(this, target, ...rest);
};
