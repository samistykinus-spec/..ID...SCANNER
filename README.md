# Attendance Desk

A self-hosted attendance website for scanning Kenyan ID cards. Operators can use a camera or upload a card image; English OCR runs locally in the browser. The operator must review and confirm the extracted name and ID number before recording attendance. A person's scans alternate between arrival and departure: the arrival photo is recorded as the **front**, and the departure photo as the **back**. Both events are linked by the ID number. If the back does not yield a readable number, the operator can search currently checked-in people and select the match.

## Run locally

Requires Node.js 24 or newer. The server and browser source are TypeScript; `npm start` builds and type-checks them before launching.

```sh
npm install
export OPERATOR_PASSWORD="replace-with-a-long-unique-password"
# Generate once with: openssl rand -base64 32
export APP_ENCRYPTION_KEY="paste-the-saved-32-byte-base64-key-here"
npm start
```

Open [http://localhost:3000](http://localhost:3000). Camera access works on `localhost`; other devices and deployed servers need HTTPS. `OPERATOR_PASSWORD` initializes access on the first run and must contain at least 12 characters. Operators can later change it from the dashboard after verifying the current password.

The SQLite database is created at `data/attendance.sqlite` by default. Change its location with `DB_PATH`, or the listening port with `PORT`. The app encrypts names, ID numbers, and front/back photos in SQLite using AES-256-GCM; it uses a keyed digest only to match repeat scans. Operator passwords are stored as salted scrypt hashes and changes persist in SQLite. Images are resized and compressed in the browser, then sent to the server only when the operator confirms the attendance event. Operators can view saved images from the attendance log. Images are automatically deleted 30 days after the scan; the attendance event itself remains.

**Keep `APP_ENCRYPTION_KEY` secret and back it up separately from the database.** If the key is lost, the stored names and ID numbers cannot be decrypted. The app requires the encryption key on every start and requires `OPERATOR_PASSWORD` only when initializing a database that has no operator password yet. Once changed, the database password hash is authoritative; keep the database on persistent storage.

## Shared deployment

Deploy this app on one server for multiple devices to share the same SQLite attendance log. Put it behind an HTTPS reverse proxy, set `NODE_ENV=production` so session cookies are marked `Secure`, and keep the SQLite file and encryption key in protected persistent storage. Do not expose the app over public plain HTTP.

Vercel static hosting cannot run this app's API: the UI and `/api/*` routes are served by the same Node process. For a container-capable Node host, build from the included `Dockerfile`, mount a persistent volume at `/var/data`, and expose the port supplied through `PORT`. Configure `APP_ENCRYPTION_KEY` and `OPERATOR_PASSWORD` as host secrets; the latter is only used when initializing a new database. Point the site's domain to this Node service rather than the Vercel static deployment.

For Render, connect this repository as a Blueprint using [`render.yaml`](./render.yaml). Set the prompted `OPERATOR_PASSWORD` to a unique password of at least 12 characters; Render generates the encryption key and provisions persistent storage. After deployment, use the Render service URL (or move your custom domain to it), not the Vercel static-site URL.

This starter uses one shared operator password, not individual accounts or role-based access. OCR is best-effort: Kenyan ID layouts and image quality vary, so operators must check every extracted value and confirm the indicated front/back side against the card. A stale preview is rejected if another scan changes the person's status before saving. The attendance log shows the latest 500 visits, pairing each arrival with its next departure; an open visit has a blank exit time until the back-side scan is recorded. The dashboard shows up to 500 currently present people, while summary totals include all attendance scans.

## Tests

```sh
npm test
```
