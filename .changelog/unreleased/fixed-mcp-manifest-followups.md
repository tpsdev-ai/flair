- **MCP grant and revoke now check the manifest parent directory, including custom `--manifest` paths.**

  On POSIX, both commands refuse a symlink at the parent directory and require the current user to own it. They also check ancestor ownership and reject group- or world-writable ancestor directories without the sticky bit.
