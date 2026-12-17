/**
 * oauth-subscribe-admission.ts — admits an MQTT SUBSCRIBE to the
 * `@harperfast/oauth` component's registered resource (`oauth`) through the
 * principal policy, as subscribe-admission.ts does for flair's own classes.
 *
 * The component registers its `OAuthResource` class itself. This module
 * imports the same package this application loads the component from and
 * replaces that class's static subscribe() when the module loads, so whenever
 * the component registers (or re-registers) the class, the replacement is the
 * one Harper dispatches to. The registration census records the replacement
 * on the registered class (`subscribe=assigned`), which shows the import and
 * the component share the class.
 */
import { admitResourceSubscriptions } from "./subscribe-admission.js";

const component = (await import("@harperfast/oauth")) as { OAuthResource?: unknown };
admitResourceSubscriptions(component.OAuthResource);
