### Removed

- **Dead code and an unused dependency**: six files that nothing imports are deleted (`HtmlDeckPreview.tsx`, `TemplateSlidePreview.tsx`, `useDeckHistory.ts`, `server/sourceAccess.ts` and the `shared/chartDerive.js` and `shared/chartProfile.js` re-export shims), together with the `lucide-static` dev dependency. No behaviour changes.
