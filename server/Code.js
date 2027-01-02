/**
 * EWPS Band 2027 roster + attendance sync endpoint (one script, one URL).
 *
 * GET  {syncUrl}?action=getRoster&band=Training|Intermediate|Senior|all
 * POST {syncUrl}  { "action": "syncAttendance", "band": "Training",
 *                   "records": [ ... ] }
 * POST {syncUrl}  { "action": "ingestQrAttendance", "payload": "41G50..." }
 *
 * All actions read/write the "Attendance and Roster List 2027" spreadsheet:
 * roster tabs TB27/IB27/SB27 live-lookup Master List 2027, and attendance
 * is stored in the Attendance tab. Attendance is upserted by
 * (band, date, studentId), so retries and rescanning the same QR code do
 * not create duplicate rows. QR ingest writes the full roster snapshot for
 * the encoded band/date: decoded students as Present with their check-in
 * time, and every other roster student as Absent.
 */

var SPREADSHEET_ID = '1F0f1znAZFNg3esPfTU9hpYxM-2AJCPQpbymw_edWyoU';
var ATTENDANCE_SHEET = 'Attendance';

var BAND_LIST = [
  { name: 'Training',     sheet: 'TB27', prefix: 't', aliases: ['training', 'tb27', 'tb'] },
  { name: 'Intermediate', sheet: 'IB27', prefix: 'i', aliases: ['intermediate', 'ib27', 'ib'] },
  { name: 'Senior',       sheet: 'SB27', prefix: 's', aliases: ['senior', 'sb27', 'sb'] }
];
var BANDS = {};
var BAND_ORDER = [];
var BAND_ALIASES = {};
BAND_LIST.forEach(function (cfg) {
  BANDS[cfg.name] = cfg;
  BAND_ORDER.push(cfg.name);
  cfg.aliases.forEach(function (alias) {
    BAND_ALIASES[alias] = cfg.name;
  });
});

var ATTENDANCE_FIELDS = ['id', 'band', 'date', 'time', 'secOfDay',
                         'studentId', 'studentNum', 'studentName',
                         'instrument', 'status'];

var BASE45_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';

/* ---------------- Roster (GET) ---------------- */

function doGet(e) {
  var params = (e && e.parameter) || {};
  try {
    if (params.action !== 'getRoster') {
      return jsonResponse({ ok: false, error: 'Unknown action: ' + (params.action || '(none)') });
    }
    if (String(params.band || '').trim().toLowerCase() === 'all') {
      return jsonResponse({ ok: true, band: 'all', rosters: getAllRosters() });
    }
    var bandName = normaliseBand(params.band);
    if (!bandName) {
      return jsonResponse({
        ok: false,
        error: 'Unknown band: ' + (params.band || '(none)') +
               '. Expected Training, Intermediate, Senior, or all.'
      });
    }
    return jsonResponse({ ok: true, band: bandName, students: getStudents(bandName) });
  } catch (err) {
    return jsonResponse({ ok: false, error: String(err && err.message || err) });
  }
}

function normaliseBand(band) {
  if (!band) return null;
  var key = String(band).trim().toLowerCase();
  return BAND_ALIASES[key] || null;
}

function getAllRosters() {
  var spreadsheet = SpreadsheetApp.openById(SPREADSHEET_ID);
  var rosters = {};
  BAND_ORDER.forEach(function (bandName) {
    rosters[bandName] = getStudentsFromSpreadsheet(spreadsheet, bandName);
  });
  return rosters;
}

function getStudents(bandName) {
  return getStudentsFromSpreadsheet(
    SpreadsheetApp.openById(SPREADSHEET_ID), bandName);
}

