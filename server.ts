import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createHmac, createCipheriv, createDecipheriv, randomBytes, scryptSync, timingSafeEqual, hkdfSync } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { createReadStream, mkdirSync, chmodSync } from "node:fs";
import { stat } from "node:fs/promises";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const publicRoot = join(root, "public");
const maxBodyBytes = 2 * 1024 * 1024;
const maxPhotoBytes = 1024 * 1024;
const photoRetentionMs = 30 * 24 * 60 * 60 * 1000;
const sessionLifetimeMs = 8 * 60 * 60 * 1000;
const loginWindowMs = 15 * 60 * 1000;
const maxLoginAttempts = 5;

type JsonBody = Record<string, unknown>;

interface AppConfig {
  initialPassword: string;
  encryptionKey: Buffer;
  databasePath: string;
  port: number;
  secureCookies: boolean;
}

interface EncryptedValue {
  ciphertext: Buffer;
  nonce: Buffer;
  tag: Buffer;
}

interface Asset {
  path: string;
  contentType: string;
  cacheControl?: string;
}

interface HttpError extends Error {
  status?: number;
}

function httpError(message: string, status: number): HttpError {
  return Object.assign(new Error(message), { status });
}

function isHttpError(error: unknown): error is HttpError & { status: number } {
  return error instanceof Error && "status" in error && typeof error.status === "number";
}

function readConfig(): AppConfig {
  const initialPassword = process.env.OPERATOR_PASSWORD ?? "";
  const encodedKey = process.env.APP_ENCRYPTION_KEY?.trim() ?? "";
  const encryptionKey = Buffer.from(encodedKey, "base64");
  const port = Number(process.env.PORT ?? 3000);

  if (initialPassword && (initialPassword.length < 12 || initialPassword.length > 256)) {
    throw new Error("OPERATOR_PASSWORD must be between 12 and 256 characters when initializing the database.");
  }
  if (encryptionKey.length !== 32 || encryptionKey.toString("base64") !== encodedKey) {
    throw new Error("APP_ENCRYPTION_KEY must be a base64-encoded 32-byte key.");
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("PORT must be an integer between 0 and 65535.");
  }

  return {
    initialPassword,
    encryptionKey,
    databasePath: resolve(process.env.DB_PATH ?? join(root, "data", "attendance.sqlite")),
    port,
    secureCookies: process.env.NODE_ENV === "production",
  };
}

function encrypt(value: string | Buffer, key: Buffer): EncryptedValue {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const input = Buffer.isBuffer(value) ? value : Buffer.from(value, "utf8");
  const ciphertext = Buffer.concat([cipher.update(input), cipher.final()]);
  return { ciphertext, nonce, tag: cipher.getAuthTag() };
}

function decryptBytes(ciphertext: unknown, nonce: unknown, tag: unknown, key: Buffer): Buffer {
  if (!(ciphertext instanceof Uint8Array) || !(nonce instanceof Uint8Array) || !(tag instanceof Uint8Array)) {
    throw new Error("Stored encrypted data is invalid.");
  }
  const decipher = createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function decrypt(ciphertext: unknown, nonce: unknown, tag: unknown, key: Buffer): string {
  return decryptBytes(ciphertext, nonce, tag, key).toString("utf8");
}

function sendJson(
  response: ServerResponse,
  status: number,
  data: unknown,
  headers: Record<string, string> = {},
): void {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...headers,
  });
  response.end(JSON.stringify(data));
}

function getCookie(request: IncomingMessage, name: string): string {
  const cookies = request.headers.cookie?.split(";") ?? [];
  for (const cookie of cookies) {
    const [key, ...value] = cookie.trim().split("=");
    if (key === name) return value.join("=");
  }
  return "";
}

async function readJson(request: IncomingMessage): Promise<JsonBody> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > maxBodyBytes) {
      throw httpError("Request body is too large.", 413);
    }
    chunks.push(bytes);
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("Request body must be a JSON object.");
    }
    return value as JsonBody;
  } catch {
    throw httpError("Request body must be a valid JSON object.", 400);
  }
}

