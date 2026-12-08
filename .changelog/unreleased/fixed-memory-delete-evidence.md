- **A Memory DELETE that exhausts its attempts logs why each removal was dropped.**
  The line names the row id, the attempt, the attempt transaction's timestamp,
  the stored entry's version and whether an uncached read still finds the row.
  It changes no outcome.
