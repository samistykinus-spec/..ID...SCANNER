import type {} from "tesseract.js";

declare global {
  interface Window {
    Tesseract: {
    createWorker(
      language: string,
      oem: number,
      options: {
        workerPath: string;
        corePath: string;
        langPath: string;
        gzip: boolean;
        logger: (progress: { status: string; progress: number }) => void;
      },
    ): Promise<OcrWorker>;
    };
  }
}

type AttendanceAction = "IN" | "OUT";
type PhotoSide = "FRONT" | "BACK";

interface OcrWorker {
  recognize(image: Blob): Promise<{ data: { text: string } }>;
  terminate(): Promise<unknown>;
}

interface AttendanceVisit {
  id: number;
  exitId: number | null;
  name: string;
  idNumber: string;
  entryAt: string;
  exitAt: string | null;
  entryPhotoAvailable: boolean;
  entryPhotoExpired: boolean;
  exitPhotoAvailable: boolean;
  exitPhotoExpired: boolean;
}

interface PresentPerson {
  name: string;
  idNumber: string;
  checkedInAt: string;
}

interface SessionResult {
  authenticated: boolean;
}

interface PasswordChangeResult {
  updated: boolean;
}

interface VisitsResult {
  visits: AttendanceVisit[];
  summary: { present: number; scansToday: number };
}

interface PresentResult {
  people: PresentPerson[];
}

interface ScanPreviewResult {
  nextAction: AttendanceAction;
  name: string;
}

interface ScanResult {
  id: number;
  name: string;
  action: AttendanceAction;
  photoSide: PhotoSide;
}

type ApiOptions = Omit<RequestInit, "headers"> & { headers?: Record<string, string> };

const elementTypes = {
  "login-view": HTMLElement,
  "workspace-view": HTMLElement,
  "login-form": HTMLFormElement,
  "login-message": HTMLParagraphElement,
  "password-settings-button": HTMLButtonElement,
  "logout-button": HTMLButtonElement,
  "start-camera-button": HTMLButtonElement,
  "capture-button": HTMLButtonElement,
  "camera-video": HTMLVideoElement,
  "camera-placeholder": HTMLDivElement,
  "camera-frame": HTMLDivElement,
  "camera-loading": HTMLDivElement,
  "scan-progress": HTMLSpanElement,
  "camera-error": HTMLParagraphElement,
  "review-form": HTMLFormElement,
  "image-input": HTMLInputElement,
  "events-body": HTMLTableSectionElement,
  "empty-state": HTMLDivElement,
  "search-input": HTMLInputElement,
  toast: HTMLDivElement,
  "present-person": HTMLSelectElement,
  "present-search": HTMLInputElement,
  "confirm-side": HTMLInputElement,
  "photo-dialog": HTMLDialogElement,
  "photo-image": HTMLImageElement,
  password: HTMLInputElement,
  "current-date": HTMLSpanElement,
  "capture-canvas": HTMLCanvasElement,
  "expected-side-label": HTMLElement,
  "confirm-side-label": HTMLElement,
  "next-action-label": HTMLSpanElement,
  "next-action": HTMLDivElement,
  "id-number": HTMLInputElement,
  "record-button": HTMLButtonElement,
  "owner-name": HTMLInputElement,
  "showing-count": HTMLSpanElement,
  "photo-dialog-title": HTMLHeadingElement,
  "present-count": HTMLElement,
  "today-count": HTMLElement,
  "refresh-button": HTMLButtonElement,
  "close-photo-button": HTMLButtonElement,
  "password-dialog": HTMLDialogElement,
  "password-change-form": HTMLFormElement,
  "close-password-dialog": HTMLButtonElement,
  "password-change-message": HTMLParagraphElement,
  "current-password": HTMLInputElement,
  "new-password": HTMLInputElement,
  "confirm-password": HTMLInputElement,
} as const;

function getElement<K extends keyof typeof elementTypes>(id: K): InstanceType<(typeof elementTypes)[K]> {
  const element = document.getElementById(id);
  const expectedType = elementTypes[id];
  if (!(element instanceof expectedType)) throw new Error(`Missing or invalid page element: #${id}`);
  return element as InstanceType<(typeof elementTypes)[K]>;
}

