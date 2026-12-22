- **A held write-back keeps the version its read saw, so it no longer overwrites a newer committed write.**
  A transaction kept open past the timestamp-floor advance (about every 5 s) used to write at a fresh
  version and win against a row committed after its read. Memory write-backs and the OrgEvent expiry
  sweep now keep the start time of their read, and the sweep leaves a row stored above that time and
  counts it as `ahead`.
