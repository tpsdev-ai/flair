- **`GET /Credential/` answers collection reads, and `soul_get` refuses invalid keys with an argument error.**
  A collection read returns an agent's own credentials, and other principals'
  credentials to an administrator, without token hashes. Collection reads
  accept filters, sorts and selections on the listed non-secret attributes
  only; others, and queries that do not parse, are refused with 400.
  `soul_get` takes a `key` of 1 to 256 Unicode code points on native `/mcp`
  and stdio `flair-mcp`; an empty, longer or non-string key gets an argument
  error (-32602).
