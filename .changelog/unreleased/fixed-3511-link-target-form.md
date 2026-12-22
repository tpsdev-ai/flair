- **`flair principal link`, `unlink` and `links` refuse hostnames `http` and `https`, targets with a second `://`, and a broken scheme delimiter such as `https:/host`.** ([#3511](https://github.com/tpsdev-ai/flair/issues/3511))
  The commands exit 1 for these targets before reading the admin password or sending a
  request, printing the same invalid-target message the other principal commands print.
