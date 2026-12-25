- **`flair principal link`, `unlink`, `links`, `enable`, `disable` and `recheck` refuse a badly written target URL, such as `https://https://host`.** ([#3511](https://github.com/tpsdev-ai/flair/issues/3511))
  They refuse a broken `http` or `https` prefix, such as `https:/host`, a hostname of `http` or `https`, and a second `://`. The commands exit 1 for these targets before they send a request.
