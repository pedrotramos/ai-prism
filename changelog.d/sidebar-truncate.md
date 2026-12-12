### Fixed

- **Sidebar footer no longer wraps**: the signed-in email (and the display name above it) now stays on one line and ends in an ellipsis when it does not fit, with the full address in the tooltip. The "Powered by Databricks Unity Gateway" credit fits on one line at the drawer width in pt, en and es; a long custom credit text from Branding truncates with an ellipsis and a tooltip instead of wrapping (`client/src/components/Sidebar.tsx`).
