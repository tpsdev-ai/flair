- **`flair agent remove` says before its prompt what a removal does on a paired instance, and which command keeps an agent out.** ([#3489](https://github.com/tpsdev-ai/flair/issues/3489))
  The command names the paired instances, also with `--force`. When the list of paired instances cannot be read, it says so in one line and goes on. Where that read reaches its time limit, the line says how long it waited; `flair doctor`, `flair federation reachability`, `flair federation sync status` and `flair federation prune` now say it too. An instance with no paired instance prints nothing new, and the prompt and the exit codes are unchanged.

  > **Heads-up:** a removal applies to the instance it runs on. A paired instance that
  > still has the agent and syncs to this one can create it here again: when the agent's
  > record changes there, or when that sync starts again from an older point. To remove an
  > agent for good, run the command on every paired instance too. For an id that must never
  > sign in again, use `flair principal disable <id>` instead, on each instance where it
  > must not sign in, and again after restoring an archive from before it was disabled.
