# Epping West Band — Offline Roll Call Kiosk

A zero-dependency, offline-first attendance roll call prototype for **Epping West Band** (**Training**, **Intermediate**, and **Senior** bands). Designed to run on a dedicated hall tablet/laptop without internet access, while allowing parent volunteers to export a day's attendance via a compact QR code and admins to sync with a backend server when online.

- **Live URL (Firebase Hosting):** https://ewps-band-roll-call.web.app
- **Firebase Project:** `ewps-band-2027` (site: `ewps-band-roll-call`)

---

## Architecture & Views

Everything in the app is scoped to a single top-level **Current Rehearsal Band** (`Training`, `Intermediate`, or `Senior`), since bands do not rehearse in parallel.

### 1. Student Check-In (Default Kiosk View)
* **Typeahead-only search:** The full student list is hidden by default for privacy and speed. Matching students appear only while typing.
* **One-tap check-in:** Records `band`, `date` (local `YYYY-MM-DD`), `time`, `secOfDay` (seconds since midnight), `studentId`, `studentNum`, `studentName`, and `instrument`.
* **Auto-reset:** Clears the search input immediately after check-in and shows a 6-second **Undo** banner for accidental taps.

### 2. Parent Volunteer View *(No PIN)*
* Displays today's full **Present / Absent** roll for the selected band.
* **Generate Today's Attendance QR:** Encodes **only** the selected band and **today's** check-ins into a self-contained, offline-rendered QR code (ISO/IEC 18004, Alphanumeric mode, Error Correction Level M).

### 3. Admin View *(Prototype PIN: `1234`)*
* **Manage & Sync Roster:** Pulls the static band roster from the server API (or manages members locally for prototyping; max `127` students per band, indexed `#0`–`#126`).
* **Cached Attendance Records:** Displays up to the latest `200` locally cached records (`ADMIN_MAX_RENDERED_ROWS`) for the selected band along with sync status (`Pending` / `Synced`), while showing the total cached count in the subtitle.
* **Sync Cached Data to Server:** Manually pushes pending records for the selected band to the backend API.

---

## Offline Storage (`localStorage`)

| Key | Purpose |
| :--- | :--- |
| `ewb_roster_v2` | Cached student roster (`id`, `num` `0–126`, `name`, `band`, `instrument`) |
| `ewb_attendance_v2` | Cached attendance logs across dates (`synced` flag tracks server upload) |
| `ewb_settings_v2` | Selected `activeBand` and configured `syncUrl` |

### Retention Policy & Quota Protection
* **Retention Policy (`pruneAttendance`):** Runs on startup (`loadState`) and immediately after `syncCachedDataToServer()`. Removes synced records older than `14` days (`SYNCED_TTL_DAYS`) and unsynced records older than `90` days (`UNSYNCED_MAX_DAYS`).
* **Quota Protection (`saveAttendance`):** Catches `QuotaExceededError`, purges synced records first (and drops the oldest half of remaining records if still needed), and retries so student check-in never fails.

### Offline App Shell (`sw.js`)
* [`sw.js`](sw.js) precaches `./` and `./index.html` (`ewb-kiosk-v1`) using a **stale-while-revalidate** strategy so the tablet can boot or reload offline and pick up updates in the background when online.
* Non-`GET` and cross-origin requests (such as `script.google.com` API calls) bypass the cache and go directly to the network.
* Registered automatically by `index.html` on `https:` or `localhost`.

---

## Local Testing & Deployment (Firebase Hosting)

Configuration lives in [`firebase.json`](firebase.json) (site `ewps-band-roll-call`, `Cache-Control: no-cache` on `/sw.js`) and [`.firebaserc`](.firebaserc) (`ewps-band-2027`).

```bash
cd frontend
# Local preview
npx -y firebase-tools@latest emulators:start --only hosting

# Deploy to Firebase Hosting
npx -y firebase-tools@latest deploy --only hosting --project ewps-band-2027
```

---

## QR Code Format & Decoding Specification

To keep QR codes small and fast to scan off a tablet screen, static fields (`studentName`, `instrument`) are omitted and recovered on the server via `(band, studentNum)`. Only **Present** students are encoded; anyone omitted is **Absent**.

