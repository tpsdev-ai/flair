- **A push to main may skip the test jobs a successful merge-queue run already passed on that commit.**
  The skip needs one completed queue run whose every gated job and matrix leg succeeded; a false or missing
  verdict leaves each job's normal conditions in force, and a release commit runs everything.