const loginView = getElement("login-view");
const workspaceView = getElement("workspace-view");
const loginForm = getElement("login-form");
const loginMessage = getElement("login-message");
const passwordSettingsButton = getElement("password-settings-button");
const logoutButton = getElement("logout-button");
const cameraButton = getElement("start-camera-button");
const captureButton = getElement("capture-button");
const cameraVideo = getElement("camera-video");
const cameraPlaceholder = getElement("camera-placeholder");
const cameraFrame = getElement("camera-frame");
const cameraLoading = getElement("camera-loading");
const scanProgress = getElement("scan-progress");
const cameraError = getElement("camera-error");
const reviewForm = getElement("review-form");
const imageInput = getElement("image-input");
const eventsBody = getElement("events-body");
const emptyState = getElement("empty-state");
const searchInput = getElement("search-input");
const toast = getElement("toast");
const presentPersonSelect = getElement("present-person");
const presentSearch = getElement("present-search");
const confirmSide = getElement("confirm-side");
const photoDialog = getElement("photo-dialog");
const photoImage = getElement("photo-image");
const passwordDialog = getElement("password-dialog");
const passwordChangeForm = getElement("password-change-form");
const passwordChangeMessage = getElement("password-change-message");

let worker: OcrWorker | undefined;
let cameraStream: MediaStream | undefined;
let visits: AttendanceVisit[] = [];
let presentPeople: PresentPerson[] = [];
let pendingPhoto: Blob | undefined;
let previewAction: AttendanceAction | undefined;
let photoObjectUrl: string | undefined;
let toastTimeout: ReturnType<typeof setTimeout> | undefined;
let previewSequence = 0;
let previewTimeout: ReturnType<typeof setTimeout> | undefined;

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

function isApiError(error: unknown): error is Error & { status: number } {
  return error instanceof Error && "status" in error && typeof error.status === "number";
}

async function api<T>(path: string, options: ApiOptions = {}): Promise<T> {
  const response = await fetch(path, {
    credentials: "same-origin",
    ...options,
    headers: {
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...options.headers,
    },
  });
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw Object.assign(
      new Error(`The server returned an invalid response for ${path} (HTTP ${response.status}).`),
      { status: response.status },
    );
  }
  if (!response.ok) {
    if (response.status === 401 && path !== "/api/login" && path !== "/api/password") showLogin();
    const message = typeof payload === "object" && payload !== null && "error" in payload &&
      typeof payload.error === "string"
      ? payload.error
      : `The request to ${path} failed (HTTP ${response.status}).`;
    throw Object.assign(new Error(message), { status: response.status });
  }
  return payload as T;
}

function showLogin() {
  stopCamera();
  if (photoDialog.open) photoDialog.close();
  if (passwordDialog.open) passwordDialog.close();
  if (photoObjectUrl) URL.revokeObjectURL(photoObjectUrl);
  photoObjectUrl = undefined;
  photoImage.removeAttribute("src");
  loginView.hidden = false;
  workspaceView.hidden = true;
  logoutButton.hidden = true;
  passwordSettingsButton.hidden = true;
  visits = [];
  presentPeople = [];
  pendingPhoto = undefined;
  previewAction = undefined;
  eventsBody.replaceChildren();
  reviewForm.reset();
  searchInput.value = "";
  presentSearch.value = "";
  renderPresentPeople();
  reviewForm.hidden = true;
  passwordChangeForm.reset();
  passwordChangeMessage.textContent = "";
  getElement("password").value = "";
  getElement("login-message").textContent = "";
  worker?.terminate();
  worker = undefined;
}

function showWorkspace() {
  loginView.hidden = true;
  workspaceView.hidden = false;
  logoutButton.hidden = false;
  passwordSettingsButton.hidden = false;
  getElement("current-date").textContent = new Intl.DateTimeFormat(undefined, {
    weekday: "short", year: "numeric", month: "short", day: "numeric",
  }).format(new Date());
}

function showToast(message: string) {
  toast.textContent = message;
  toast.classList.add("visible");
  clearTimeout(toastTimeout);
  toastTimeout = setTimeout(() => toast.classList.remove("visible"), 3800);
}

function setLoading(loading: boolean, message = "") {
  cameraLoading.hidden = !loading;
  scanProgress.textContent = message || "Preparing secure, on-device scanner…";
  captureButton.disabled = loading;
  imageInput.disabled = loading;
}

