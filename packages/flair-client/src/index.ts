export { FlairClient, FlairError, MissingSigningKeyError, canonicalRelationshipId, encodeRecordId } from "./client.js";
export {
  loadPrivateKey,
  loadPrivateKeyBounded,
  loadPrivateKeyString,
  resolveKeyPath,
  signRequest,
  inspectKeyLookup,
  formatKeyLookup,
  keyPathCandidates,
  callTimeHomes,
  expandHomePrefix,
} from "./auth.js";
export type { KeyLookupState, KeyAuthMethod, HomeSources } from "./auth.js";
export { MEMORY_AUTHORITY_FIELDS, authorityFieldRefused } from "./authority-fields.js";
export {
  formatAuthorAttribution,
  formatHostSourceCitation,
  HOST_SOURCE_CITATION_FORMAT,
  HOST_SOURCE_ID_DISPLAY_CHARS,
  HOST_SOURCE_WITHHELD_CITATION,
  HOST_SOURCE_PAIRS,
  HOST_SOURCE_ID_RE,
} from "./recall-provenance.js";
export type { RenderedHostSource } from "./recall-provenance.js";
export type {
  FlairClientConfig,
  Memory,
  MemoryType,
  Durability,
  Visibility,
  HostSource,
  SoulEntry,
  SearchResult,
  BootstrapResult,
  Relationship,
} from "./types.js";
