import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createHmac, createCipheriv, createDecipheriv, randomBytes, scryptSync, timingSafeEqual, hkdfSync } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "@neondatabase/serverless";

const root = dirname(fileURLToPath(import.meta.url));
const publicRoot = join(root, "public");
const maxBodyBytes = 2 * 1024 * 1024;
const maxPhotoBytes = 1024 * 1024;
const photoRetentionMs = 30 * 24 * 60 * 60 * 1000;
const sessionLifetimeMs = 8 * 60 * 60 * 1000;
const loginWindowMs = 15 * 60 * 1000;
const maxLoginAttempts = 5;

type JsonBody = Record<string, unknown>;
type SqlValue = string | number | boolean | Buffer | null;
type QueryResult<Row extends Record<string, unknown> = Record<string, unknown>> = { rows: Row[] };

interface SqlConnection {
  query<Row extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: SqlValue[],
  ): Promise<QueryResult<Row>>;
  release(): void;
}

export interface SqlDatabase {
  query<Row extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: SqlValue[],
  ): Promise<QueryResult<Row>>;
  connect(): Promise<SqlConnection>;
  end?(): Promise<void>;
}

interface AppConfig {
  initialPassword: string;
  encryptionKey: Buffer;
  databaseUrl: string;
  port: number;
  secureCookies: boolean;
}

interface EncryptedValue {
  ciphertext: Buffer;
  nonce: Buffer;
  tag: Buffer;
}

interface HttpError extends Error {
  status?: number;
}

interface RequestWithBody extends IncomingMessage {
  body?: unknown;
}

function httpError(message: string, status: number): HttpError {
  return Object.assign(new Error(message), { status });
}

function isHttpError(error: unknown): error is HttpError & { status: number } {
  return error instanceof Error && "status" in error && typeof error.status === "number";
}

