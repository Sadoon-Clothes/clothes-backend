# Store API

The API reads and updates the catalog JSON and accepts public product reviews. Without `GITHUB_TOKEN`, it edits the local `STORE_DATA_FILE`. When `GITHUB_TOKEN` is configured on the backend, catalog edits and reviews are committed to the configured GitHub data repository. The token must have contents read/write access to that repository and must never be placed in Flutter or website code.

Review emails are kept in `data/privateReviews.json` locally; only the reviewer's name and review are written to the public catalog. Vercel uses `/tmp/privateReviews.json`, which is temporary and is not durable storage.

## Local development

1. Copy `.env.example` to `.env` and set a unique `ADMIN_PASSWORD` with at least 16 characters.
2. Keep `STORE_DATA_FILE` pointed at `D:\Documents\Projects\clothes-data\storeData.json` (or use the example relative path when starting from this directory).
3. Run `npm run dev`.

The API listens on port 3001. `GET /api/store` is public. Catalog updates and deletes require the admin password as a bearer token. Public review submissions are rate limited.

`POST /api/analytics/visit` records a page visit and optional product ID. The website sends a random browser ID; the API stores only its SHA-256 hash for a unique browser count. `GET /api/analytics` returns the visitor and per-product view totals and requires the admin password. Locally, totals are saved in `data/analytics.json`. On Vercel, the API stores them in `analytics.json` in the configured GitHub data repository, so `GITHUB_TOKEN` must have contents write access. Product views count each visit to a product page; unique visitors count browsers, not verified individual people.

`POST /api/images` accepts an authenticated WebP image up to 3 MiB and stores it in the `pics/` directory of the configured GitHub data repository. It returns a public image URL for the Flutter manager to insert into the catalog.

## Vercel deployment

The `api/index.js` function and `vercel.json` rewrites expose the API routes on Vercel without starting a long-running HTTP server. The public catalog is read directly from the configured GitHub data repository when `GITHUB_TOKEN` is absent. Set these Vercel environment variables to enable management and public review submissions:

- `ADMIN_PASSWORD`: unique password with at least 16 characters.
- `GITHUB_TOKEN`: backend-only token with contents read/write access to the data repository.
- `GITHUB_REPOSITORY`, `GITHUB_BRANCH`, and `GITHUB_FILE_PATH` if the defaults do not match the data repository.
- `CORS_ORIGINS`: optional comma-separated website origins; if unset on Vercel, the API allows cross-origin requests. No cookies are used, and admin writes still require the password.
- `PUBLIC_API_BASE_URL`: public base URL of this API, defaulting to `https://clothes-backend-three.vercel.app/api`. Set it to `http://localhost:3001/api` for local image previews. Uploaded images stay in the private GitHub repository and are streamed through the API.

Vercel's `/tmp` storage is ephemeral. Use a durable private database or storage service if review email addresses need to be retained. Never commit `.env`, GitHub tokens, admin passwords, or private review data.
