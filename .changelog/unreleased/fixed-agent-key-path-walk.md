- **On macOS and Linux, the agent key directory check covers every directory and link on the way.**
  The check starts at `/`. Where the path goes through a link, the directories
  and links on the way to that link's target are checked too. Each must belong
  to root or the current user, and a directory that group or others can write to
  needs the sticky bit. A link to a directory that does not exist and a path
  through more than 32 links are refused. The message names the component and
  what to change, and nothing is created or changed before this check passes. A
  directory you own from a real `~/.flair` down to the key directory is still
  tightened instead of refused when the path is written from your `~/.flair`,
  also when your home directory is itself reached through a link. A directory
  in `~/.flair` that needs the sticky bit and lacks it is refused when a link or
  a `..` leads the path away from it, and another spelling of the same path can
  be refused too.