### Encoding Pipeline
`Header (3 bytes) + N × Record (3 bytes)` → **Base45 (RFC 9285)** → **QR Alphanumeric Mode (EC-M)**

* **Base45 Alphabet (45 chars):** `0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:`
* **Capacity:** A 50-student check-in is `153 bytes` (`230` Base45 chars → QR Version 7). Even the max `126` students is `381 bytes` (`572` Base45 chars → QR Version 13).

### Binary Layout

#### Header (`3 bytes` = `24 bits`)
| Bits | Size | Field | Values |
| :--- | :--- | :--- | :--- |
| `23..20` | 4 bits | `version` | `1` |
| `19..18` | 2 bits | `bandCode` | `0` = Training, `1` = Intermediate, `2` = Senior |
| `17..4` | 14 bits | `dayOffset` | Days since `2025-01-01` (valid until ~2069) |
| `3..0` | 4 bits | `reserved` | `0` |

#### Per Present Student (`3 bytes` = `24 bits`)
| Bits | Size | Field | Values |
| :--- | :--- | :--- | :--- |
| `23..17` | 7 bits | `studentNum` | Roster ID `0..126` within the band |
| `16..0` | 17 bits | `secOfDay` | Seconds since `00:00:00` (`0..86399`) |

### Reference Decoder (JavaScript / Node.js / Apps Script)

```js
const BASE45_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';
const BANDS = ['Training', 'Intermediate', 'Senior'];

function decodeBase45(str) {
  if (str.length % 3 === 1) throw new Error('Invalid Base45 length');
  const bytes = [];

  for (let i = 0; i < str.length; i += 3) {
    if (i + 2 < str.length) {
      const c = BASE45_ALPHABET.indexOf(str[i]);
      const b = BASE45_ALPHABET.indexOf(str[i + 1]);
      const a = BASE45_ALPHABET.indexOf(str[i + 2]);
      if (c < 0 || b < 0 || a < 0) throw new Error('Invalid Base45 character');
      const val = c + 45 * b + 2025 * a;
      if (val > 0xFFFF) throw new Error('Base45 overflow');
      bytes.push(val >> 8, val & 0xFF);
    } else {
      const b = BASE45_ALPHABET.indexOf(str[i]);
      const a = BASE45_ALPHABET.indexOf(str[i + 1]);
      if (b < 0 || a < 0) throw new Error('Invalid Base45 character');
      const val = b + 45 * a;
      if (val > 0xFF) throw new Error('Base45 byte overflow');
      bytes.push(val);
    }
  }
  return Uint8Array.from(bytes);
}

function decodeAttendanceQR(base45Str) {
  const bytes = decodeBase45(base45Str);
  if (bytes.length < 3 || (bytes.length - 3) % 3 !== 0) {
    throw new Error('Invalid attendance payload length');
  }

  // Unpack 3-byte header
  const version = (bytes[0] >> 4) & 0x0F;
  if (version !== 1) throw new Error(`Unsupported payload version: ${version}`);

  const bandCode = (bytes[0] >> 2) & 0x03;
  const band = BANDS[bandCode];
  if (!band) throw new Error(`Invalid band code: ${bandCode}`);

  const dayOffset =
    ((bytes[0] & 0x03) << 12) |
    (bytes[1] << 4) |
    ((bytes[2] >> 4) & 0x0F);

  const dateObj = new Date(Date.UTC(2025, 0, 1) + dayOffset * 86400000);
  const date = dateObj.toISOString().slice(0, 10); // YYYY-MM-DD

  // Unpack 3-byte student records
  const present = [];
  for (let offset = 3; offset < bytes.length; offset += 3) {
    const studentNum = (bytes[offset] >> 1) & 0x7F;
    const secOfDay =
      ((bytes[offset] & 0x01) << 16) |
      (bytes[offset + 1] << 8) |
      bytes[offset + 2];

    const hh = String(Math.floor(secOfDay / 3600)).padStart(2, '0');
    const mm = String(Math.floor((secOfDay % 3600) / 60)).padStart(2, '0');
    const ss = String(secOfDay % 60).padStart(2, '0');

    present.push({
      studentNum,
      secOfDay,
      time24: `${hh}:${mm}:${ss}`
    });
  }

  return { version, band, date, present };
}