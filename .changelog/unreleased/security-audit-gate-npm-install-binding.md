- **The audit gate admits a non-vendor-pinned root npm-install exception only on the installed copy its declared chain resolves to, at the stated version** (#3222).
  The chain resolves through package directories with a package.json, in Node's
  node_modules search order (the tree npm records and npm audit reports).