function getStudentsFromSpreadsheet(spreadsheet, bandName) {
  var config = BANDS[bandName];
  var sheet = spreadsheet.getSheetByName(config.sheet);
  if (!sheet) throw new Error('Sheet not found: ' + config.sheet);

  var values = sheet.getDataRange().getValues();
  if (values.length < 2) return [];

  // Resolve columns by header so column order can change safely.
  var headers = values[0].map(function (h) { return String(h).trim().toLowerCase(); });
  var idCol = headers.indexOf('sign in id');
  var nameCol = headers.indexOf('name');
  var instrumentCol = headers.indexOf('instrument');
  if (idCol < 0 || nameCol < 0 || instrumentCol < 0) {
    throw new Error('Expected Sign In ID, Name and Instrument columns in ' + config.sheet);
  }

  var students = [];
  var seenSignInIds = {};
  for (var r = 1; r < values.length; r++) {
    var name = String(values[r][nameCol] || '').trim();
    if (!name) continue;
    // A blank Sign In ID would produce a duplicate bare-prefix id (e.g. "t").
    var signInIdText = String(values[r][idCol] || '').trim();
    if (!signInIdText) continue;
    // num is derived from the Sign In ID, not the row position, so it stays
    // stable when a new student is inserted into the A-Z Master List.
    // This only holds if new students are given the next unused Sign In ID
    // and existing IDs are never renumbered or reused (server-todo.md:
    // "num must remain stable for existing students across roster syncs").
    var signInId = Number(signInIdText);
    if (!isIntegerInRange(signInId, 1, 127)) {
      throw new Error('Sign In ID for ' + name + ' in ' + config.sheet +
                      ' must be an integer from 1 to 127, got "' + signInIdText + '"');
    }
    if (seenSignInIds[signInId]) {
      throw new Error('Duplicate Sign In ID ' + signInId + ' in ' + config.sheet);
    }
    seenSignInIds[signInId] = true;
    students.push({
      id: config.prefix + signInId,
      num: signInId - 1,
      name: name,
      instrument: String(values[r][instrumentCol] || '').trim()
    });
  }
  return students;
}

/* ---------------- Attendance (POST) ---------------- */

function doPost(e) {
  try {
    var body = JSON.parse((e && e.postData && e.postData.contents) || '{}');

    if (body.action === 'syncAttendance') {
      var bandName = normaliseBand(body.band);
      if (!bandName) {
        return jsonResponse({ ok: false, error: 'Unknown band: ' + (body.band || '(none)') });
      }
      if (!Array.isArray(body.records)) {
        return jsonResponse({ ok: false, error: 'records must be an array' });
      }
      if (body.records.length > 500) {
        return jsonResponse({ ok: false, error: 'records batch too large (max 500)' });
      }
      var result = saveRecords(bandName, body.records);
      return jsonResponse({ ok: true, saved: result.saved, duplicates: result.duplicates });
    }

    if (body.action === 'ingestQrAttendance') {
      return jsonResponse(ingestQrAttendance(body.payload));
    }

    return jsonResponse({ ok: false, error: 'Unknown action: ' + (body.action || '(none)') });
  } catch (err) {
    return jsonResponse({ ok: false, error: String(err && err.message || err) });
  }
}

function saveRecords(band, records) {
  var normalised = records.map(function (rec) {
    return normaliseSyncRecord(band, rec);
  });

  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var spreadsheet = SpreadsheetApp.openById(SPREADSHEET_ID);
    var context = loadAttendanceContext(spreadsheet);
    return applyAttendanceUpserts(context, normalised, 'sync');
  } finally {
    lock.releaseLock();
  }
}

function normaliseSyncRecord(band, rec) {
  if (!rec || typeof rec !== 'object') {
    throw new Error('Attendance record must be an object');
  }

  var id = String(rec.id || '').trim();
  if (!id) throw new Error('Record missing id');

  var date = String(rec.date || '').trim();
  if (!isValidDateString(date)) {
    throw new Error('Record ' + id + ' has invalid date: ' + (rec.date || '(none)'));
  }

  var studentId = String(rec.studentId || '').trim();
  if (!studentId) throw new Error('Record ' + id + ' missing studentId');

  var secOfDay = Number(rec.secOfDay);
  var studentNum = Number(rec.studentNum);
  if (!isIntegerInRange(secOfDay, 0, 86399) ||
      !isIntegerInRange(studentNum, 0, 126)) {
    throw new Error('Record ' + id + ' has invalid secOfDay/studentNum');
  }

  return {
    id: id,
    band: band, // trust the validated top-level band, not per-record text
    date: date,
    time: String(rec.time || ''),
    secOfDay: secOfDay,
    studentId: studentId,
    studentNum: studentNum,
    studentName: String(rec.studentName || ''),
    instrument: String(rec.instrument || ''),
    status: 'Present'
  };
}

/* ---------------- QR attendance ingest ---------------- */

