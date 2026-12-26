- **`flair restore` writes archived skills with all their versions, also updated and removed ones, and `--replace` no longer deletes skills first.** ([#3602](https://github.com/tpsdev-ai/flair/issues/3602), [#3601](https://github.com/tpsdev-ai/flair/issues/3601))
  It prints before the first write, with `--dry-run` too, what happens to each skill.

  > **Heads-up:** without `--replace`, the merge can keep the skill that is on the instance, the shipped `skill:using-flair` included. Restore names such a skill, and that is no failure. Use `--replace` for the archived state. A restore with skills needs a server of this version; on an older one it stops before the first write and says to upgrade.
