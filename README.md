# Epping West Band — Roll Call System

An offline-first rehearsal attendance system for **Epping West Band** (**Training**, **Intermediate**, and **Senior** bands), split into two lightweight static web modules backed by a Google Apps Script + Google Sheets API.

---

## How the Two Modules Work Together

```mermaid
flowchart LR
  K["frontend/index.html<br/>(Offline Hall Kiosk)"] -->|"1. Student Check-In<br/>(localStorage)"| K
  K -->|"2. Parent Volunteer<br/>Base45 QR Code"| S["scanner/scanner.html<br/>(Firebase Hosting HTTPS)"]
  S -->|"3. POST ingestQrAttendance<br/>(decoded on server)"| API["Google Apps Script<br/>+ Google Sheets"]
  K -.->|"Fallback: Admin Sync<br/>getRoster / syncAttendance"| API
```

1. **Before rehearsal (when online):** An admin uses `frontend/index.html` (**Admin → Sync Roster**) to pull the band's student roster (`getRoster`) into `localStorage`.
2. **During rehearsal (offline):** Students tap their name in `frontend/index.html` (**Student Check-In**) on a hall tablet with no internet connection required.
3. **End of check-in (QR export & scan):**
   - A parent volunteer switches to **Parent Volunteer** in `frontend/index.html` to display today's compact Base45 **Attendance QR Code**.
   - A volunteer or coordinator opens `scanner/scanner.html` (hosted on HTTPS at https://ewps-band-2027.web.app), scans the QR code with their phone camera, and `scanner.html` posts the Base45 payload to `ingestQrAttendance`.
4. **Backup / Catch-up Sync:** If a tablet comes online later, an admin can push any pending `localStorage` records directly via **Admin → Sync Cached Data to Server** (`syncAttendance`).

---

## Modules

| Module | Purpose | Hosting / Runtime | Documentation |
| :--- | :--- | :--- | :--- |
| [`frontend/`](frontend/) | Offline-first Student Check-In kiosk, Parent Volunteer QR generator, and Admin roster/record manager | Hall tablet / static HTTPS (e.g. GitHub Pages) | [`frontend/README.md`](frontend/README.md)<br/>[`frontend/docs/server-todo.md`](frontend/docs/server-todo.md) |
| [`scanner/`](scanner/) | Camera-based QR scanner landing page that validates and uploads attendance payloads | Firebase Hosting (`https://ewps-band-2027.web.app`) | [`scanner/README.md`](scanner/README.md) |
