# Store API

The API reads and updates the catalog JSON and accepts public product reviews. Without `GITHUB_TOKEN`, it edits the local `STORE_DATA_FILE`. When `GITHUB_TOKEN` is configured on the backend, catalog edits and reviews are committed to the configured GitHub data repository. The token must have contents read/write access to that repository and must never be placed in Flutter or website code.

Review emails are kept in `data/privateReviews.json`; only the reviewer's name and review are written to the public catalog.

## Local development

1. Copy `.env.example` to `.env` and set a unique `ADMIN_PASSWORD` with at least 16 characters.
2. Keep `STORE_DATA_FILE` pointed at `D:\Documents\Projects\clothes-data\storeData.json` (or use the example relative path when starting from this directory).
3. Run `npm run dev`.

The API listens on port 3001. `GET /api/store` is public. Catalog updates and deletes require the admin password as a bearer token. Public review submissions are rate limited.

For production, deploy this API over HTTPS, configure `ADMIN_PASSWORD`, `GITHUB_TOKEN`, `GITHUB_REPOSITORY`, `GITHUB_BRANCH`, and `CORS_ORIGINS`, and use persistent storage for private review emails. Never commit `.env` or private review data.
