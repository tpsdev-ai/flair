- **A timestamp-floor advance can no longer promote a held write-back or OrgEvent expiry delete above an intervening higher-version write on Harper 5.4.x.**
  Each owned attempt uses its read handle's start time as its write timestamp. The sweep leaves
  a selected, still-eligible expired row stored above that time and counts it as `ahead`.
