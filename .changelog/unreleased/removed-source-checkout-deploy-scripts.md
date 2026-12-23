- **The source checkout no longer includes the deploy script, Harper watchdog or its launchd template.** ([#3387](https://github.com/tpsdev-ai/flair/pull/3387))
  The removed files are `scripts/deploy.sh`, `scripts/harper-watchdog.sh` and `scripts/ai.tpsdev.flair-watchdog.plist`.

  > **Heads-up:** A watchdog job pointing at the removed script loses its checks, restarts and alerts. For the template’s label in your GUI domain, use `launchctl bootout gui/$(id -u)/ai.tpsdev.flair-watchdog` and remove its plist. Arrange separate monitoring.
