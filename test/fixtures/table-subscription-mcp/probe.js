import "./table-subscriptions.js";
import { databases } from "harper";
import { TABLE_SUBSCRIPTION_GUARD } from "./table-subscription-policy.js";

for (const table of Object.values(databases.flair)) {
  if (!table?.[TABLE_SUBSCRIPTION_GUARD]) continue;
  table.subscribe = new Proxy(table.subscribe, {
    async apply(fn, self, args) {
      try { return await Reflect.apply(fn, self, args); }
      catch (err) {
        if (err?.statusCode === 401 && args[1]?.request === args[0])
          console.warn("[mcp-probe] " + err.message);
        throw err;
      }
    },
  });
}
