- **An instance refuses a pairing or a sync that carries its own instance id, with 409 `own_instance_id`.**
  A refused pairing leaves the pairing token unused, and a refused sync reads no
  record. `flair federation sync` sends nothing to a stored hub peer that has
  this instance's own id, and names the row to delete. When a sync cannot read
  the receiving instance's identity, it is answered 503
  `instance_identity_unreadable`.

  > **Heads-up:** a copy of an instance's data directory has the same id. On the
  > copy, delete its Instance row as administrator (`DELETE /Instance/<id>`),
  > restart it, and pair it again; `docs/federation.md` has the rest.
