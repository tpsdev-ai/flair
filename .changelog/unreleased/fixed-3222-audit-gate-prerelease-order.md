- **The audit gate orders prerelease versions by SemVer precedence in its range checks** (#3222).
  Until now its comparator compared the prerelease part as text, so `1.0.0-beta.10` sorted
  below `1.0.0-beta.2`.
