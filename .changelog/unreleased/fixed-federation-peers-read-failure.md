- **`GET /FederationPeers` returns HTTP 503 `peers_unreadable` if the Peer table read fails.** ([#3322](https://github.com/tpsdev-ai/flair/pull/3322))
  An empty table returns `{"peers": []}`. On a failed read, `flair federation prune` exits unsuccessfully, `flair federation sync status` reports unknown last contact and `flair doctor` warns that the peer count is unverified.
