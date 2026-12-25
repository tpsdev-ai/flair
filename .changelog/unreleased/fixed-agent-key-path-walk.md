- **On macOS and Linux, the agent key directory check covers every directory and link on the way.** ([#3549](https://github.com/tpsdev-ai/flair/pull/3549))
  The check starts at `/`. Where the path goes through a link, the directories
  and links on the way to that link's target are checked too. A path
  through more than 32 links is refused. The part of the path that exists is checked before anything is
  created or changed; missing directories are then created with mode 0700, and the
  whole path is checked again. A directory you own from a real `~/.flair` down to the key directory is still
  tightened instead of refused when the path is written from your `~/.flair`,
  also when your home directory is itself reached through a link. A directory
  in `~/.flair` that needs the sticky bit and lacks it is refused when a link or
  a `..` leads the path away from it, and another spelling of the same path can
  be refused too.

  > **Heads-up:** commands that create or replace an agent key can now refuse a key
  > directory that they accepted before, when its path goes through a link. Every
  > directory and link on the way to the link's target must also belong to you or
  > root, and a directory there that its group or others can write to needs the sticky
  > bit. A link to a missing directory is refused. The message names the directory or
  > link and what to change.
