### Fixed

- **The account menu receives focus when opened from the collapsed sidebar's avatar.** Opened by keyboard from the
  collapsed rail's avatar, the menu sits inside the preview drawer, which is still hidden on the first
  frame of the animation; the single `focus()` call landed on a hidden element and focus stayed outside the menu.
  Now focus is attempted for a few frames until it enters the menu. We also stabilized the e2e test for the collapsed
  avatar: with the pointer over the bar, the drawer covers the avatar and `click()` waited forever (it failed on the base's
  CI); the test now covers the pointer path (clicking where the drawer shows the account row) and the keyboard one.
