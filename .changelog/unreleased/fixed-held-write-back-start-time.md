- **A write-back or expiry delete held for several seconds no longer replaces a newer write on Harper 5.4.x.**
  Each owned write-back attempt, and each OrgEvent expiry delete, now uses the start time of its read as
  its write timestamp. Before, Harper could give a long-held transaction a fresh version, above a write
  committed in between. The sweep leaves an expired row that is already stored above that time and
  counts it as `ahead`.
