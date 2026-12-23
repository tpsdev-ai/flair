- **A push to main may skip the test jobs a successful merge-queue run already passed on that commit.**
  The skip needs one completed, successful queue run with the declared number of successful jobs for each gated job.
  Without it, each job's normal conditions apply. A commit that changes the package version never gets the skip.
