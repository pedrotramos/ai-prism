// Preloaded by `npm run dev` / `dev:server:local` (`node --import ./scripts/dev-env.mjs --watch server/appkit.ts`).
// .npmrc has omit=dev, which puts the npm lifecycle in production mode (NODE_ENV=production), and AppKit's local OBO
// middleware (the fake-token identity of a dev run) only exists outside production. A plain env prefix would not be
// cross-platform, so the dev scripts set it here, and any other explicit NODE_ENV (e.g. test) is kept; 'production' is what npm itself sets here, so it is replaced.
if (!process.env.NODE_ENV || process.env.NODE_ENV === 'production') process.env.NODE_ENV = 'development'
