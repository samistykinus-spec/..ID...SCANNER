# Attendance Desk

A self-hosted attendance website for scanning Kenyan ID cards. Operators can use a camera or upload a card image; English OCR runs locally in the browser. The operator must review and confirm the extracted name and ID number before recording attendance. A person's scans alternate between arrival and departure: the arrival photo is recorded as the **front**, and the departure photo as the **back**. Both events are linked by the ID number. If the back does not yield a readable number, the operator can search currently checked-in people and select the match.

## Run locally

Requires Node.js 24 or newer and a Neon Postgres database. The server and browser source are TypeScript; `npm start` builds and type-checks them before launching.

```sh
npm install
export OPERATOR_PASSWORD="replace-with-a-long-unique-password"
# Generate once with: openssl rand -base64 32
export APP_ENCRYPTION_KEY="paste-the-saved-32-byte-base64-key-here"
export DATABASE_URL="paste-your-Neon-connection-string-here"
npm start
```

Open [http://localhost:3000](http://localhost:3000). Camera access works on `localhost`; other devices and deployed servers need HTTPS. `OPERATOR_PASSWORD` initializes access on the first run and must contain at least 12 characters. Operators can later change it from the dashboard after verifying the current password. Create a Neon project and use its pooled connection string for `DATABASE_URL`.

The app encrypts names, ID numbers, and front/back photos with AES-256-GCM before storing them in Neon; it uses a keyed digest only to match repeat scans. Operator passwords are stored as salted scrypt hashes, and sessions and login rate limits persist in the database. Images are resized and compressed in the browser, then sent to the server only when the operator confirms the attendance event. Operators can view saved images from the attendance log. Images are automatically deleted 30 days after the scan; the attendance event itself remains.

**Keep `APP_ENCRYPTION_KEY` secret and back it up separately from the database.** If the key is lost, stored names, ID numbers, and photos cannot be decrypted. The app requires the encryption key on every start and requires `OPERATOR_PASSWORD` only when initializing a database that has no operator password yet. Once changed, the database password hash is authoritative.

## Shared deployment

Deploy this app with a shared Neon Postgres database so multiple devices use the same attendance log. The Vercel functions and static files are configured in [`vercel.json`](./vercel.json); set `NODE_ENV=production` so session cookies are marked `Secure`. Do not expose the app over public plain HTTP.

For Vercel, connect a Neon database to the project and configure `DATABASE_URL`, `APP_ENCRYPTION_KEY`, and `OPERATOR_PASSWORD` in the Vercel project settings. `DATABASE_URL` is the Neon pooled connection string. Generate `APP_ENCRYPTION_KEY` once and keep it stable. The first request initializes the database and operator password. Deploy from the project root so Vercel uses the included function and build configuration. Vercel automatically marks the session cookie secure. After deployment, opening `/api/session` should return JSON such as `{"authenticated":false}`, not a 404.

For a container-capable Node host, build from the included [`Dockerfile`](./Dockerfile) and configure the same environment variables. The included [`render.yaml`](./render.yaml) can deploy the Node server, but requires a Neon database connection string and uses a paid Render service plan.

This starter uses one shared operator password, not individual accounts or role-based access. OCR is best-effort: Kenyan ID layouts and image quality vary, so operators must check every extracted value and confirm the indicated front/back side against the card. A stale preview is rejected if another scan changes the person's status before saving. The attendance log shows the latest 500 visits, pairing each arrival with its next departure; an open visit has a blank exit time until the back-side scan is recorded. The dashboard shows up to 500 currently present people, while summary totals include all attendance scans.

## Tests

```sh
npm test
```
