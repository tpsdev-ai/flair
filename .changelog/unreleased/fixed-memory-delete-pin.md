- **A Memory DELETE is ordered after the record versions it read.** A row
  replaced between the DELETE's read and its commit is left in place, and the
  DELETE answers 409 `delete_not_applied` with no deletion-history row.
