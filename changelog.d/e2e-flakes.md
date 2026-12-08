### Fixed

- **Two flaky E2E specs**: `qa-mobile-tools-44` measured a Tools button the chat route had already replaced (it renders the composer in the welcome layout, then in the thread layout), and `mcp-apps` "a fourth View" clicked the next placeholder while the opened View was still growing from 240 to its reported height. Both now wait for the real condition (a settled box, a View at its reported height).