function stopCamera() {
  if (cameraStream) {
    cameraStream.getTracks().forEach((track) => track.stop());
    cameraStream = undefined;
  }
  cameraVideo.srcObject = null;
  cameraVideo.hidden = true;
  cameraFrame.hidden = true;
  cameraPlaceholder.hidden = false;
  captureButton.hidden = true;
  cameraButton.textContent = "◎ Open camera";
}

async function compressPhoto(image: Blob): Promise<Blob> {
  const bitmap = await createImageBitmap(image);
  try {
    const scale = Math.min(1, 1800 / Math.max(bitmap.width, bitmap.height));
    const canvas = getElement("capture-canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Could not prepare the card photo for saving.");
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    for (const quality of [0.84, 0.72, 0.6]) {
      const compressed = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
      if (compressed && compressed.size <= 1024 * 1024) return compressed;
    }
    throw new Error("The photo is too large to save. Try a smaller or clearer image.");
  } finally {
    bitmap.close();
  }
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => typeof reader.result === "string"
      ? resolve(reader.result)
      : reject(new Error("Could not prepare the card photo for saving."));
    reader.onerror = () => reject(new Error("Could not prepare the card photo for saving."));
    reader.readAsDataURL(blob);
  });
}

async function toggleCamera() {
  cameraError.textContent = "";
  if (cameraStream) {
    stopCamera();
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    cameraError.textContent = "Camera access requires a secure connection (HTTPS) or localhost. You can upload a photo instead.";
    return;
  }
  try {
    cameraStream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1080 } },
    });
    cameraVideo.srcObject = cameraStream;
    await cameraVideo.play();
    cameraVideo.hidden = false;
    cameraFrame.hidden = false;
    cameraPlaceholder.hidden = true;
    captureButton.hidden = false;
    cameraButton.textContent = "Close camera";
  } catch (error) {
    stopCamera();
    cameraError.textContent = error instanceof DOMException && error.name === "NotAllowedError"
      ? "Camera permission was denied. Allow camera access or upload a photo."
      : "Could not open the camera. Check that it is connected or upload a photo.";
  }
}

function extractIdNumber(text: string): string {
  const lines = text.toUpperCase().split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  const idLabel = /\b(?:ID\s*(?:NO\.?|NUMBER)|IDENTITY\s*(?:NO\.?|NUMBER)|NATIONAL\s*ID)\b/u;
  for (let index = 0; index < lines.length; index += 1) {
    if (idLabel.test(lines[index])) {
      const current = lines[index].match(/\b\d{6,12}\b/u)?.[0];
      const next = lines[index + 1]?.match(/\b\d{6,12}\b/u)?.[0];
      if (current || next) return current ?? next ?? "";
    }
  }
  return text.match(/\b\d{7,9}\b/u)?.[0] ?? "";
}

