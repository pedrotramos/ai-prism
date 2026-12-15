### Changed

- **Admin links moved into the account menu**: Observability and Costs (admins only) leave the sidebar nav and the collapsed rail and now sit in the menu that opens from the account button, with the pending-approvals badge on Observability and the active page marked. A small dot on the account button shows while approvals are waiting, so it is visible with the menu closed. The account button also gets a muted chevron (it flips while the menu is open) to show that it is clickable (`client/src/components/Sidebar.tsx`, `client/src/components/UserMenu.tsx`).
