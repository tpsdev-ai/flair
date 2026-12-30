- **The root dependency override for `@grpc/grpc-js` moves to `^1.14.6`, out of the affected range of GHSA-f596-whhp-79r4 (up to 1.14.5).**
  `bun.lock` resolves 1.14.7. In this repository the package comes only from `@google/adk`, a
  dependency of `@tpsdev-ai/adk-flair`; an npm install of `@tpsdev-ai/flair` does not include
  it. Root overrides do not apply to npm installs of a published package. An install whose
  lockfile already records an affected version keeps it until that lockfile's `@grpc/grpc-js`
  entry changes. Flair's own code imports no gRPC package.