function cleanName(value: string): string {
  const candidate = value
    .replace(/^[\s:;|,.-]+|[\s:;|,.-]+$/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  if (candidate.length < 3 || candidate.length > 100 || /\d/u.test(candidate)) return "";
  const ignored = /\b(?:REPUBLIC|KENYA|IDENTITY|NATIONAL|CARD|SERIAL|NUMBER|SEX|DATE|BIRTH|DISTRICT|TRIBE|CLAN|SIGNATURE|HOLDER|CITIZEN|MALE|FEMALE)\b/u;
  if (ignored.test(candidate)) return "";
  return candidate.split(" ").map((word) => word.length > 1
    ? `${word[0]}${word.slice(1).toLowerCase()}`
    : word).join(" ");
}

function extractName(text: string): string {
  const lines = text.toUpperCase().split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  const parts: string[] = [];
  const nameLabel = /^(?:FULL\s+)?NAME(?:\s+OF\s+(?:HOLDER|CARDHOLDER))?|SURNAME|OTHER\s+NAMES?\b/u;
  for (let index = 0; index < lines.length; index += 1) {
    const match = lines[index].match(/^(?:(?:FULL\s+)?NAME(?:\s+OF\s+(?:HOLDER|CARDHOLDER))?|SURNAME|OTHER\s+NAMES?)\s*[:\-]?\s*(.*)$/u);
    if (match) {
      const value = cleanName(match[1]);
      const next = cleanName(lines[index + 1] ?? "");
      if (value) parts.push(value);
      else if (next && nameLabel.test(lines[index])) parts.push(next);
    }
  }
  if (parts.length) return [...new Set(parts)].join(" ");

  const excluded = /\b(?:REPUBLIC|KENYA|IDENTITY|NATIONAL|CARD|SERIAL|NUMBER|SEX|DATE|BIRTH|DISTRICT|TRIBE|CLAN|SIGNATURE|HOLDER|CITIZEN|MALE|FEMALE)\b/u;
  for (const line of lines) {
    if (!/\b[A-Z]{2,}\b/u.test(line) || /\d/u.test(line) || excluded.test(line)) continue;
    const name = cleanName(line);
    if (name && name.split(" ").length >= 2 && name.split(" ").length <= 5) return name;
  }
  return "";
}

function updateExpectedSide(action: AttendanceAction) {
  const isDeparture = action === "OUT";
  const side = isDeparture ? "back" : "front";
  getElement("expected-side-label").textContent = `${side} side · ${isDeparture ? "departure" : "arrival"}`;
  getElement("confirm-side-label").textContent = side;
  getElement("next-action-label").textContent = `This scan will record a ${isDeparture ? "departure" : "arrival"}.`;
  getElement("next-action").classList.toggle("is-out", isDeparture);
}

async function updateScanPreview() {
  const idNumber = getElement("id-number").value.trim();
  const recordButton = getElement("record-button");
  const sequence = ++previewSequence;
  recordButton.disabled = true;
  confirmSide.checked = false;
  previewAction = undefined;
  cameraError.textContent = "";
  if (!/^\d{6,12}$/u.test(idNumber)) {
    getElement("expected-side-label").textContent = "select a person or enter an ID number";
    getElement("confirm-side-label").textContent = "front or back";
    getElement("next-action-label").textContent = "Choose a present person or enter a readable ID number.";
    getElement("next-action").classList.remove("is-out");
    return;
  }
  try {
    const result = await api<ScanPreviewResult>("/api/scan-preview", {
      method: "POST",
      body: JSON.stringify({ idNumber }),
    });
    if (sequence !== previewSequence) return;
    previewAction = result.nextAction;
    updateExpectedSide(result.nextAction);
    if (result.name && (result.nextAction === "OUT" || !getElement("owner-name").value.trim())) {
      getElement("owner-name").value = result.name;
    }
    const presentPerson = presentPeople.find((person) => person.idNumber === idNumber);
    if (result.nextAction === "OUT" && presentPerson) {
      presentSearch.value = "";
      renderPresentPeople();
    }
    presentPersonSelect.value = result.nextAction === "OUT" && presentPerson ? idNumber : "";
    recordButton.disabled = false;
  } catch (error) {
    if (sequence === previewSequence) {
      cameraError.textContent = errorMessage(error, "Could not check the next attendance action.");
    }
  }
}

function renderPresentPeople() {
  const selected = presentPersonSelect.value;
  const query = presentSearch.value.trim().toLowerCase();
  const matches = presentPeople.filter((person) =>
    person.name.toLowerCase().includes(query) || person.idNumber.includes(query));
  const placeholder = document.createElement("option");
  placeholder.value = "";
  placeholder.textContent = !presentPeople.length
    ? "No one is currently checked in"
    : matches.length ? "Choose a currently present person…" : "No matching people";
  presentPersonSelect.replaceChildren(placeholder);
  for (const person of matches) {
    const option = document.createElement("option");
    option.value = person.idNumber;
    option.textContent = `${person.name} · ${person.idNumber}`;
    presentPersonSelect.append(option);
  }
  presentPersonSelect.value = matches.some((person) => person.idNumber === selected) ? selected : "";
}

async function getOcrWorker(): Promise<OcrWorker> {
  if (worker) return worker;
  if (!window.Tesseract?.createWorker) throw new Error("The on-device text reader could not be loaded. Refresh the page and try again.");
  const ocrWorker = await window.Tesseract.createWorker("eng", 1, {
    workerPath: "/vendor/worker.min.js",
    corePath: "/vendor/tesseract-core",
    langPath: "/vendor",
    gzip: true,
    logger: (progress) => {
      if (progress.status === "recognizing text") {
        scanProgress.textContent = `Reading the card… ${Math.round(progress.progress * 100)}%`;
      } else if (progress.status) {
        scanProgress.textContent = "Preparing secure, on-device scanner…";
      }
    },
  });
  worker = ocrWorker;
  return ocrWorker;
}

async function readCard(image: Blob) {
  cameraError.textContent = "";
  reviewForm.hidden = true;
  pendingPhoto = undefined;
  setLoading(true);
  try {
    pendingPhoto = await compressPhoto(image);
    const reader = await getOcrWorker();
    const result = await reader.recognize(pendingPhoto);
    const idNumber = extractIdNumber(result.data.text);
    const name = extractName(result.data.text);
    getElement("owner-name").value = name;
    getElement("id-number").value = idNumber;
    presentSearch.value = "";
    presentPersonSelect.value = "";
    confirmSide.checked = false;
    reviewForm.hidden = false;
    getElement("record-button").disabled = true;
    if (idNumber) await updateScanPreview();
    else {
      getElement("expected-side-label").textContent = "select a person or enter an ID number";
      getElement("confirm-side-label").textContent = "front or back";
      getElement("next-action-label").textContent = "Choose a present person or enter a readable ID number.";
    }
    reviewForm.scrollIntoView({ behavior: "smooth", block: "nearest" });
    getElement("owner-name").focus({ preventScroll: true });
    if (!name || !idNumber) {
      showToast("Some details weren’t read. Verify them manually or choose a person already checked in.");
    }
  } catch (error) {
    pendingPhoto = undefined;
    cameraError.textContent = errorMessage(error, "The card could not be read. Try a clearer, well-lit photo.");
  } finally {
    setLoading(false);
  }
}

async function captureCard() {
  if (!cameraVideo.videoWidth || !cameraVideo.videoHeight) {
    cameraError.textContent = "The camera is still starting. Please try again in a moment.";
    return;
  }
  const canvas = getElement("capture-canvas");
  canvas.width = cameraVideo.videoWidth;
  canvas.height = cameraVideo.videoHeight;
  const context = canvas.getContext("2d");
  if (!context) {
    cameraError.textContent = "Could not capture an image. Please try again.";
    return;
  }
  context.drawImage(cameraVideo, 0, 0, canvas.width, canvas.height);
  const image = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.92));
  if (!image) {
    cameraError.textContent = "Could not capture an image. Please try again.";
    return;
  }
  await readCard(image);
}

