- **The daemon sidecar publisher normalizes the data-directory path before
  its symbolic-link check.** The check and the publication now see the same
  final path component. A symlinked data directory named with a trailing `/.`
  or `/./`, or through a `..` component, is refused like the plain link.
