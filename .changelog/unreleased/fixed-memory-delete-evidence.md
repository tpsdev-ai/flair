- **A Memory DELETE that exhausts its attempts tries to log diagnostic evidence for each dropped removal.**
  The line names the row id, the attempt, the attempt transaction's timestamp,
  the stored entry's version and whether an uncached read still finds the row.
  The two version fields can read `unknown`. It changes no outcome.
