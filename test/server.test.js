import assert from "node:assert/strict";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import test from "node:test";
import { createAppServer } from "../server.ts";

function createTestDatabase(engine) {
  const query = async (text, values = []) => {
    const result = await engine.query(text, values);
    return { rows: result.rows };
  };
  return {
    query,
    async connect() {
      return { query, release() {} };
    },
  };
}

async function startServer(database, password, encryptionKey) {
  const app = createAppServer({
    initialPassword: password,
    encryptionKey,
    databaseUrl: "postgres://test",
    port: 0,
    secureCookies: false,
  }, database);
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  const address = app.server.address();
  assert.ok(address && typeof address !== "string");
  return {
    app,
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: async () => {
      if (!app.server.listening) return;
      const closed = once(app.server, "close");
      app.server.close();
      app.server.closeAllConnections();
      await closed;
    },
  };
}

test("operator login protects records and repeated scans alternate attendance", async () => {
  const engine = new PGlite();
  const database = createTestDatabase(engine);
  const password = "test-operator-password-2026";
  const encryptionKey = randomBytes(32);
  let running = await startServer(database, password, encryptionKey);
  try {
    const { baseUrl } = running;
    const currentSession = await fetch(`${baseUrl}/api/session`);
    assert.equal(currentSession.status, 200);
    assert.deepEqual(await currentSession.json(), { authenticated: false });

    const unauthorized = await fetch(`${baseUrl}/api/events`);
    assert.equal(unauthorized.status, 401);
    await unauthorized.text();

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
    await crossOrigin.text();

    const login = await fetch(`${baseUrl}/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.getSetCookie()[0].split(";")[0];
    const authenticatedSession = await fetch(`${baseUrl}/api/session`, { headers: { Cookie: cookie } });
    assert.deepEqual(await authenticatedSession.json(), { authenticated: true });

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
        name: "Amina Wanjiku",
        idNumber: "123",
        expectedAction: "OUT",
        photoData: photoData(0xd9),
      }),
    });
    assert.equal(invalidScan.status, 400);
    await invalidScan.text();
    const stalePreview = await scan("IN", 0xd8);
    assert.equal(stalePreview.status, 409);
    await stalePreview.text();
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
    await privatePhoto.text();

    const storedPerson = await engine.query("SELECT encrypted_id FROM people");
    assert.equal(Buffer.from(storedPerson.rows[0].encrypted_id).toString("utf8").includes("12345678"), false);
    const storedPhoto = await engine.query("SELECT photo_ciphertext, photo_expires_at FROM events ORDER BY id DESC LIMIT 1");
    assert.notDeepEqual(Buffer.from(storedPhoto.rows[0].photo_ciphertext), Buffer.from([0xff, 0xd8, 0xff, 0xdd]));
    assert.ok(new Date(storedPhoto.rows[0].photo_expires_at).getTime() > Date.now() + 29 * 24 * 60 * 60 * 1000);
    await engine.query("UPDATE events SET photo_expires_at = $1 WHERE id = $2", [
      new Date(Date.now() - 1000).toISOString(),
      departureRecord.id,
    ]);
    const expiredPhoto = await fetch(`${baseUrl}/api/photos/${departureRecord.id}`, { headers: { Cookie: cookie } });
    assert.equal(expiredPhoto.status, 404);
    await expiredPhoto.text();
    const present = await fetch(`${baseUrl}/api/present`, { headers: { Cookie: cookie } });
    assert.deepEqual((await present.json()).people, []);

    const logout = await fetch(`${baseUrl}/api/logout`, { method: "POST", headers: { Cookie: cookie } });
    await logout.text();
    const signedOut = await fetch(`${baseUrl}/api/events`, { headers: { Cookie: cookie } });
    assert.equal(signedOut.status, 401);
    await signedOut.text();
  } finally {
    await running.close();
    await engine.close();
  }
});

test("operator password changes persist across server instances", async () => {
  const engine = new PGlite();
  const database = createTestDatabase(engine);
  const password = "initial-operator-password-2026";
  const newPassword = "replacement-operator-password-2026";
  const encryptionKey = randomBytes(32);
  let running = await startServer(database, password, encryptionKey);
  try {
    const login = (candidate) => fetch(`${running.baseUrl}/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: candidate }),
    });
    const unauthenticatedChange = await fetch(`${running.baseUrl}/api/password`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ currentPassword: password, newPassword }),
    });
    assert.equal(unauthenticatedChange.status, 401);
    const initialLogin = await login(password);
    assert.equal(initialLogin.status, 200);
    const cookie = initialLogin.headers.getSetCookie()[0].split(";")[0];

    const wrongCurrentPassword = await fetch(`${running.baseUrl}/api/password`, {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ currentPassword: "incorrect-password", newPassword }),
    });
    assert.equal(wrongCurrentPassword.status, 401);
    const shortNewPassword = await fetch(`${running.baseUrl}/api/password`, {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ currentPassword: password, newPassword: "short" }),
    });
    assert.equal(shortNewPassword.status, 400);

    const changePassword = await fetch(`${running.baseUrl}/api/password`, {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ currentPassword: password, newPassword }),
    });
    assert.equal(changePassword.status, 200);
    const existingSession = await fetch(`${running.baseUrl}/api/events`, { headers: { Cookie: cookie } });
    assert.equal(existingSession.status, 200);

    await running.close();
    running = await startServer(database, password, encryptionKey);
    assert.equal((await login(password)).status, 401);
    assert.equal((await login(newPassword)).status, 200);
  } finally {
    await running.close();
    await engine.close();
  }
});
