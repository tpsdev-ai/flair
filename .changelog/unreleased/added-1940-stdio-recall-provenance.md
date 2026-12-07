- **The stdio MCP adapter's `memory_search` and `memory_get` render a memory's author and host-source citation.** ([#3221](https://github.com/tpsdev-ai/flair/pull/3221))
  A teammate's memory is attributed `[via <author>]` (or `[via another agent]` when the id fails the agent-id rule),
  a recognised pointer the reader may see renders `[via <host>/<kind> <id8> (unverified)]`, and one the reader may not see
  renders `[via withheld]`. The client renders a pointer only when its version is 1 and its pair and id match copies of the server's
  A2 vocabulary; it does not check the url or other fields, and never renders them.