function formatTime(value: string) {
  return new Intl.DateTimeFormat(undefined, {
    month: "short", day: "numeric", year: "numeric",
    hour: "numeric", minute: "2-digit",
  }).format(new Date(value));
}

function renderVisits() {
  const query = searchInput.value.trim().toLowerCase();
  const filtered = visits.filter((visit) =>
    visit.name.toLowerCase().includes(query) || visit.idNumber.includes(query));
  eventsBody.replaceChildren(...filtered.map((visit) => {
    const row = document.createElement("tr");
    const person = document.createElement("td");
    person.className = "person-cell";
    person.textContent = visit.name;
    const id = document.createElement("td");
    id.className = "id-cell";
    id.textContent = visit.idNumber;
    const entry = document.createElement("td");
    entry.className = "visit-entry-time";
    entry.textContent = formatTime(visit.entryAt);
    const exit = document.createElement("td");
    exit.className = visit.exitAt ? "visit-exit-time" : "visit-exit-pending";
    exit.textContent = visit.exitAt ? formatTime(visit.exitAt) : "";
    if (!visit.exitAt) exit.setAttribute("aria-label", "Exit time pending until departure scan");
    const status = document.createElement("td");
    const statusPill = document.createElement("span");
    statusPill.className = `visit-status ${visit.exitAt ? "complete" : "checked-in"}`;
    statusPill.textContent = visit.exitAt ? "Complete" : "Checked in";
    status.append(statusPill);
    const photo = document.createElement("td");
    photo.className = "visit-photos";
    appendPhotoLink(photo, visit.id, "FRONT", visit.entryPhotoAvailable, visit.entryPhotoExpired, visit.name);
    if (visit.exitId !== null) {
      appendPhotoLink(photo, visit.exitId, "BACK", visit.exitPhotoAvailable, visit.exitPhotoExpired, visit.name);
    }
    row.append(person, id, entry, exit, status, photo);
    return row;
  }));
  emptyState.hidden = filtered.length !== 0;
  const emptyTitle = emptyState.querySelector("strong");
  const emptyDescription = emptyState.querySelector("span:last-child");
  if (!emptyTitle || !emptyDescription) throw new Error("Attendance empty-state markup is incomplete.");
  if (visits.length && !filtered.length) {
    emptyTitle.textContent = "No matching records";
    emptyDescription.textContent = "Try another name or ID number.";
  } else {
    emptyTitle.textContent = "No visits recorded yet";
    emptyDescription.textContent = "A visit appears here after the first arrival scan.";
  }
  getElement("showing-count").textContent = `Showing ${filtered.length} visit${filtered.length === 1 ? "" : "s"}`;
}

