### Fixed

- **Chat row actions no longer cover the title on a 390px touch screen under keyboard focus**: focusing an inactive (for example pinned) chat reveals four 44px actions; the title now reserves room for all of them (`client/src/components/Sidebar.tsx`), so a tap on the title still opens the chat. Desktop and the 44x44 touch targets are unchanged.
