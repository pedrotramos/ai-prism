### Added

- **Share with a custom expiry or no expiry.** The sharing dialog now offers
  the preset durations (7, 30, and 90 days), a custom duration in hours or days (up to the maximum set by the
  administrator in `sharing.maxExpiryDays`), and «Never». The API accepts `expiresIn: { value, unit: 'hours' | 'days' } | null`
  (`null` = never expires) on `POST /api/shares` and `PATCH /api/shares/:token`, and still accepts `expiresInDays`.
  «Never» stores `expires_at` NULL (migration 0031: the column is no longer NOT NULL and the validity functions treat
  NULL as current); the administrator can turn it off with `sharing.allowNeverExpire` (default: on). A
  share with no expiry is never swept by retention and appears as «Never expires» in the list.

### Changed

- **Sharing dialog tabs.** The selected tab gets a highlight bar flush with the divider (without the
  curve that appeared under the text), visible keyboard focus, and navigation by arrows, Home, and End (the ARIA
  tabs pattern), using theme tokens only.
