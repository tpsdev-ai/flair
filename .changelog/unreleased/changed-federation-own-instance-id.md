- **An instance refuses a pairing or a sync that carries its own instance id, with 409 `own_instance_id`.** ([#3612](https://github.com/tpsdev-ai/flair/pull/3612))
  A refused pairing leaves the pairing token unused, and a refused sync reads no
  record. `flair federation sync` sends nothing to a stored hub peer that has
  this instance's own id, and names the row to delete. When the receiving
  instance cannot read its own identity, it answers a sync with 503
  `instance_identity_unreadable`. An earlier check can answer first in place of
  the 409 or the 503, for example 403 for a sync from an unknown peer.

  > **Heads-up:** a copy of an instance's data directory has the same id. On the
  > copy, delete its Instance row as administrator (`DELETE /Instance/<id>`),
  > restart it, and pair it again; `docs/federation.md` has the rest.