function ingestQrAttendance(payload) {
  var decoded = decodeAttendanceQr(payload);

  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var spreadsheet = SpreadsheetApp.openById(SPREADSHEET_ID);
    var students = getStudentsFromSpreadsheet(spreadsheet, decoded.band);
    if (students.length > 127) {
      throw new Error(decoded.band + ' roster has ' + students.length +
                      ' students; QR studentNum supports at most 127');
    }

    // Look students up by num rather than by position: nums may have gaps
    // (e.g. a student who left), so studentNum can legitimately be
    // >= students.length - 1 while still being a current student.
    var knownNums = {};
    students.forEach(function (student) { knownNums[student.num] = true; });

    var presentByNum = {};
    decoded.present.forEach(function (entry) {
      if (!knownNums[entry.studentNum]) {
        throw new Error('QR payload references unknown ' + decoded.band +
                        ' studentNum ' + entry.studentNum +
                        ' (roster has ' + students.length + ' students)');
      }
      presentByNum[entry.studentNum] = entry;
    });

    var records = students.map(function (student) {
      var present = presentByNum[student.num];
      return {
        id: 'qr_' + decoded.band.toLowerCase() + '_' + decoded.date + '_' + student.id,
        band: decoded.band,
        date: decoded.date,
        time: present ? formatTime12(present.secOfDay) : '',
        secOfDay: present ? present.secOfDay : '',
        studentId: student.id,
        studentNum: student.num,
        studentName: student.name,
        instrument: student.instrument,
        status: present ? 'Present' : 'Absent'
      };
    });

    var context = loadAttendanceContext(spreadsheet);
    applyAttendanceUpserts(context, records, 'qr');

    return {
      ok: true,
      band: decoded.band,
      date: decoded.date,
      presentCount: decoded.present.length,
      absentCount: students.length - decoded.present.length
    };
  } finally {
    lock.releaseLock();
  }
}

function decodeAttendanceQr(payload) {
  if (typeof payload !== 'string' || payload.length === 0) {
    throw new Error('payload must be a non-empty Base45 string');
  }

  var bytes = decodeBase45(payload);
  if (bytes.length < 3 || (bytes.length - 3) % 3 !== 0) {
    throw new Error('Invalid attendance payload length');
  }

  var version = (bytes[0] >> 4) & 0x0F;
  if (version !== 1) throw new Error('Unsupported payload version: ' + version);

  var bandCode = (bytes[0] >> 2) & 0x03;
  var band = BAND_ORDER[bandCode];
  if (!band) throw new Error('Invalid band code: ' + bandCode);

  var dayOffset =
    ((bytes[0] & 0x03) << 12) |
    (bytes[1] << 4) |
    ((bytes[2] >> 4) & 0x0F);
  var date = new Date(Date.UTC(2025, 0, 1) + dayOffset * 86400000)
    .toISOString().slice(0, 10);

  if ((bytes.length - 3) / 3 > 127) {
    throw new Error('QR payload has too many student records (max 127)');
  }

  var present = [];
  var seenStudentNums = {};
  for (var offset = 3; offset < bytes.length; offset += 3) {
    var studentNum = (bytes[offset] >> 1) & 0x7F;
    var secOfDay =
      ((bytes[offset] & 0x01) << 16) |
      (bytes[offset + 1] << 8) |
      bytes[offset + 2];

    if (studentNum > 126) {
      throw new Error('Invalid studentNum in QR payload: ' + studentNum);
    }
    if (secOfDay > 86399) {
      throw new Error('Invalid secOfDay in QR payload for studentNum ' +
                      studentNum + ': ' + secOfDay);
    }
    if (seenStudentNums[studentNum]) {
      throw new Error('Duplicate studentNum in QR payload: ' + studentNum);
    }
    seenStudentNums[studentNum] = true;
    present.push({ studentNum: studentNum, secOfDay: secOfDay });
  }

  return { version: version, band: band, date: date, present: present };
}

function decodeBase45(str) {
  if (str.length % 3 === 1) throw new Error('Invalid Base45 length');

  var bytes = [];
  for (var i = 0; i < str.length; i += 3) {
    if (i + 2 < str.length) {
      var c = BASE45_ALPHABET.indexOf(str[i]);
      var b = BASE45_ALPHABET.indexOf(str[i + 1]);
      var a = BASE45_ALPHABET.indexOf(str[i + 2]);
      if (c < 0 || b < 0 || a < 0) throw new Error('Invalid Base45 character');

      var val = c + 45 * b + 2025 * a;
      if (val > 0xFFFF) throw new Error('Base45 overflow');
      bytes.push(val >> 8, val & 0xFF);
    } else {
      var b2 = BASE45_ALPHABET.indexOf(str[i]);
      var a2 = BASE45_ALPHABET.indexOf(str[i + 1]);
      if (b2 < 0 || a2 < 0) throw new Error('Invalid Base45 character');

      var val2 = b2 + 45 * a2;
      if (val2 > 0xFF) throw new Error('Base45 byte overflow');
      bytes.push(val2);
    }
  }
  return bytes;
}