function createDatabase(databasePath: string): DatabaseSync {
  mkdirSync(dirname(databasePath), { recursive: true, mode: 0o700 });
  const database = new DatabaseSync(databasePath);
  chmodSync(databasePath, 0o600);
  database.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS people (
      id INTEGER PRIMARY KEY,
      id_digest TEXT NOT NULL UNIQUE,
      encrypted_name BLOB NOT NULL,
      name_nonce BLOB NOT NULL,
      name_tag BLOB NOT NULL,
      encrypted_id BLOB NOT NULL,
      id_nonce BLOB NOT NULL,
      id_tag BLOB NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY,
      person_id INTEGER NOT NULL REFERENCES people(id),
      action TEXT NOT NULL CHECK (action IN ('IN', 'OUT')),
      happened_at TEXT NOT NULL,
      photo_ciphertext BLOB,
      photo_nonce BLOB,
      photo_tag BLOB,
      photo_expires_at TEXT
    );
    CREATE TABLE IF NOT EXISTS operator_credentials (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      password_salt BLOB NOT NULL,
      password_hash BLOB NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS events_person_latest ON events(person_id, id DESC);
    CREATE INDEX IF NOT EXISTS events_happened_at ON events(happened_at);
  `);
  const eventColumns = new Set(database.prepare("PRAGMA table_info(events)").all().map((column) => column.name));
  const photoColumns = [
    ["photo_ciphertext", "BLOB"],
    ["photo_nonce", "BLOB"],
    ["photo_tag", "BLOB"],
    ["photo_expires_at", "TEXT"],
  ];
  for (const [name, type] of photoColumns) {
    if (!eventColumns.has(name)) database.exec(`ALTER TABLE events ADD COLUMN ${name} ${type}`);
  }
  database.exec("CREATE INDEX IF NOT EXISTS events_photo_expiration ON events(photo_expires_at)");
  return database;
}

interface PasswordCredential {
  salt: Uint8Array;
  hash: Uint8Array;
}

function getPasswordCredential(database: DatabaseSync): PasswordCredential {
  const row = database.prepare(
    "SELECT password_salt, password_hash FROM operator_credentials WHERE id = 1",
  ).get();
  if (
    !row ||
    !(row.password_salt instanceof Uint8Array) ||
    row.password_salt.length !== 16 ||
    !(row.password_hash instanceof Uint8Array) ||
    row.password_hash.length !== 64
  ) {
    throw new Error("The operator password is not initialized correctly.");
  }
  return { salt: row.password_salt, hash: row.password_hash };
}

function saveOperatorPassword(database: DatabaseSync, password: string): void {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 64);
  database.prepare(`
    INSERT INTO operator_credentials (id, password_salt, password_hash, updated_at)
    VALUES (1, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      password_salt = excluded.password_salt,
      password_hash = excluded.password_hash,
      updated_at = excluded.updated_at
  `).run(salt, hash, new Date().toISOString());
}

function verifyPassword(password: string, credential: PasswordCredential): boolean {
  return timingSafeEqual(scryptSync(password, credential.salt, 64), credential.hash);
}

function initializeOperatorPassword(database: DatabaseSync, initialPassword: string): void {
  const credential = database.prepare("SELECT id FROM operator_credentials WHERE id = 1").get();
  if (credential) return;
  if (!initialPassword) {
    throw new Error("Set OPERATOR_PASSWORD to initialize the operator password for this database.");
  }
  saveOperatorPassword(database, initialPassword);
}

function purgeExpiredPhotos(database: DatabaseSync, now = new Date().toISOString()): void {
  database.prepare(`
    UPDATE events
    SET photo_ciphertext = NULL, photo_nonce = NULL, photo_tag = NULL
    WHERE photo_expires_at IS NOT NULL AND photo_expires_at <= ?
  `).run(now);
}

function createAppServer(config: AppConfig) {
  process.umask(0o077);
  const database = createDatabase(config.databasePath);
  initializeOperatorPassword(database, config.initialPassword);
  purgeExpiredPhotos(database);
  const photoCleanup = setInterval(() => purgeExpiredPhotos(database), 60 * 60 * 1000);
  photoCleanup.unref();
  const lookupKey = Buffer.from(hkdfSync("sha256", config.encryptionKey, Buffer.alloc(0), "attendance-id-lookup", 32));
  const sessions = new Map<string, number>();
  const loginAttempts = new Map<string, { count: number; until: number }>();

  const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("X-Frame-Options", "DENY");
    response.setHeader("Permissions-Policy", "camera=(self)");
    response.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self' data: blob:; " +
      "connect-src 'self'; worker-src 'self' blob:; media-src 'self' blob:; object-src 'none'; " +
      "base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    );

    try {
      const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
      const sessionToken = getCookie(request, "attendance_session");
      const sessionExpiry = sessions.get(sessionToken);
      const authenticated = Boolean(sessionToken && sessionExpiry && sessionExpiry > Date.now());
      if (sessionToken && !authenticated) sessions.delete(sessionToken);

      if (url.pathname.startsWith("/api/")) {
        if (request.method === "POST") {
          const origin = request.headers.origin;
          if (origin && new URL(origin).host !== request.headers.host) {
            sendJson(response, 403, { error: "Cross-origin requests are not allowed." });
            return;
          }
        }

        if (url.pathname === "/api/session" && request.method === "GET") {
          sendJson(response, 200, { authenticated });
          return;
        }

        if (url.pathname === "/api/login" && request.method === "POST") {
          const address = request.socket.remoteAddress ?? "unknown";
          const attempt = loginAttempts.get(address);
          if (attempt && attempt.until > Date.now() && attempt.count >= maxLoginAttempts) {
            sendJson(response, 429, { error: "Too many sign-in attempts. Try again in 15 minutes." });
            return;
          }
          const body = await readJson(request);
          const candidate = typeof body?.password === "string" ? body.password : "";
          const credential = getPasswordCredential(database);
          if (candidate.length > 256 || !verifyPassword(candidate, credential)) {
            const current = attempt && attempt.until > Date.now()
              ? attempt
              : { count: 0, until: Date.now() + loginWindowMs };
            current.count += 1;
            loginAttempts.set(address, current);
            sendJson(response, 401, { error: "Incorrect password." });
            return;
          }

          loginAttempts.delete(address);
          const token = randomBytes(32).toString("base64url");
          sessions.set(token, Date.now() + sessionLifetimeMs);
          const cookie = [
            `attendance_session=${token}`,
            "HttpOnly",
            "SameSite=Strict",
            "Path=/",
            `Max-Age=${Math.floor(sessionLifetimeMs / 1000)}`,
            ...(config.secureCookies ? ["Secure"] : []),
          ].join("; ");
          sendJson(response, 200, { authenticated: true }, { "Set-Cookie": cookie });
          return;
        }

        if (url.pathname === "/api/logout" && request.method === "POST") {
          sessions.delete(sessionToken);
          const cookie = [
            "attendance_session=",
            "HttpOnly",
            "SameSite=Strict",
            "Path=/",
            "Max-Age=0",
            ...(config.secureCookies ? ["Secure"] : []),
          ].join("; ");
          sendJson(response, 200, { authenticated: false }, { "Set-Cookie": cookie });
          return;
        }

        if (!authenticated) {
          sendJson(response, 401, { error: "Sign in to access attendance records." });
          return;
        }

        if (url.pathname === "/api/password" && request.method === "POST") {
          const body = await readJson(request);
          const currentPassword = typeof body.currentPassword === "string" ? body.currentPassword : "";
          const newPassword = typeof body.newPassword === "string" ? body.newPassword : "";
          if (newPassword.length < 12 || newPassword.length > 256) {
            sendJson(response, 400, { error: "The new password must be between 12 and 256 characters." });
            return;
          }
          const credential = getPasswordCredential(database);
          if (currentPassword.length > 256 || !verifyPassword(currentPassword, credential)) {
            sendJson(response, 401, { error: "The current password is incorrect." });
            return;
          }
          saveOperatorPassword(database, newPassword);
          for (const token of sessions.keys()) {
            if (token !== sessionToken) sessions.delete(token);
          }
          sendJson(response, 200, { updated: true });
          return;
        }

        if (url.pathname === "/api/events" && request.method === "GET") {
          const visits = database.prepare(`
            WITH arrivals AS (
              SELECT e.id AS entry_id, e.person_id, e.happened_at AS entry_at,
                     e.photo_expires_at AS entry_photo_expires_at,
                     ROW_NUMBER() OVER (PARTITION BY e.person_id ORDER BY e.id) AS visit_number
              FROM events e
              WHERE e.action = 'IN'
            ),
            departures AS (
              SELECT e.id AS exit_id, e.person_id, e.happened_at AS exit_at,
                     e.photo_expires_at AS exit_photo_expires_at,
                     ROW_NUMBER() OVER (PARTITION BY e.person_id ORDER BY e.id) AS visit_number
              FROM events e
              WHERE e.action = 'OUT'
            )
            SELECT arrivals.entry_id, arrivals.entry_at, arrivals.entry_photo_expires_at,
                   departures.exit_id, departures.exit_at, departures.exit_photo_expires_at,
                   people.encrypted_name, people.name_nonce, people.name_tag,
                   people.encrypted_id, people.id_nonce, people.id_tag
            FROM arrivals
            JOIN people ON people.id = arrivals.person_id
            LEFT JOIN departures
              ON departures.person_id = arrivals.person_id
              AND departures.visit_number = arrivals.visit_number
            ORDER BY arrivals.entry_id DESC
            LIMIT 500
          `).all().map((row) => ({
            id: row.entry_id,
            exitId: row.exit_id ?? null,
            name: decrypt(row.encrypted_name, row.name_nonce, row.name_tag, config.encryptionKey),
            idNumber: decrypt(row.encrypted_id, row.id_nonce, row.id_tag, config.encryptionKey),
            entryAt: row.entry_at,
            exitAt: row.exit_at ?? null,
            entryPhotoAvailable: Boolean(row.entry_photo_expires_at && row.entry_photo_expires_at > new Date().toISOString()),
            entryPhotoExpired: Boolean(row.entry_photo_expires_at && row.entry_photo_expires_at <= new Date().toISOString()),
            exitPhotoAvailable: Boolean(row.exit_photo_expires_at && row.exit_photo_expires_at > new Date().toISOString()),
            exitPhotoExpired: Boolean(row.exit_photo_expires_at && row.exit_photo_expires_at <= new Date().toISOString()),
          }));
          const summary = database.prepare(`
            WITH ranked AS (
              SELECT action, ROW_NUMBER() OVER (PARTITION BY person_id ORDER BY id DESC) AS position
              FROM events
            )
            SELECT
              (SELECT COUNT(*) FROM ranked WHERE position = 1 AND action = 'IN') AS present,
              (SELECT COUNT(*) FROM events WHERE substr(happened_at, 1, 10) = date('now')) AS scansToday
          `).get();
          sendJson(response, 200, { visits, summary });
          return;
        }

        if (url.pathname === "/api/present" && request.method === "GET") {
          const people = database.prepare(`
            SELECT p.encrypted_name, p.name_nonce, p.name_tag,
                   p.encrypted_id, p.id_nonce, p.id_tag, latest.happened_at
            FROM people p
            JOIN events latest ON latest.id = (
              SELECT id FROM events WHERE person_id = p.id ORDER BY id DESC LIMIT 1
            )
            WHERE latest.action = 'IN'
            ORDER BY latest.id DESC
            LIMIT 500
          `).all().map((row) => ({
            name: decrypt(row.encrypted_name, row.name_nonce, row.name_tag, config.encryptionKey),
            idNumber: decrypt(row.encrypted_id, row.id_nonce, row.id_tag, config.encryptionKey),
            checkedInAt: row.happened_at,
          }));
          sendJson(response, 200, { people });
          return;
        }

        if (url.pathname === "/api/scan-preview" && request.method === "POST") {
          const body = await readJson(request);
          const idNumber = typeof body?.idNumber === "string" ? body.idNumber.trim() : "";
          if (!/^\d{6,12}$/.test(idNumber)) {
            sendJson(response, 400, { error: "Enter a valid Kenyan ID number (6–12 digits)." });
            return;
          }
          const idDigest = createHmac("sha256", lookupKey).update(idNumber).digest("hex");
          const person = database.prepare("SELECT * FROM people WHERE id_digest = ?").get(idDigest);
          const lastAction = person
            ? database.prepare("SELECT action FROM events WHERE person_id = ? ORDER BY id DESC LIMIT 1").get(person.id)?.action
            : null;
          const nextAction = lastAction === "IN" ? "OUT" : "IN";
          sendJson(response, 200, {
            nextAction,
            name: person
              ? decrypt(person.encrypted_name, person.name_nonce, person.name_tag, config.encryptionKey)
              : "",
          });
          return;
        }

        const photoRoute = url.pathname.match(/^\/api\/photos\/(\d+)$/u);
        if (photoRoute && request.method === "GET") {
          const event = database.prepare(`
            SELECT photo_ciphertext, photo_nonce, photo_tag, photo_expires_at
            FROM events WHERE id = ?
          `).get(Number(photoRoute[1]));
          if (!event?.photo_ciphertext || !event.photo_expires_at || event.photo_expires_at <= new Date().toISOString()) {
            sendJson(response, 404, { error: "This card photo is no longer available." });
            return;
          }
          const image = decryptBytes(event.photo_ciphertext, event.photo_nonce, event.photo_tag, config.encryptionKey);
          response.writeHead(200, {
            "Content-Type": "image/jpeg",
            "Cache-Control": "no-store",
            "Content-Length": Buffer.byteLength(image),
            "Content-Disposition": 'inline; filename="attendance-card.jpg"',
          });
          response.end(image);
          return;
        }

        if (url.pathname === "/api/scans" && request.method === "POST") {
          const body = await readJson(request);
          const name = typeof body?.name === "string" ? body.name.trim().replace(/\s+/g, " ") : "";
          const idNumber = typeof body?.idNumber === "string" ? body.idNumber.trim() : "";
          const expectedAction = body?.expectedAction;
          const photoMatch = typeof body?.photoData === "string"
            ? body.photoData.match(/^data:image\/jpeg;base64,([A-Za-z0-9+/]+={0,2})$/u)
            : null;
          const photo = photoMatch ? Buffer.from(photoMatch[1], "base64") : null;
          if (name.length < 2 || name.length > 100 || /[\u0000-\u001f]/u.test(name)) {
            sendJson(response, 400, { error: "Enter a valid name (2–100 characters)." });
            return;
          }
          if (!/^\d{6,12}$/.test(idNumber)) {
            sendJson(response, 400, { error: "Enter a valid Kenyan ID number (6–12 digits)." });
            return;
          }
          if (expectedAction !== "IN" && expectedAction !== "OUT") {
            sendJson(response, 400, { error: "Confirm whether this scan is an arrival or departure." });
            return;
          }
          if (!photoMatch || !photo || photo.toString("base64") !== photoMatch[1] ||
              photo.length < 4 || photo.length > maxPhotoBytes ||
              photo[0] !== 0xff || photo[1] !== 0xd8 || photo[2] !== 0xff) {
            sendJson(response, 400, { error: "A JPEG card photo under 1 MB is required." });
            return;
          }

          const idDigest = createHmac("sha256", lookupKey).update(idNumber).digest("hex");
          const existing = database.prepare("SELECT id FROM people WHERE id_digest = ?").get(idDigest);
          const action = existing
            ? database.prepare("SELECT action FROM events WHERE person_id = ? ORDER BY id DESC LIMIT 1").get(existing.id)?.action === "IN"
              ? "OUT"
              : "IN"
            : "IN";
          if (action !== expectedAction) {
            sendJson(response, 409, { error: "This person’s attendance changed after the preview. Review the required ID side again." });
            return;
          }
          const happenedAt = new Date().toISOString();
          const photoExpiresAt = new Date(Date.now() + photoRetentionMs).toISOString();
          const encryptedName = encrypt(name, config.encryptionKey);
          const encryptedId = encrypt(idNumber, config.encryptionKey);
          const encryptedPhoto = encrypt(photo, config.encryptionKey);
          let personId = existing?.id;
          let eventId;

          database.exec("BEGIN");
          try {
            if (personId) {
              database.prepare(`
                UPDATE people
                SET encrypted_name = ?, name_nonce = ?, name_tag = ?,
                    encrypted_id = ?, id_nonce = ?, id_tag = ?
                WHERE id = ?
              `).run(
                encryptedName.ciphertext, encryptedName.nonce, encryptedName.tag,
                encryptedId.ciphertext, encryptedId.nonce, encryptedId.tag, personId,
              );
            } else {
              const inserted = database.prepare(`
                INSERT INTO people (
                  id_digest, encrypted_name, name_nonce, name_tag,
                  encrypted_id, id_nonce, id_tag, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
              `).run(
                idDigest,
                encryptedName.ciphertext, encryptedName.nonce, encryptedName.tag,
                encryptedId.ciphertext, encryptedId.nonce, encryptedId.tag, happenedAt,
              );
              personId = Number(inserted.lastInsertRowid);
            }
            const insertedEvent = database.prepare(`
              INSERT INTO events (
                person_id, action, happened_at, photo_ciphertext, photo_nonce, photo_tag, photo_expires_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?)
            `).run(
              personId, action, happenedAt,
              encryptedPhoto.ciphertext, encryptedPhoto.nonce, encryptedPhoto.tag, photoExpiresAt,
            );
            eventId = Number(insertedEvent.lastInsertRowid);
            database.exec("COMMIT");
          } catch (error) {
            database.exec("ROLLBACK");
            throw error;
          }

          sendJson(response, 201, { id: eventId, name, idNumber, action, happenedAt, photoSide: action === "IN" ? "FRONT" : "BACK" });
          return;
        }

        sendJson(response, 404, { error: "API endpoint not found." });
        return;
      }

      if (request.method !== "GET") {
        response.writeHead(405, { Allow: "GET" });
        response.end();
        return;
      }

      const asset = staticAsset(url.pathname);
      if (!asset) {
        response.writeHead(404);
        response.end("Not found");
        return;
      }
      const fileStat = await stat(asset.path).catch(() => null);
      if (!fileStat?.isFile()) {
        response.writeHead(404);
        response.end("Not found");
        return;
      }
      response.writeHead(200, {
        "Content-Type": asset.contentType,
        "Cache-Control": asset.cacheControl ?? "no-cache",
        "Content-Length": fileStat.size,
      });
      createReadStream(asset.path).pipe(response);
    } catch (error) {
      if (isHttpError(error)) {
        sendJson(response, error.status, { error: error.message });
        return;
      }
      console.error("Request failed:", error instanceof Error ? error.message : String(error));
      if (!response.headersSent) sendJson(response, 500, { error: "The request could not be completed." });
      else response.destroy();
    }
  });

  return { server, database, photoCleanup };
}

function staticAsset(pathname: string): Asset | null {
  const knownPublicFiles = new Map<string, [string, string]>([
    ["/", ["index.html", "text/html; charset=utf-8"]],
    ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
    ["/styles.css", ["styles.css", "text/css; charset=utf-8"]],
  ]);
  const knownFile = knownPublicFiles.get(pathname);
  if (knownFile) {
    const [file, contentType] = knownFile;
    return {
      path: join(publicRoot, file),
      contentType,
      ...(file === "app.js" ? { cacheControl: "no-store" } : {}),
    };
  }
  if (pathname === "/vendor/tesseract.min.js") {
    return { path: join(root, "node_modules/tesseract.js/dist/tesseract.min.js"), contentType: "text/javascript; charset=utf-8" };
  }
  if (pathname === "/vendor/worker.min.js") {
    return { path: join(root, "node_modules/tesseract.js/dist/worker.min.js"), contentType: "text/javascript; charset=utf-8" };
  }
  if (pathname === "/vendor/eng.traineddata.gz") {
    return {
      path: join(root, "node_modules/@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz"),
      contentType: "application/gzip",
      cacheControl: "public, max-age=31536000, immutable",
    };
  }
  const corePrefix = "/vendor/tesseract-core/";
  if (pathname.startsWith(corePrefix)) {
    const filename = pathname.slice(corePrefix.length);
    if (!/^tesseract-core(?:-[a-z]+)*\.wasm(?:\.js)?$/.test(filename)) return null;
    return {
      path: join(root, "node_modules/tesseract.js-core", filename),
      contentType: filename.endsWith(".wasm") ? "application/wasm" : "text/javascript; charset=utf-8",
    };
  }

  const candidate = resolve(publicRoot, `.${pathname}`);
  if (!candidate.startsWith(`${publicRoot}${sep}`)) return null;
  const contentTypes: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
  };
  const contentType = contentTypes[extname(candidate)];
  return contentType ? { path: candidate, contentType } : null;
}

try {
  const config = readConfig();
  const { server, database, photoCleanup } = createAppServer(config);
  server.listen(config.port, "0.0.0.0", () => {
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Could not determine the attendance app's listening port.");
    }
    console.log(`Attendance app listening on port ${address.port}`);
  });
  server.on("close", () => {
    clearInterval(photoCleanup);
    database.close();
  });
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