function appendPhotoLink(
  cell: HTMLTableCellElement,
  photoId: number,
  side: PhotoSide,
  available: boolean,
  expired: boolean,
  name: string,
): void {
  if (!available) {
    const status = document.createElement("span");
    status.className = "photo-expired";
    status.textContent = expired ? `${side === "FRONT" ? "Front" : "Back"} expired` : "—";
    cell.append(status);
    return;
  }
  const button = document.createElement("button");
  button.className = "photo-link";
  button.type = "button";
  button.textContent = side === "FRONT" ? "Front" : "Back";
  button.setAttribute("aria-label", `View ${side.toLowerCase()} ID photo for ${name}`);
  button.addEventListener("click", () => openPhoto(photoId, side, name));
  cell.append(button);
}

async function openPhoto(photoId: number, side: PhotoSide, name: string) {
  try {
    const response = await fetch(`/api/photos/${photoId}`, { credentials: "same-origin" });
    if (response.status === 401) {
      showLogin();
      throw new Error("Your session has ended. Sign in again to view photos.");
    }
    if (!response.ok) {
      const result: unknown = await response.json().catch(() => ({}));
      const message = typeof result === "object" && result !== null && "error" in result &&
        typeof result.error === "string"
        ? result.error
        : "Could not load this card photo.";
      throw new Error(message);
    }
    if (photoObjectUrl) URL.revokeObjectURL(photoObjectUrl);
    photoObjectUrl = URL.createObjectURL(await response.blob());
    photoImage.src = photoObjectUrl;
    photoImage.alt = `ID card ${side.toLowerCase()} photo for ${name}`;
    getElement("photo-dialog-title").textContent = `${side === "FRONT" ? "Front" : "Back"} side · ${name}`;
    photoDialog.showModal();
  } catch (error) {
    showToast(errorMessage(error, "Could not load this card photo."));
  }
}

async function refreshVisits() {
  const [result, presentResult] = await Promise.all([
    api<VisitsResult>("/api/events"),
    api<PresentResult>("/api/present"),
  ]);
  visits = result.visits;
  presentPeople = presentResult.people;
  renderPresentPeople();
  getElement("present-count").textContent = String(result.summary.present);
  getElement("today-count").textContent = String(result.summary.scansToday);
  renderVisits();
}

loginForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  loginMessage.textContent = "";
  const submitButton = loginForm.querySelector<HTMLButtonElement>('button[type="submit"]');
  if (!submitButton) throw new Error("The sign-in button is missing.");
  submitButton.disabled = true;
  try {
    await api<SessionResult>("/api/login", {
      method: "POST",
      body: JSON.stringify({ password: getElement("password").value }),
    });
    getElement("password").value = "";
    showWorkspace();
    await refreshVisits();
  } catch (error) {
    loginMessage.textContent = errorMessage(error, "Could not sign in.");
  } finally {
    submitButton.disabled = false;
  }
});

logoutButton.addEventListener("click", async () => {
  try {
    await api<SessionResult>("/api/logout", { method: "POST" });
    showLogin();
  } catch (error) {
    showToast(errorMessage(error, "Could not sign out."));
  }
});

