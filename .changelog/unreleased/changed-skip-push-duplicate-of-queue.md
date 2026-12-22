- **A push to main skips the test jobs a successful merge-queue run already passed on that commit.**
  The skip requires a completed queue run whose every gated job succeeded; any doubt runs the full suite, and a release commit always runs everything.
