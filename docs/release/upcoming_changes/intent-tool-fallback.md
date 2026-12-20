### Fixed

An explicit web request ("busque na web", "search the web", "busca en internet") or a live-data question (price, quote, news) now always offers web search, even when the cached availability probe is down, and the model is told to use `web_search` before giving up and never to claim it has no web access. A clause-scoped negation check respects opt-outs such as "não pesquise", "don't search" and "no busques", while "busque X, mas não pesquise Y" still searches for X. Trivial chat turns are unchanged.