passwordSettingsButton.addEventListener("click", () => {
  passwordChangeForm.reset();
  passwordChangeMessage.textContent = "";
  passwordDialog.showModal();
  getElement("current-password").focus();
});
getElement("close-password-dialog").addEventListener("click", () => passwordDialog.close());
passwordDialog.addEventListener("close", () => {
  passwordChangeForm.reset();
  passwordChangeMessage.textContent = "";
});
passwordChangeForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  passwordChangeMessage.textContent = "";
  const submitButton = passwordChangeForm.querySelector<HTMLButtonElement>('button[type="submit"]');
  if (!submitButton) throw new Error("The password update button is missing.");

  const currentPassword = getElement("current-password").value;
  const newPassword = getElement("new-password").value;
  const confirmPassword = getElement("confirm-password").value;
  if (newPassword !== confirmPassword) {
    passwordChangeMessage.textContent = "The new passwords do not match.";
    getElement("confirm-password").focus();
    return;
  }
  if (newPassword.length < 12 || newPassword.length > 256) {
    passwordChangeMessage.textContent = "Choose a password between 12 and 256 characters.";
    getElement("new-password").focus();
    return;
  }

  submitButton.disabled = true;
  try {
    await api<PasswordChangeResult>("/api/password", {
      method: "POST",
      body: JSON.stringify({ currentPassword, newPassword }),
    });
    passwordDialog.close();
    showToast("Operator password updated.");
  } catch (error) {
    passwordChangeMessage.textContent = errorMessage(error, "Could not update the password.");
  } finally {
    submitButton.disabled = false;
  }
});

cameraButton.addEventListener("click", toggleCamera);
captureButton.addEventListener("click", captureCard);
getElement("id-number").addEventListener("input", () => {
  getElement("record-button").disabled = true;
  previewAction = undefined;
  presentPersonSelect.value = "";
  confirmSide.checked = false;
  clearTimeout(previewTimeout);
  previewTimeout = setTimeout(updateScanPreview, 300);
});
presentSearch.addEventListener("input", renderPresentPeople);
presentPersonSelect.addEventListener("change", () => {
  const person = presentPeople.find((entry) => entry.idNumber === presentPersonSelect.value);
  if (!person) return;
  getElement("owner-name").value = person.name;
  getElement("id-number").value = person.idNumber;
  presentSearch.value = "";
  renderPresentPeople();
  presentPersonSelect.value = person.idNumber;
  updateScanPreview();
});
imageInput.addEventListener("change", async () => {
  const image = imageInput.files?.[0];
  imageInput.value = "";
  if (!image) return;
  if (!image.type.startsWith("image/")) {
    cameraError.textContent = "Choose an image file to scan.";
    return;
  }
  if (image.size > 10 * 1024 * 1024) {
    cameraError.textContent = "That image is larger than 10 MB. Choose a smaller photo.";
    return;
  }
  await readCard(image);
});

reviewForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  cameraError.textContent = "";
  const recordButton = getElement("record-button");
  recordButton.disabled = true;
  try {
    if (!pendingPhoto || !previewAction) throw new Error("Review a card photo and confirm its side before recording.");
    const result = await api<ScanResult>("/api/scans", {
      method: "POST",
      body: JSON.stringify({
        name: getElement("owner-name").value,
        idNumber: getElement("id-number").value,
        expectedAction: previewAction,
        photoData: await blobToDataUrl(pendingPhoto),
      }),
    });
    reviewForm.reset();
    pendingPhoto = undefined;
    reviewForm.hidden = true;
    showToast(`${result.action === "IN" ? "Arrival" : "Departure"} recorded for ${result.name}. ${result.photoSide === "FRONT" ? "Front" : "Back"} photo saved for 30 days.`);
    await refreshVisits();
  } catch (error) {
    cameraError.textContent = errorMessage(error, "Could not record this attendance scan.");
    if (isApiError(error) && error.status === 409) {
      await updateScanPreview();
      showToast("The person’s status changed. Confirm the updated ID side before recording.");
    }
  } finally {
    recordButton.disabled = !pendingPhoto || !previewAction;
  }
});

searchInput.addEventListener("input", renderVisits);
getElement("refresh-button").addEventListener("click", async () => {
  try {
    await refreshVisits();
  } catch (error) {
    showToast(errorMessage(error, "Could not refresh attendance."));
  }
});
getElement("close-photo-button").addEventListener("click", () => photoDialog.close());
photoDialog.addEventListener("close", () => {
  photoImage.removeAttribute("src");
  if (photoObjectUrl) URL.revokeObjectURL(photoObjectUrl);
  photoObjectUrl = undefined;
});
window.addEventListener("pagehide", stopCamera);

async function initialize() {
  try {
    const result = await api<SessionResult>("/api/session");
    if (result.authenticated) {
      showWorkspace();
      await refreshVisits();
    }
  } catch (error) {
    loginMessage.textContent = errorMessage(error, "Could not check the current session.");
  }
}

initialize();