export function readConfig(): AppConfig {
  const initialPassword = process.env.OPERATOR_PASSWORD ?? "";
  const encodedKey = process.env.APP_ENCRYPTION_KEY?.trim() ?? "";
  const encryptionKey = Buffer.from(encodedKey, "base64");
  const databaseUrl = process.env.DATABASE_URL?.trim() ?? "";
  const port = Number(process.env.PORT ?? 3000);

  if (initialPassword && (initialPassword.length < 12 || initialPassword.length > 256)) {
    throw new Error("OPERATOR_PASSWORD must be between 12 and 256 characters when initializing the database.");
  }
  if (encryptionKey.length !== 32 || encryptionKey.toString("base64") !== encodedKey) {
    throw new Error("APP_ENCRYPTION_KEY must be a base64-encoded 32-byte key.");
  }
  if (!databaseUrl) {
    throw new Error("Set DATABASE_URL to a Neon Postgres connection string.");
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("PORT must be an integer between 0 and 65535.");
  }

  return {
    initialPassword,
    encryptionKey,
    databaseUrl,
    port,
    secureCookies: process.env.NODE_ENV === "production" || process.env.VERCEL === "1",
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

async function readJson(request: RequestWithBody): Promise<JsonBody> {
  if (request.body !== undefined) {
    let value: unknown;
    try {
      value = typeof request.body === "string" ? JSON.parse(request.body) : request.body;
    } catch {
      throw httpError("Request body must be a valid JSON object.", 400);
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw httpError("Request body must be a JSON object.", 400);
    }
    if (Buffer.byteLength(JSON.stringify(value)) > maxBodyBytes) {
      throw httpError("Request body is too large.", 413);
    }
    return value as JsonBody;
  }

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

function createDatabasePool(connectionString: string): SqlDatabase {
  const pool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 5000 });
  return {
    async query<Row extends Record<string, unknown> = Record<string, unknown>>(text: string, values: SqlValue[] = []) {
      const result = await pool.query<Row>(text, values);
      return { rows: result.rows };
    },
    async connect() {
      const client = await pool.connect();
      return {
        async query<Row extends Record<string, unknown> = Record<string, unknown>>(text: string, values: SqlValue[] = []) {
          const result = await client.query<Row>(text, values);
          return { rows: result.rows };
        },
        release: () => client.release(),
      };
    },
    end: () => pool.end(),
  };
}

interface PasswordCredential {
  salt: Uint8Array;
  hash: Uint8Array;
}

async function initializeDatabase(database: SqlDatabase, initialPassword: string): Promise<void> {
  const statements = [
    `CREATE TABLE IF NOT EXISTS people (
      id BIGSERIAL PRIMARY KEY,
      id_digest TEXT NOT NULL UNIQUE,
      encrypted_name BYTEA NOT NULL,
      name_nonce BYTEA NOT NULL,
      name_tag BYTEA NOT NULL,
      encrypted_id BYTEA NOT NULL,
      id_nonce BYTEA NOT NULL,
      id_tag BYTEA NOT NULL,
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS events (
      id BIGSERIAL PRIMARY KEY,
      person_id BIGINT NOT NULL REFERENCES people(id),
      action TEXT NOT NULL CHECK (action IN ('IN', 'OUT')),
      happened_at TEXT NOT NULL,
      photo_ciphertext BYTEA,
      photo_nonce BYTEA,
      photo_tag BYTEA,
      photo_expires_at TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS operator_credentials (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      password_salt BYTEA NOT NULL,
      password_hash BYTEA NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS attendance_sessions (
      token_digest TEXT PRIMARY KEY,
      expires_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS login_attempts (
      address_digest TEXT PRIMARY KEY,
      count INTEGER NOT NULL,
      until TEXT NOT NULL
    )`,
    "CREATE INDEX IF NOT EXISTS events_person_latest ON events(person_id, id DESC)",
    "CREATE INDEX IF NOT EXISTS events_happened_at ON events(happened_at)",
    "CREATE INDEX IF NOT EXISTS events_photo_expiration ON events(photo_expires_at)",
    "CREATE INDEX IF NOT EXISTS attendance_sessions_expiration ON attendance_sessions(expires_at)",
  ];
  for (const statement of statements) await database.query(statement);

  const credential = await database.query("SELECT id FROM operator_credentials WHERE id = 1");
  if (credential.rows.length === 0) {
    if (!initialPassword) {
      throw new Error("Set OPERATOR_PASSWORD to initialize the operator password for this database.");
    }
    await saveOperatorPassword(database, initialPassword);
  }
}

async function getPasswordCredential(database: SqlDatabase): Promise<PasswordCredential> {
  const result = await database.query<{ password_salt: Uint8Array; password_hash: Uint8Array }>(
    "SELECT password_salt, password_hash FROM operator_credentials WHERE id = 1",
  );
  const row = result.rows[0];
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

async function saveOperatorPassword(database: SqlDatabase, password: string): Promise<void> {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 64);
  await database.query(`
    INSERT INTO operator_credentials (id, password_salt, password_hash, updated_at)
    VALUES (1, $1, $2, $3)
    ON CONFLICT(id) DO UPDATE SET
      password_salt = EXCLUDED.password_salt,
      password_hash = EXCLUDED.password_hash,
      updated_at = EXCLUDED.updated_at
  `, [salt, hash, new Date().toISOString()]);
}

function verifyPassword(password: string, credential: PasswordCredential): boolean {
  return timingSafeEqual(scryptSync(password, credential.salt, 64), credential.hash);
}

function digest(value: string, key: Buffer): string {
  return createHmac("sha256", key).update(value).digest("hex");
}

function numeric(value: unknown): number {
  const result = Number(value);
  if (!Number.isSafeInteger(result)) throw new Error("Stored numeric data is invalid.");
  return result;
}

function requestAddress(request: IncomingMessage): string {
  const forwarded = request.headers["x-forwarded-for"];
  const candidate = Array.isArray(forwarded) ? forwarded[0] : forwarded?.split(",")[0];
  return candidate?.trim() || request.socket.remoteAddress || "unknown";
}

function staticAsset(pathname: string): { path: string; contentType: string; cacheControl?: string } | null {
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
    return {
      path: join(root, "node_modules/tesseract.js/dist/tesseract.min.js"),
      contentType: "text/javascript; charset=utf-8",
    };
  }
  if (pathname === "/vendor/worker.min.js") {
    return {
      path: join(root, "node_modules/tesseract.js/dist/worker.min.js"),
      contentType: "text/javascript; charset=utf-8",
    };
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
    if (!/^tesseract-core(?:-[a-z]+)*\.wasm(?:\.js)?$/u.test(filename)) return null;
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

export function createAppServer(config: AppConfig, database = createDatabasePool(config.databaseUrl)) {
  const lookupKey = Buffer.from(hkdfSync("sha256", config.encryptionKey, Buffer.alloc(0), "attendance-id-lookup", 32));
  let initialization: Promise<void> | undefined;
  let lastPhotoPurge = 0;

  const initialize = () => {
    initialization ??= initializeDatabase(database, config.initialPassword).catch((error: unknown) => {
      initialization = undefined;
      throw error;
    });
    return initialization;
  };

  const handleRequest = async (request: RequestWithBody, response: ServerResponse, serveStatic = true) => {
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
      if (!url.pathname.startsWith("/api/")) {
        if (!serveStatic) {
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
        return;
      }

      await initialize();
      if (Date.now() - lastPhotoPurge > 60 * 60 * 1000) {
        await database.query(`
          UPDATE events
          SET photo_ciphertext = NULL, photo_nonce = NULL, photo_tag = NULL
          WHERE photo_expires_at IS NOT NULL AND photo_expires_at <= $1
        `, [new Date().toISOString()]);
        lastPhotoPurge = Date.now();
      }

      const sessionToken = getCookie(request, "attendance_session");
      const sessionDigest = sessionToken ? digest(sessionToken, lookupKey) : "";
      const sessionResult = sessionDigest
        ? await database.query<{ expires_at: string }>(
          "SELECT expires_at FROM attendance_sessions WHERE token_digest = $1",
          [sessionDigest],
        )
        : { rows: [] };
      const sessionExpiry = sessionResult.rows[0]?.expires_at;
      const authenticated = Boolean(sessionExpiry && Date.parse(sessionExpiry) > Date.now());
      if (sessionDigest && !authenticated) {
        await database.query("DELETE FROM attendance_sessions WHERE token_digest = $1", [sessionDigest]);
      }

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
        const addressDigest = digest(requestAddress(request), lookupKey);
        const attemptResult = await database.query<{ count: number; until: string }>(
          "SELECT count, until FROM login_attempts WHERE address_digest = $1",
          [addressDigest],
        );
        const attempt = attemptResult.rows[0];
        if (attempt && Date.parse(attempt.until) > Date.now() && numeric(attempt.count) >= maxLoginAttempts) {
          sendJson(response, 429, { error: "Too many sign-in attempts. Try again in 15 minutes." });
          return;
        }

        const body = await readJson(request);
        const candidate = typeof body.password === "string" ? body.password : "";
        const credential = await getPasswordCredential(database);
        if (candidate.length > 256 || !verifyPassword(candidate, credential)) {
          await database.query(`
            INSERT INTO login_attempts (address_digest, count, until)
            VALUES ($1, 1, $2)
            ON CONFLICT (address_digest) DO UPDATE SET
              count = CASE
                WHEN login_attempts.until > $2 THEN login_attempts.count + 1
                ELSE 1
              END,
              until = CASE
                WHEN login_attempts.until > $2 THEN login_attempts.until
                ELSE $2
              END
          `, [addressDigest, new Date(Date.now() + loginWindowMs).toISOString()]);
          sendJson(response, 401, { error: "Incorrect password." });
          return;
        }

        await database.query("DELETE FROM login_attempts WHERE address_digest = $1", [addressDigest]);
        const token = randomBytes(32).toString("base64url");
        const expiresAt = new Date(Date.now() + sessionLifetimeMs).toISOString();
        await database.query(
          "INSERT INTO attendance_sessions (token_digest, expires_at) VALUES ($1, $2)",
          [digest(token, lookupKey), expiresAt],
        );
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
        if (sessionDigest) {
          await database.query("DELETE FROM attendance_sessions WHERE token_digest = $1", [sessionDigest]);
        }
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
        const credential = await getPasswordCredential(database);
        if (currentPassword.length > 256 || !verifyPassword(currentPassword, credential)) {
          sendJson(response, 401, { error: "The current password is incorrect." });
          return;
        }
        await saveOperatorPassword(database, newPassword);
        await database.query("DELETE FROM attendance_sessions WHERE token_digest <> $1", [sessionDigest]);
        sendJson(response, 200, { updated: true });
        return;
      }

      if (url.pathname === "/api/events" && request.method === "GET") {
        const visitsResult = await database.query(`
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
        `);
        const now = new Date().toISOString();
        const visits = visitsResult.rows.map((row) => ({
          id: numeric(row.entry_id),
          exitId: row.exit_id === null ? null : numeric(row.exit_id),
          name: decrypt(row.encrypted_name, row.name_nonce, row.name_tag, config.encryptionKey),
          idNumber: decrypt(row.encrypted_id, row.id_nonce, row.id_tag, config.encryptionKey),
          entryAt: row.entry_at,
          exitAt: row.exit_at ?? null,
          entryPhotoAvailable: Boolean(row.entry_photo_expires_at && String(row.entry_photo_expires_at) > now),
          entryPhotoExpired: Boolean(row.entry_photo_expires_at && String(row.entry_photo_expires_at) <= now),
          exitPhotoAvailable: Boolean(row.exit_photo_expires_at && String(row.exit_photo_expires_at) > now),
          exitPhotoExpired: Boolean(row.exit_photo_expires_at && String(row.exit_photo_expires_at) <= now),
        }));
        const summaryResult = await database.query<{ present: number; scans_today: number }>(`
          WITH ranked AS (
            SELECT action, ROW_NUMBER() OVER (PARTITION BY person_id ORDER BY id DESC) AS position
            FROM events
          )
          SELECT
            (SELECT COUNT(*) FROM ranked WHERE position = 1 AND action = 'IN')::INTEGER AS present,
            (SELECT COUNT(*) FROM events
             WHERE (happened_at::timestamptz AT TIME ZONE 'UTC')::date =
                   (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date)::INTEGER AS scans_today
        `);
        const summary = summaryResult.rows[0];
        sendJson(response, 200, {
          visits,
          summary: { present: numeric(summary?.present ?? 0), scansToday: numeric(summary?.scans_today ?? 0) },
        });
        return;
      }

      if (url.pathname === "/api/present" && request.method === "GET") {
        const result = await database.query(`
          SELECT p.encrypted_name, p.name_nonce, p.name_tag,
                 p.encrypted_id, p.id_nonce, p.id_tag, latest.happened_at
          FROM people p
          JOIN events latest ON latest.id = (
            SELECT id FROM events WHERE person_id = p.id ORDER BY id DESC LIMIT 1
          )
          WHERE latest.action = 'IN'
          ORDER BY latest.id DESC
          LIMIT 500
        `);
        const people = result.rows.map((row) => ({
          name: decrypt(row.encrypted_name, row.name_nonce, row.name_tag, config.encryptionKey),
          idNumber: decrypt(row.encrypted_id, row.id_nonce, row.id_tag, config.encryptionKey),
          checkedInAt: row.happened_at,
        }));
        sendJson(response, 200, { people });
        return;
      }

      if (url.pathname === "/api/scan-preview" && request.method === "POST") {
        const body = await readJson(request);
        const idNumber = typeof body.idNumber === "string" ? body.idNumber.trim() : "";
        if (!/^\d{6,12}$/u.test(idNumber)) {
          sendJson(response, 400, { error: "Enter a valid Kenyan ID number (6–12 digits)." });
          return;
        }
        const idDigest = digest(idNumber, lookupKey);
        const personResult = await database.query<{
          id: string;
          encrypted_name: Uint8Array;
          name_nonce: Uint8Array;
          name_tag: Uint8Array;
        }>(
          "SELECT id, encrypted_name, name_nonce, name_tag FROM people WHERE id_digest = $1",
          [idDigest],
        );
        const person = personResult.rows[0];
        const lastActionResult = person
          ? await database.query<{ action: string }>(
            "SELECT action FROM events WHERE person_id = $1 ORDER BY id DESC LIMIT 1",
            [person.id],
          )
          : { rows: [] };
        const nextAction = lastActionResult.rows[0]?.action === "IN" ? "OUT" : "IN";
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
        const eventResult = await database.query<{
          photo_ciphertext: Uint8Array | null;
          photo_nonce: Uint8Array | null;
          photo_tag: Uint8Array | null;
          photo_expires_at: string | null;
        }>(`
          SELECT photo_ciphertext, photo_nonce, photo_tag, photo_expires_at
          FROM events WHERE id = $1
        `, [photoRoute[1]]);
        const event = eventResult.rows[0];
        if (
          !event?.photo_ciphertext ||
          !event.photo_nonce ||
          !event.photo_tag ||
          !event.photo_expires_at ||
          event.photo_expires_at <= new Date().toISOString()
        ) {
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
        const name = typeof body.name === "string" ? body.name.trim().replace(/\s+/gu, " ") : "";
        const idNumber = typeof body.idNumber === "string" ? body.idNumber.trim() : "";
        const expectedAction = body.expectedAction;
        const photoMatch = typeof body.photoData === "string"
          ? body.photoData.match(/^data:image\/jpeg;base64,([A-Za-z0-9+/]+={0,2})$/u)
          : null;
        const photo = photoMatch ? Buffer.from(photoMatch[1], "base64") : null;
        if (name.length < 2 || name.length > 100 || /[\u0000-\u001f]/u.test(name)) {
          sendJson(response, 400, { error: "Enter a valid name (2–100 characters)." });
          return;
        }
        if (!/^\d{6,12}$/u.test(idNumber)) {
          sendJson(response, 400, { error: "Enter a valid Kenyan ID number (6–12 digits)." });
          return;
        }
        if (expectedAction !== "IN" && expectedAction !== "OUT") {
          sendJson(response, 400, { error: "Confirm whether this scan is an arrival or departure." });
          return;
        }
        if (
          !photoMatch ||
          !photo ||
          photo.toString("base64") !== photoMatch[1] ||
          photo.length < 4 ||
          photo.length > maxPhotoBytes ||
          photo[0] !== 0xff ||
          photo[1] !== 0xd8 ||
          photo[2] !== 0xff
        ) {
          sendJson(response, 400, { error: "A JPEG card photo under 1 MB is required." });
          return;
        }

        const idDigest = digest(idNumber, lookupKey);
        const client = await database.connect();
        let eventId: number;
        let action: "IN" | "OUT";
        try {
          await client.query("BEGIN");
          await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [idDigest]);
          const existingResult = await client.query<{ id: string }>(
            "SELECT id FROM people WHERE id_digest = $1",
            [idDigest],
          );
          const existing = existingResult.rows[0];
          const lastActionResult = existing
            ? await client.query<{ action: string }>(
              "SELECT action FROM events WHERE person_id = $1 ORDER BY id DESC LIMIT 1",
              [existing.id],
            )
            : { rows: [] };
          action = lastActionResult.rows[0]?.action === "IN" ? "OUT" : "IN";
          if (action !== expectedAction) {
            await client.query("ROLLBACK");
            sendJson(response, 409, { error: "This person’s attendance changed after the preview. Review the required ID side again." });
            return;
          }

          const happenedAt = new Date().toISOString();
          const photoExpiresAt = new Date(Date.now() + photoRetentionMs).toISOString();
          const encryptedName = encrypt(name, config.encryptionKey);
          const encryptedId = encrypt(idNumber, config.encryptionKey);
          const encryptedPhoto = encrypt(photo, config.encryptionKey);
          const personResult = await client.query<{ id: string }>(`
            INSERT INTO people (
              id_digest, encrypted_name, name_nonce, name_tag,
              encrypted_id, id_nonce, id_tag, created_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
            ON CONFLICT (id_digest) DO UPDATE SET
              encrypted_name = EXCLUDED.encrypted_name,
              name_nonce = EXCLUDED.name_nonce,
              name_tag = EXCLUDED.name_tag,
              encrypted_id = EXCLUDED.encrypted_id,
              id_nonce = EXCLUDED.id_nonce,
              id_tag = EXCLUDED.id_tag
            RETURNING id
          `, [
            idDigest,
            encryptedName.ciphertext,
            encryptedName.nonce,
            encryptedName.tag,
            encryptedId.ciphertext,
            encryptedId.nonce,
            encryptedId.tag,
            happenedAt,
          ]);
          const personId = personResult.rows[0]?.id;
          if (!personId) throw new Error("Could not save the scanned person.");
          const eventResult = await client.query<{ id: string }>(`
            INSERT INTO events (
              person_id, action, happened_at, photo_ciphertext, photo_nonce, photo_tag, photo_expires_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7)
            RETURNING id
          `, [
            personId,
            action,
            happenedAt,
            encryptedPhoto.ciphertext,
            encryptedPhoto.nonce,
            encryptedPhoto.tag,
            photoExpiresAt,
          ]);
          const insertedEventId = eventResult.rows[0]?.id;
          if (!insertedEventId) throw new Error("Could not save the attendance event.");
          eventId = numeric(insertedEventId);
          await client.query("COMMIT");
          sendJson(response, 201, {
            id: eventId,
            name,
            idNumber,
            action,
            happenedAt,
            photoSide: action === "IN" ? "FRONT" : "BACK",
          });
          return;
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }
      }

      sendJson(response, 404, { error: "API endpoint not found." });
    } catch (error) {
      if (isHttpError(error)) {
        sendJson(response, error.status, { error: error.message });
        return;
      }
      console.error("Request failed:", error instanceof Error ? error.message : String(error));
      if (!response.headersSent) sendJson(response, 500, { error: "The request could not be completed." });
      else response.destroy();
    }
  };

  const server = createServer((request, response) => {
    void handleRequest(request, response);
  });
  server.on("close", () => {
    void database.end?.();
  });

  return { server, handleRequest, database };
}

const mainPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (mainPath === fileURLToPath(import.meta.url)) {
  try {
    const config = readConfig();
    const { server } = createAppServer(config);
    server.listen(config.port, "0.0.0.0", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Could not determine the attendance app's listening port.");
      }
      console.log(`Attendance app listening on port ${address.port}`);
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
