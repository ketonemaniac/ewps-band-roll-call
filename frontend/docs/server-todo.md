# Epping West Band — Server API Contract

This document defines the HTTP API contract and QR payload decoding specification required by the **Epping West Band Roll Call** client (`index.html`).

All client requests target a single configurable base URL (`syncUrl`) set in the **Admin** view.

---

## Summary of Endpoints

| Action | Method | Caller | Purpose |
| :--- | :--- | :--- | :--- |
| `getRoster` | `GET` | Admin View | Fetch the static student roster for a single band |
| `syncAttendance` | `POST` | Admin View | Upload locally cached attendance records |
| `ingestQrAttendance` | `POST` | Scanner App *(recommended)* | Decode and save a Parent Volunteer's Base45 QR payload |

---

## 1. Fetch Band Roster (`getRoster`)

Called when **Admin → Sync Roster** is clicked. Replaces the client's locally cached roster for the selected band.

### Request
```http
GET {syncUrl}?action=getRoster&band={band}
```

### Query Parameters

| Parameter | Type | Required | Values |
| :--- | :--- | :--- | :--- |
| `action` | string | Yes | `"getRoster"` |
| `band` | string | Yes | `"Training"`, `"Intermediate"`, or `"Senior"` |

### Response (200 OK, application/json)

```JSON
{
  "band": "Training",
  "students": [
    {
      "id": "t1",
      "num": 0,
      "name": "Oliver Chen",
      "instrument": "Trumpet"
    },
    {
      "id": "t2",
      "num": 1,
      "name": "Chloe Patel",
      "instrument": "Flute"
    }
  ]
}
```

### Student Object & Invariants

| Field | Type | Required | Constraints / Notes |
| :--- | :--- | :--- | :--- |
| `id` | string | Yes | Unique student identifier from source of truth |
| `num` | integer | Yes | 0 to 126 (7-bit unsigned). Maximum 127 students per band. |
| `name` | string | Yes | Student full name |
| `instrument` | string | Yes | Primary band instrument |

> **Important:** `num` must remain stable for existing students across roster syncs. If a student leaves, do not immediately reassign their `num` to someone else while older offline QR codes or cached records might still reference it.

## 2. Upload Cached Attendance (syncAttendance)

Called when Admin → Sync Cached Data to Server is clicked. Sends all unsynced local records (synced === false) for the currently selected band.

### Request
```http
POST {syncUrl}
Content-Type: application/json
```

```JSON
{
  "action": "syncAttendance",
  "band": "Training",
  "records": [
    {
      "id": "att_1798606452123_a1b2",
      "band": "Training",
      "date": "2026-12-30",
      "time": "07:54:12 am",
      "secOfDay": 28452,
      "studentId": "t1",
      "studentNum": 0,
      "studentName": "Oliver Chen",
      "instrument": "Trumpet",
      "synced": false
    }
  ]
}
```

### Record Object Schema

| Field | Type | Description |
| :--- | :--- | :--- |
| `id` | string | Client-generated unique record ID (`att_{epochMs}_{rand}`) |
| `band` | string | `"Training"`, `"Intermediate"`, or `"Senior"` |
| `date` | string | Local rehearsal date in `YYYY-MM-DD` |
| `time` | string | Local formatted display time (`en-AU`, 12-hour with seconds) |
| `secOfDay` | integer | Seconds since local midnight (0–86399) |
| `studentId` | string | Matches `student.id` in the cached roster |
| `studentNum` | integer | Matches `student.num` (0–126) |
| `studentName` | string | Student full name at check-in time |
| `instrument` | string | Instrument at check-in time |
| `synced` | boolean | Always `false` when sent; client sets to `true` upon 2xx response |

### Response (200 OK, application/json)
Any 2xx HTTP status is treated by the client as a successful sync.

```JSON
{
  "ok": true,
  "saved": 1
}
```

### Server Requirements
Idempotency: Deduplicate incoming records by id or (band, date, studentId) so retries or overlapping syncs do not create duplicate rows.
Error Handling: Return 4xx/5xx on failure so the client keeps synced: false and preserves the records locally for retry.


## 3. Ingest Scanned QR Attendance (ingestQrAttendance)

Recommended endpoint for the coordinator/scanner app that scans the Parent Volunteer QR code and forwards the raw string to the server.

## Request
```Http
POST {syncUrl}
Content-Type: application/json
```

```JSON
{
  "action": "ingestQrAttendance",
  "payload": "41G50..."
}
```

### Response (200 OK, application/json)

```JSON
{
  "ok": true,
  "band": "Training",
  "date": "2026-12-30",
  "presentCount": 18,
  "absentCount": 6
}
```

### Server Processing Flow
1. Decode payload from Base45 into raw bytes.
2. Unpack the 3-byte header (version, band, date) and each 3-byte student record (studentNum, secOfDay).
3. Look up the master roster for band:
  - Match each decoded studentNum to resolve studentId, studentName, and instrument, saving check-in time secOfDay as Present.
  - Mark every active student in that band whose num is not in the decoded list as Absent for date.
4. Upsert by (band, date, studentId) so scanning the same QR twice is idempotent.

## 4. QR Payload Binary & Base45 Specification

### Encoding Pipeline
Header (3 bytes) + N × Present Student Record (3 bytes) → Base45 (RFC 9285) → QR Alphanumeric Mode (Error Correction M)
Base45 Alphabet (0–44): 0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:

### Binary Layout

#### Header (`bytes[0..2]` — 24 bits)

| Bits | Size | Field | Encoding |
| :--- | :--- | :--- | :--- |
| 23..20 | 4 bits | `version` | `1` |
| 19..18 | 2 bits | `bandCode` | `0` = Training, `1` = Intermediate, `2` = Senior |
| 17..4 | 14 bits | `dayOffset` | Integer days since `2025-01-01` (UTC calendar date) |
| 3..0 | 4 bits | `reserved` | `0` |

#### Present Student Record (`bytes[3 + 3i .. 5 + 3i]` — 24 bits each)

| Bits | Size | Field | Encoding |
| :--- | :--- | :--- | :--- |
| 23..17 | 7 bits | `studentNum` | 0..126 |
| 16..0 | 17 bits | `secOfDay` | Seconds since `00:00:00` (0..86399) |

Reference Decoder (JavaScript)
```Js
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
  const date = dateObj.toISOString().slice(0, 10);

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
```

## 5. CORS & Hosting Notes
If index.html is hosted on a different origin than {syncUrl} (for example, GitHub Pages calling a separate API server), the server must respond with appropriate CORS headers:
- Access-Control-Allow-Origin: https://<your-pages-origin> (or * if appropriate)
- Access-Control-Allow-Methods: GET, POST, OPTIONS
- Access-Control-Allow-Headers: Content-Type
*Google Apps Script note* : index.html sends Content-Type: application/json on POST, which triggers a browser OPTIONS preflight request that Google Apps Script Web Apps do not natively handle. If deploying the backend on Google Apps Script, either place a lightweight proxy (e.g., Cloudflare Worker) in front of it or change the client POST header to Content-Type: text/plain.