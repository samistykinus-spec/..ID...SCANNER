import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { fileURLToPath } from "node:url";

const serverPath = fileURLToPath(new URL("../server.ts", import.meta.url));

test("operator login protects records and repeated scans alternate attendance", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "attendance-desk-"));
  const databasePath = join(directory, "attendance.sqlite");
  const password = "test-operator-password-2026";
  const encryptionKey = randomBytes(32).toString("base64");
  const priorDatabase = new DatabaseSync(databasePath);
  priorDatabase.exec(`
    CREATE TABLE people (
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
    CREATE TABLE events (
      id INTEGER PRIMARY KEY,
      person_id INTEGER NOT NULL REFERENCES people(id),
      action TEXT NOT NULL CHECK (action IN ('IN', 'OUT')),
      happened_at TEXT NOT NULL
    );
  `);
  priorDatabase.close();
  const child = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      PORT: "0",
      DB_PATH: databasePath,
      APP_ENCRYPTION_KEY: encryptionKey,
      OPERATOR_PASSWORD: password,
      NODE_ENV: "test",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  let errors = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => { output += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { errors += chunk; });

  t.after(async () => {
    if (child.exitCode === null) {
      child.kill();
      await once(child, "exit");
    }
    await rm(directory, { recursive: true, force: true });
  });

  const baseUrl = await new Promise((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error(`Server did not start. ${errors}`)), 10_000);
    child.stdout.on("data", () => {
      const port = output.match(/listening on port (\d+)/u)?.[1];
      if (port) {
        clearTimeout(deadline);
        resolve(`http://127.0.0.1:${port}`);
      }
    });
    child.once("error", (error) => {
      clearTimeout(deadline);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(deadline);
      reject(new Error(`Server exited with ${code}. ${errors}`));
    });
  });

  const unauthorized = await fetch(`${baseUrl}/api/events`);
  assert.equal(unauthorized.status, 401);

  for (const asset of ["/", "/app.js", "/vendor/tesseract.min.js", "/vendor/worker.min.js", "/vendor/tesseract-core/tesseract-core.wasm.js"]) {
    const response = await fetch(`${baseUrl}${asset}`);
    assert.equal(response.status, 200, `${asset} should be served locally`);
    if (asset === "/app.js") {
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.match(await response.text(), /invalid response for \$\{path\}/u);
    }
  }
  const homepage = await fetch(baseUrl);
  assert.match(await homepage.text(), /<script type="module" src="\/app\.js"><\/script>/u);

  const crossOrigin = await fetch(`${baseUrl}/api/login`, {
    method: "POST",
    headers: { Origin: "https://example.invalid", "Content-Type": "application/json" },
    body: JSON.stringify({ password }),
  });
  assert.equal(crossOrigin.status, 403);

  const login = await fetch(`${baseUrl}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.getSetCookie()[0].split(";")[0];

  const photoData = (suffix) => `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, suffix]).toString("base64")}`;
  const preview = async () => fetch(`${baseUrl}/api/scan-preview`, {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ idNumber: "12345678" }),
  });
  const scan = async (expectedAction, side) => fetch(`${baseUrl}/api/scans`, {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "Amina Wanjiku",
      idNumber: "12345678",
      expectedAction,
      photoData: photoData(side),
    }),
  });
  const arrivalPreview = await preview();
  assert.equal((await arrivalPreview.json()).nextAction, "IN");
  const arrival = await scan("IN", 0xd9);
  assert.equal(arrival.status, 201);
  const arrivalRecord = await arrival.json();
  assert.equal(arrivalRecord.action, "IN");
  assert.equal(arrivalRecord.photoSide, "FRONT");
  const openVisitResponse = await fetch(`${baseUrl}/api/events`, { headers: { Cookie: cookie } });
  const openVisits = await openVisitResponse.json();
  assert.equal(openVisits.visits.length, 1);
  assert.equal(openVisits.visits[0].entryAt, arrivalRecord.happenedAt);
  assert.equal(openVisits.visits[0].exitAt, null);
  assert.equal(openVisits.visits[0].exitId, null);
  assert.equal(openVisits.visits[0].entryPhotoAvailable, true);
  assert.equal(openVisits.summary.present, 1);
  const invalidScan = await fetch(`${baseUrl}/api/scans`, {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "Amina Wanjiku", idNumber: "123", expectedAction: "OUT", photoData: photoData(0xd9),
    }),
  });
  assert.equal(invalidScan.status, 400);
  const stalePreview = await scan("IN", 0xd8);
  assert.equal(stalePreview.status, 409);
  const departurePreview = await preview();
  assert.equal((await departurePreview.json()).nextAction, "OUT");
  const departure = await scan("OUT", 0xdd);
  assert.equal(departure.status, 201);
  const departureRecord = await departure.json();
  assert.equal(departureRecord.action, "OUT");
  assert.equal(departureRecord.photoSide, "BACK");

  const records = await fetch(`${baseUrl}/api/events`, { headers: { Cookie: cookie } });
  const result = await records.json();
  assert.equal(result.visits.length, 1);
  assert.equal(result.visits[0].id, arrivalRecord.id);
  assert.equal(result.visits[0].exitId, departureRecord.id);
  assert.equal(result.visits[0].entryAt, arrivalRecord.happenedAt);
  assert.equal(result.visits[0].exitAt, departureRecord.happenedAt);
  assert.equal(result.visits[0].entryPhotoAvailable, true);
  assert.equal(result.visits[0].exitPhotoAvailable, true);
  assert.equal(result.visits[0].name, "Amina Wanjiku");
  assert.equal(result.visits[0].idNumber, "12345678");
  assert.equal(result.summary.present, 0);

  const retrievedPhoto = await fetch(`${baseUrl}/api/photos/${departureRecord.id}`, { headers: { Cookie: cookie } });
  assert.equal(retrievedPhoto.status, 200);
  assert.equal(retrievedPhoto.headers.get("content-type"), "image/jpeg");
  assert.deepEqual(Buffer.from(await retrievedPhoto.arrayBuffer()), Buffer.from([0xff, 0xd8, 0xff, 0xdd]));
  const privatePhoto = await fetch(`${baseUrl}/api/photos/${departureRecord.id}`);
  assert.equal(privatePhoto.status, 401);

  const database = new DatabaseSync(databasePath);
  const storedPerson = database.prepare("SELECT encrypted_id FROM people").get();
  const storedPhoto = database.prepare("SELECT photo_ciphertext, photo_expires_at FROM events ORDER BY id DESC LIMIT 1").get();
  const storedValue = storedPerson.encrypted_id;
  assert.equal(Buffer.from(storedValue).toString("utf8").includes("12345678"), false);
  assert.notDeepEqual(Buffer.from(storedPhoto.photo_ciphertext), Buffer.from([0xff, 0xd8, 0xff, 0xdd]));
  assert.ok(new Date(storedPhoto.photo_expires_at).getTime() > Date.now() + 29 * 24 * 60 * 60 * 1000);
  database.prepare("UPDATE events SET photo_expires_at = ? WHERE id = ?")
    .run(new Date(Date.now() - 1000).toISOString(), departureRecord.id);
  const expiredPhoto = await fetch(`${baseUrl}/api/photos/${departureRecord.id}`, { headers: { Cookie: cookie } });
  assert.equal(expiredPhoto.status, 404);
  const present = await fetch(`${baseUrl}/api/present`, { headers: { Cookie: cookie } });
  assert.deepEqual((await present.json()).people, []);
  database.close();

  await fetch(`${baseUrl}/api/logout`, { method: "POST", headers: { Cookie: cookie } });
  const signedOut = await fetch(`${baseUrl}/api/events`, { headers: { Cookie: cookie } });
  assert.equal(signedOut.status, 401);
});

test("operator password changes verify the current password and persist across restarts", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "attendance-password-"));
  const databasePath = join(directory, "attendance.sqlite");
  const password = "initial-operator-password-2026";
  const newPassword = "replacement-operator-password-2026";
  const encryptionKey = randomBytes(32).toString("base64");
  const children = [];

  t.after(async () => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        const stopped = once(child, "exit");
        child.kill();
        await stopped;
      }
    }
    await rm(directory, { recursive: true, force: true });
  });

  const startServer = async () => {
    const child = spawn(process.execPath, [serverPath], {
      env: {
        ...process.env,
        PORT: "0",
        DB_PATH: databasePath,
        APP_ENCRYPTION_KEY: encryptionKey,
        OPERATOR_PASSWORD: password,
        NODE_ENV: "test",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(child);
    let output = "";
    let errors = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { output += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { errors += chunk; });

    const baseUrl = await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error(`Server did not start. ${errors}`)), 10_000);
      child.stdout.on("data", () => {
        const port = output.match(/listening on port (\d+)/u)?.[1];
        if (port) {
          clearTimeout(deadline);
          resolve(`http://127.0.0.1:${port}`);
        }
      });
      child.once("error", (error) => {
        clearTimeout(deadline);
        reject(error);
      });
      child.once("exit", (code) => {
        clearTimeout(deadline);
        reject(new Error(`Server exited with ${code}. ${errors}`));
      });
    });
    return { child, baseUrl };
  };

  let { child, baseUrl } = await startServer();
  const login = (candidate) => fetch(`${baseUrl}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: candidate }),
  });
  const unauthenticatedChange = await fetch(`${baseUrl}/api/password`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ currentPassword: password, newPassword }),
  });
  assert.equal(unauthenticatedChange.status, 401);
  const initialLogin = await login(password);
  assert.equal(initialLogin.status, 200);
  const cookie = initialLogin.headers.getSetCookie()[0].split(";")[0];

  const wrongCurrentPassword = await fetch(`${baseUrl}/api/password`, {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ currentPassword: "incorrect-password", newPassword }),
  });
  assert.equal(wrongCurrentPassword.status, 401);

  const shortNewPassword = await fetch(`${baseUrl}/api/password`, {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ currentPassword: password, newPassword: "short" }),
  });
  assert.equal(shortNewPassword.status, 400);

  const changePassword = await fetch(`${baseUrl}/api/password`, {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ currentPassword: password, newPassword }),
  });
  assert.equal(changePassword.status, 200);
  const existingSession = await fetch(`${baseUrl}/api/events`, { headers: { Cookie: cookie } });
  assert.equal(existingSession.status, 200);

  const stopped = once(child, "exit");
  child.kill();
  await stopped;
  ({ child, baseUrl } = await startServer());
  const oldLogin = await login(password);
  assert.equal(oldLogin.status, 401);
  const replacementLogin = await login(newPassword);
  assert.equal(replacementLogin.status, 200);
});
