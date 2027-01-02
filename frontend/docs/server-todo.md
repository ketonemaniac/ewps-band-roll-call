# Epping West Band — Server API Contract

This document defines the HTTP API contract required by the **Epping West Band Roll Call** kiosk client (`frontend/index.html`).

> **Note:** The QR ingestion endpoint (`ingestQrAttendance`) and Base45 binary decoding specification have moved to [`scanner/README.md`](../../scanner/README.md).

All client requests target a single configurable base URL (`syncUrl`) set in the **Admin** view.

---

## Summary of Endpoints

| Action | Method | Caller | Purpose |
| :--- | :--- | :--- | :--- |
| `getRoster` | `GET` | Admin View (`frontend`) | Fetch the static student roster for a single band |
| `syncAttendance` | `POST` | Admin View (`frontend`) | Upload locally cached attendance records |
| `ingestQrAttendance` | `POST` | QR Scanner (`scanner`) | Decode and save a Parent Volunteer's Base45 QR payload — see [`scanner/README.md`](../../scanner/README.md) |

---

## 1. Fetch Band Roster (`getRoster`)

Called when **Admin → Sync All Rosters** is clicked (or automatically on startup if local storage is empty). Pass `band=all` to fetch all bands in one request, or a specific band name to fetch a single band.

### Request
```http
GET {syncUrl}?action=getRoster&band={band}
```

### Query Parameters

| Parameter | Type | Required | Values |
| :--- | :--- | :--- | :--- |
| `action` | string | Yes | `"getRoster"` |
| `band` | string | Yes | `"Training"`, `"Intermediate"`, `"Senior"`, or `"all"` |

### Response — All Bands (`band=all`, 200 OK, application/json)

```JSON
{
  "ok": true,
  "band": "all",
  "rosters": {
    "Training": [
      { "id": "t1", "num": 0, "name": "Oliver Chen", "instrument": "Trumpet" }
    ],
    "Intermediate": [
      { "id": "i1", "num": 0, "name": "Lucas Taylor", "instrument": "Alto Saxophone" }
    ],
    "Senior": [
      { "id": "s1", "num": 0, "name": "Charlotte Huang", "instrument": "Oboe" }
    ]
  }
}
```

### Response — Single Band (200 OK, application/json)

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
Content-Type: text/plain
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


## 3. QR Ingestion (`ingestQrAttendance`)

QR scanning, Base45 binary decoding, and the `ingestQrAttendance` endpoint contract are documented in [`scanner/README.md`](../../scanner/README.md).

## 4. CORS & Hosting Notes
If `index.html` is hosted on a different origin than `{syncUrl}` (for example, GitHub Pages calling a separate API server), the server must respond with appropriate CORS headers:
- `Access-Control-Allow-Origin: https://<your-pages-origin>` (or `*` if appropriate)
- `Access-Control-Allow-Methods: GET, POST, OPTIONS`
- `Access-Control-Allow-Headers: Content-Type`

*Google Apps Script note:* `frontend/index.html` (and `scanner/scanner.html`) send `Content-Type: text/plain` on `POST` so browsers treat the request as a simple request and skip the `OPTIONS` preflight that Google Apps Script Web Apps do not natively handle.