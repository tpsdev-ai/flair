- **The agent key directory check follows every link and directory on the way.**
  The directories a link points through are checked, not only the path as
  written, before any key file is written. A keys directory reached through a
  link to a directory that does not exist is refused, and the check stops at
  the first component another user could change.
