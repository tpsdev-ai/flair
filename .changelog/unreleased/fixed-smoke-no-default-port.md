- **Smoke tests require `FLAIR_TEST_URL` and no longer fall back to `127.0.0.1:9926`.**

  `resolveFlairInstance` in `test/smoke/helpers/flair-instance.ts` now fails fast with instructions to set `FLAIR_TEST_URL` before making any `/Health` or ops requests when `FLAIR_TEST_URL` is unset, blank, or missing an explicit port, and refuses a non-loopback `FLAIR_TEST_URL` before making any request.
