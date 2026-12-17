- **`memory_update` with `preserveHistory` no longer copies a memory's promotion and write-back fields, which made the server refuse the write.**

  `@tpsdev-ai/flair-client`'s `memory.update(id, content, { preserveHistory: true })` leaves the fields the server sets itself (the promotion verdict, its content hash and the write-back marker) off the new record. Before, the server refused that write and `@tpsdev-ai/flair-mcp` reported the refusal with signing-key advice; it now reports it as `field_refused`, naming the field.
