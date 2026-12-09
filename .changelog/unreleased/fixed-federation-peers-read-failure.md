- **`GET /FederationPeers` answers 503 `peers_unreadable` when the Peer table cannot be read.**
  An empty Peer table still answers `{ "peers": [] }`. `flair federation prune`
  exits non-zero rather than reporting nothing to do, `federation sync
  status` reports the last peer contact as unknown, and `flair doctor`
  reports that the peer list could not be read. Both `federation sync status`
  and `flair doctor` print only the HTTP status or the error's class name.
