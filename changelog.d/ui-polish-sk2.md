### Added

- **Unity Catalog skills, user side.** In Settings > Skills, each user sees the skills the administrator
  released and whether they have access to them in Unity Catalog (ok, no access, or not verified), and chooses each one's mode:
  **automatic** (the router may apply it), **manual** (appears in `/` and only runs when you choose it; it is the default for a
  newly released skill) or **disabled**. In the composer, a selector changes the mode for that chat only. Access is verified on
  each use with the user's own token (reading `SKILL.md` through the Files API; with no token or no clear response, the
  skill is not included), with a cache of up to 5 minutes, and the text that goes to the model is always the copy approved by the administrator.
  A skill whose `SKILL.md` carries `disable-model-invocation: true` never goes beyond manual. The response shows which Unity Catalog
  skill was applied and the approved version (sha256), recorded in the message. Same behavior on the three
  turn routes (chat, continue, and regenerate). Migration `0028_uc_skill_prefs` (`user_skill_prefs`, `chat_sessions.skill_modes`,
  `chat_messages.uc_skills`).
