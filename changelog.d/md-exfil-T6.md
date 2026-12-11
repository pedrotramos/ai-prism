### Security

- Security: the model can no longer use `web_fetch` to leak data in a URL. The tool only opens addresses the user typed or that a web search listed; any other comes back as `url_not_in_prior_context`, without opening a connection, and the attempt is logged (`egress_blocked`, host only). URLs with a credential (`token=`, `key=`, user:password@) only pass if they are in the user's message.
- Security: every response (chat, continue, regenerate, and scheduled agents) now carries the rule never to embed conversation data in a URL, and external images in the response are logged (host only).
- Security: text extracted from attached files and transcripts no longer authorizes `web_fetch`; only what the user typed (before the attachments delimiter) counts, also in the history reused on continue, regenerate, and agents.