function formatTime12(secOfDay) {
  var hour24 = Math.floor(secOfDay / 3600);
  var minute = Math.floor((secOfDay % 3600) / 60);
  var second = secOfDay % 60;
  var suffix = hour24 < 12 ? 'am' : 'pm';
  var hour12 = hour24 % 12;
  if (hour12 === 0) hour12 = 12;
  return pad2(hour12) + ':' + pad2(minute) + ':' + pad2(second) + ' ' + suffix;
}

function pad2(value) {
  return ('0' + value).slice(-2);
}

/* ---------------- Attendance sheet persistence ---------------- */

function loadAttendanceContext(spreadsheet) {
  var sheet = spreadsheet.getSheetByName(ATTENDANCE_SHEET);
  if (!sheet) throw new Error('Sheet not found: ' + ATTENDANCE_SHEET);

  var values = sheet.getDataRange().getValues();
  if (!values.length) throw new Error('Attendance sheet has no header row');

  var headers = values[0].map(function (h) { return String(h || '').trim(); });
  var col = {};
  ATTENDANCE_FIELDS.forEach(function (field) {
    col[field] = headers.indexOf(field);
  });

  // The original Attendance schema had no status column. Add it in place
  // if an older copy of the sheet is ever used; existing check-in rows are
  // treated as Present until an upsert writes their status explicitly.
  if (col.status < 0) {
    var statusCol = headers.length;
    while (statusCol > 0 && !headers[statusCol - 1]) statusCol--;
    sheet.getRange(1, statusCol + 1)
      .setValue('status')
      .setFontWeight('bold');
    headers[statusCol] = 'status';
    values[0][statusCol] = 'status';
    col.status = statusCol;
  }

  ATTENDANCE_FIELDS.forEach(function (field) {
    if (col[field] < 0) {
      throw new Error('Missing column in Attendance sheet: ' + field);
    }
  });

  var rowsByKey = {};
  var rowById = {};
  for (var r = 1; r < values.length; r++) {
    var key = attendanceKeyFromRow(values[r], col);
    if (key) {
      if (!rowsByKey[key]) rowsByKey[key] = [];
      rowsByKey[key].push(r);
    }
    var id = String(values[r][col.id] || '').trim();
    if (id && rowById[id] == null) rowById[id] = r;
  }

  return {
    sheet: sheet,
    values: values,
    headers: headers,
    col: col,
    rowsByKey: rowsByKey,
    rowById: rowById
  };
}

function applyAttendanceUpserts(context, records, mode) {
  var updates = [];
  var appends = [];
  var deleteRowIndexes = {};
  var saved = 0;
  var duplicates = 0;

  records.forEach(function (record) {
    var key = attendanceKey(record.band, record.date, record.studentId);

    if (mode === 'sync' && context.rowById[record.id] != null) {
      duplicates++;
      return;
    }

    var existingIndexes = context.rowsByKey[key] || [];
    if (existingIndexes.length) {
      var rowIndex = existingIndexes[0];
      var existingRow = context.values[rowIndex] || [];
      var existingStatus = normaliseStatus(existingRow[context.col.status]);

      // A cached check-in does not overwrite an existing Present row, but
      // it does replace an Absent row created by an earlier QR snapshot.
      if (mode === 'sync' && existingStatus === 'Present') {
        duplicates++;
        return;
      }

      var recordToWrite = cloneRecord(record);
      var existingId = String(existingRow[context.col.id] || '').trim();
      if (existingId) recordToWrite.id = existingId;

      var updatedRow = attendanceRow(context, recordToWrite, existingRow);
      if (!rowsEqual(existingRow, updatedRow)) {
        updates.push({ rowIndex: rowIndex, row: updatedRow });
      }
      context.values[rowIndex] = updatedRow;
      if (recordToWrite.id) context.rowById[recordToWrite.id] = rowIndex;

      // Enforce one row per (band, date, studentId) for rows this upsert
      // touches. Delete extras only after all writes below.
      existingIndexes.slice(1).forEach(function (extraIndex) {
        deleteRowIndexes[extraIndex] = true;
      });
      context.rowsByKey[key] = [rowIndex];
      saved++;
      return;
    }

    var appendedRow = attendanceRow(context, record, null);
    appends.push(appendedRow);

    // Keep pending appends in the in-memory index so duplicates later in
    // the same batch are detected before anything is written.
    var pendingIndex = context.values.length;
    context.values.push(appendedRow);
    context.rowsByKey[key] = [pendingIndex];
    context.rowById[record.id] = pendingIndex;
    saved++;
  });

  updates.forEach(function (update) {
    writeAttendanceRow(context, update.rowIndex + 1, update.row);
  });

  if (appends.length) {
    var startRow = context.sheet.getLastRow() + 1;
    // Keep date/time exactly as text (no Sheets auto-conversion).
    context.sheet.getRange(startRow, context.col.date + 1, appends.length, 1)
      .setNumberFormat('@');
    context.sheet.getRange(startRow, context.col.time + 1, appends.length, 1)
      .setNumberFormat('@');
    context.sheet.getRange(startRow, 1, appends.length, context.headers.length)
      .setValues(appends);
  }

  Object.keys(deleteRowIndexes)
    .map(function (rowIndex) { return Number(rowIndex); })
    .sort(function (a, b) { return b - a; })
    .forEach(function (rowIndex) {
      context.sheet.deleteRow(rowIndex + 1);
    });

  return { saved: saved, duplicates: duplicates };
}

