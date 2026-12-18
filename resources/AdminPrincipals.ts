import { Resource, databases } from "harper";
import { layout, htmlResponse, esc } from "./admin-layout.js";
import { allowAdmin } from "./agent-auth.js";
import { adminFieldsDisagree, agentRecordIsAdmin } from "./agent-admin.js";

/**
 * GET /AdminPrincipals — list all principals with kind, trust, status.
 *
 * allowRead()=allowAdmin (defense-in-depth): see Admin.ts.
 */
export class AdminPrincipals extends Resource {
  async allowRead(): Promise<boolean> {
    return allowAdmin((this as any).getContext?.());
  }

  async get() {
    const principals: any[] = [];

    try {
      for await (const p of (databases as any).flair.Agent.search()) {
        principals.push(p);
      }
    } catch { /* table may not exist */ }

    principals.sort((a, b) => (a.createdAt || "").localeCompare(b.createdAt || ""));

    let tableRows = "";
    if (principals.length === 0) {
      tableRows = `<tr><td colspan="6" class="empty">No principals registered yet.</td></tr>`;
    } else {
      for (const p of principals) {
        const kind = p.kind ?? "agent";
        const kindBadge = kind === "human"
          ? `<span class="badge badge-blue">human</span>`
          : `<span class="badge badge-gray">agent</span>`;
        const trust = p.defaultTrustTier ?? "—";
        const trustBadge = trust === "endorsed"
          ? `<span class="badge badge-green">${trust}</span>`
          : trust === "corroborated"
            ? `<span class="badge badge-blue">${trust}</span>`
            : `<span class="badge badge-yellow">${trust}</span>`;
        const status = p.status ?? "active";
        const statusBadge = status === "active"
          ? `<span class="badge badge-green">${status}</span>`
          : `<span class="badge badge-gray">${status}</span>`;
        // flair#941 — report the status the GATE will actually apply, not the
        // `admin` mirror. This column used to read the mirror alone, so a
        // principal created by `flair principal add --admin` showed "yes" while
        // allowAdmin() rejected it. A record whose two fields disagree (only
        // reachable by a raw table write) is flagged rather than silently
        // resolved, so an operator can see that it needs repairing.
        const admin = agentRecordIsAdmin(p)
          ? (adminFieldsDisagree(p) ? "yes <small>(inconsistent record)</small>" : "yes")
          : (adminFieldsDisagree(p) ? "no <small>(inconsistent record)</small>" : "");
        const created = p.createdAt?.slice(0, 10) ?? "—";

        tableRows += `
          <tr>
            <td><strong>${esc(p.id)}</strong><br><small>${esc(p.displayName || p.name || "")}</small></td>
            <td>${kindBadge}</td>
            <td>${trustBadge}</td>
            <td>${statusBadge}</td>
            <td>${admin}</td>
            <td>${created}</td>
          </tr>`;
      }
    }

    const content = `
      <h1>Principals</h1>
      <p class="subtitle">${principals.length} registered principal${principals.length !== 1 ? "s" : ""}</p>

      <table>
        <thead>
          <tr>
            <th>ID / Name</th>
            <th>Kind</th>
            <th>Trust</th>
            <th>Status</th>
            <th>Admin</th>
            <th>Created</th>
          </tr>
        </thead>
        <tbody>
          ${tableRows}
        </tbody>
      </table>
    `;

    return htmlResponse(layout("Principals", content, "principals"));
  }
}

// flair#2084: an MQTT SUBSCRIBE to these classes is decided by the principal policy (subscribe-admission.ts).
import { admitResourceSubscriptions } from "./subscribe-admission.js";
admitResourceSubscriptions(AdminPrincipals);
