### Added
- Database layer for the Agents tab catalog: an admin-curated catalog of A2A and Unity Gateway agents (everyone reads, an admin writes, new entries start off), each user's per-agent access state, the A2A conversation ids of a chat, and per-user OAuth tokens for agents that need them (migration 0045).

### Security
- OAuth tokens for external agents are stored only as AES-256-GCM ciphertext bound to their row, with the key taken from the `A2A_TOKEN_ENC_KEY` app secret; the column refuses anything that is not that envelope, and no error message carries a token or the key.