function writeAttendanceRow(context, rowNumber, row) {
  context.sheet.getRange(rowNumber, context.col.date + 1).setNumberFormat('@');
  context.sheet.getRange(rowNumber, context.col.time + 1).setNumberFormat('@');
  context.sheet.getRange(rowNumber, 1, 1, context.headers.length)
    .setValues([row]);
}

function attendanceRow(context, record, existingRow) {
  var row = [];
  for (var i = 0; i < context.headers.length; i++) {
    row.push(existingRow && existingRow[i] != null ? existingRow[i] : '');
  }
  row[context.col.id] = safeText(record.id);
  row[context.col.band] = record.band;
  row[context.col.date] = safeText(record.date);
  row[context.col.time] = safeText(record.time);
  row[context.col.secOfDay] = record.secOfDay;
  row[context.col.studentId] = safeText(record.studentId);
  row[context.col.studentNum] = record.studentNum;
  row[context.col.studentName] = safeText(record.studentName);
  row[context.col.instrument] = safeText(record.instrument);
  row[context.col.status] = record.status;
  return row;
}

function attendanceKey(band, date, studentId) {
  return [band, date, studentId].join('|');
}

function attendanceKeyFromRow(row, col) {
  var band = normaliseBand(row[col.band]);
  var date = normaliseDateValue(row[col.date]);
  var studentId = String(row[col.studentId] || '').trim();
  if (!band || !date || !studentId) return null;
  return attendanceKey(band, date, studentId);
}

function normaliseDateValue(value) {
  if (value instanceof Date && !isNaN(value.getTime())) {
    return Utilities.formatDate(
      value, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  }
  return String(value || '').trim();
}

function normaliseStatus(value) {
  var status = String(value || '').trim().toLowerCase();
  if (status === 'absent') return 'Absent';
  // Blank is the legacy syncAttendance format: those rows are check-ins.
  return 'Present';
}

function cloneRecord(record) {
  var copy = {};
  Object.keys(record).forEach(function (key) { copy[key] = record[key]; });
  return copy;
}

function rowsEqual(a, b) {
  var length = Math.max(a.length, b.length);
  for (var i = 0; i < length; i++) {
    var av = a[i] == null ? '' : a[i];
    var bv = b[i] == null ? '' : b[i];
    if (String(av) !== String(bv)) return false;
  }
  return true;
}

function isIntegerInRange(value, min, max) {
  return isFinite(value) && Math.floor(value) === value &&
         value >= min && value <= max;
}

function isValidDateString(value) {
  var match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  var year = Number(match[1]);
  var month = Number(match[2]);
  var day = Number(match[3]);
  var date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year &&
         date.getUTCMonth() === month - 1 &&
         date.getUTCDate() === day;
}

// Prevent spreadsheet formula injection: a cell value starting with
// =, +, - or @ can be interpreted as a formula by Sheets.
function safeText(value) {
  var text = String(value == null ? '' : value);
  return /^[=+\-@\t\r]/.test(text) ? "'" + text : text;
}

function jsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
