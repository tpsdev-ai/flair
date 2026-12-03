- **`flair status` no longer resends `/Health` with the admin credential after a 401** (#3232).
  The last release retried a 401 from `/Health` with an admin Basic Authorization header taken
  from the environment, though `/Health` is public on current Flair. The text output of
  `flair status` now reports that `/Health` answered 401 instead of calling the server
  unreachable, and the command still exits 1.
