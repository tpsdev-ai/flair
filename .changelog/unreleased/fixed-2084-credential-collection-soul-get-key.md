- **`GET /Credential/` answers collection reads, and `soul_get` refuses invalid keys with an argument error.** ([#3249](https://github.com/tpsdev-ai/flair/pull/3249))
  A collection read returns an agent's own credentials, and other principals'
  credentials to an administrator, without token hashes. Collection reads
  refuse, with 400, a filter, sort or selection on any attribute outside
  the listed non-secret ones, and a query that does not parse. A plain
  `?label=x` filter is not yet applied to a non-administrator's read.
  `soul_get` takes a `key` of 1 to 256 Unicode code points on native `/mcp`
  and stdio `flair-mcp`; an empty, longer or non-string key gets an argument
  error (-32602).
