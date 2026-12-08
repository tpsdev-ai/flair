- **`GET /FederationPeers` answers 503 `peers_unreadable` when the Peer table cannot be read.**
  An empty Peer table still answers `{ "peers": [] }`. `flair federation prune`
  exits non-zero rather than reporting nothing to do, and `federation sync
  status` reports the last peer contact as unknown.
