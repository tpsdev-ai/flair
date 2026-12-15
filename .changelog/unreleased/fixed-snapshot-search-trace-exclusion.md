- **Data snapshots leave out the search trace and its switch file.** `flair
  snapshot create` and the pre-upgrade snapshot skip the `search-trace`
  directory and the `search-trace.on` file at the data-directory root, in any
  letter case, so a restore carries no trace entries and no switch file.
