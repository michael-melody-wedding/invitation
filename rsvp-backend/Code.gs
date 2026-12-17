/**
 * RSVP backend for the wedding website, run as a Google Apps Script web app
 * bound to the RSVP spreadsheet. See README.md in this folder for setup.
 *
 * The website POSTs JSON (as text/plain, so browsers send it without a CORS
 * preflight) and gets JSON back:
 *
 *   { action: 'search', first, last }
 *     -> { ok: true, party: { name, guests: [{ id, name }] }, previous }
 *   { action: 'submit', first, last, guests: [...], party: {...} }
 *     -> { ok: true }
 *
 * Errors come back as { ok: false, error } where error is one of:
 *   not_found, ambiguous, busy, closed, invalid, server
 *
 * Guests never see the spreadsheet: the only things anyone can do through
 * the web app URL are the two actions above.
 */

var SHEETS = {
  guests: 'Guests',
  responses: 'Responses',
  settings: 'Settings',
};

var GUEST_HEADERS = ['Party', 'First Name', 'Last Name'];

var RESPONSE_HEADERS = [
  'Submitted At', 'Party', 'Guest', 'Attending', 'Dietary Restrictions',
  'Song Requests', 'Marriage Advice', 'Days Staying', 'Lodging',
  'Room or Cabin Number', 'Submission ID',
];

var SETTING_ROWS = [
  ['Setting', 'Value', 'Notes'],
  ['Notify email', '', 'Optional. Gets an email for every RSVP. Separate several addresses with commas.'],
  ['RSVP deadline', '', 'Optional date. RSVPs are accepted until the end of this day; leave blank for no deadline.'],
];

var DAYS = ['Friday', 'Saturday', 'Sunday'];
var LODGING = ['Cabin', 'Lodge', 'Staying elsewhere'];
var MAX_TEXT = 1000;

/* Limit on guessing names: failed searches across everyone, per 10 minutes */
var MAX_FAILED_SEARCHES = 150;

/* ── Web app entry points ─────────────────────────────────────────────── */

function doGet() {
  return json_({ ok: true, service: 'rsvp' });
}

function doPost(e) {
  var body;
  try {
    body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (err) {
    return json_({ ok: false, error: 'invalid' });
  }
  try {
    if (body.action === 'search') return json_(search_(body));
    if (body.action === 'submit') return json_(submit_(body));
    return json_({ ok: false, error: 'invalid' });
  } catch (err) {
    console.error(err && err.stack ? err.stack : err);
    return json_({ ok: false, error: 'server' });
  }
}

/* ── Actions ──────────────────────────────────────────────────────────── */

function search_(body) {
  if (isClosed_()) return { ok: false, error: 'closed' };
  var found = findParty_(body);
  if (!found.ok) return found;
  return {
    ok: true,
    party: {
      name: partyDisplayName_(found.guests),
      guests: found.guests.map(function (g) { return { id: g.id, name: g.name }; }),
    },
    previous: previousAnswers_(found.party, found.guests),
  };
}

function submit_(body) {
  if (isClosed_()) return { ok: false, error: 'closed' };

  /* Look the party up again from the name: never trust a party sent by the page */
  var found = findParty_(body);
  if (!found.ok) return found;

  var byId = {};
  found.guests.forEach(function (g) { byId[g.id] = g; });

  var answers = [];
  var seen = {};
  var list = Array.isArray(body.guests) ? body.guests : [];
  for (var i = 0; i < list.length; i++) {
    var a = list[i] || {};
    var guest = byId[a.id];
    if (!guest || seen[a.id]) return { ok: false, error: 'invalid' };
    if (a.attending !== 'yes' && a.attending !== 'no') return { ok: false, error: 'invalid' };
    seen[a.id] = true;
    var coming = a.attending === 'yes';
    answers.push({
      name: guest.name,
      attending: coming ? 'Yes' : 'No',
      dietary: coming ? text_(a.dietary) : '',
      songs: coming ? text_(a.songs) : '',
      advice: coming ? text_(a.advice) : '',
    });
  }
  if (!answers.length) return { ok: false, error: 'invalid' };

  var anyoneComing = answers.some(function (a) { return a.attending === 'Yes'; });
  var p = body.party || {};
  var days = Array.isArray(p.days) ? p.days : [];
  for (var d = 0; d < days.length; d++) {
    if (DAYS.indexOf(days[d]) < 0) return { ok: false, error: 'invalid' };
  }
  var lodging = p.lodging || '';
  if (lodging && LODGING.indexOf(lodging) < 0) return { ok: false, error: 'invalid' };
  var party = anyoneComing
    ? {
        days: DAYS.filter(function (day) { return days.indexOf(day) >= 0; }).join(', '),
        lodging: lodging,
        room: text_(p.room, 100),
      }
    : { days: '', lodging: '', room: '' };

  var now = new Date();
  var submissionId = Utilities.getUuid();
  var rows = answers.map(function (a) {
    return [
      now, found.party, a.name, a.attending, a.dietary, a.songs, a.advice,
      party.days, party.lodging, party.room, submissionId,
    ].map(cell_);
  });

  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var sheet = sheet_(SHEETS.responses, RESPONSE_HEADERS);
    sheet.getRange(sheet.getLastRow() + 1, 1, rows.length, RESPONSE_HEADERS.length).setValues(rows);
  } finally {
    lock.releaseLock();
  }

  /* "RSVP from <party>", or from the guest's own name when they have no party */
  notify_(found.party || found.guests[0].name, answers, party);
  return { ok: true };
}

/* ── Guest list lookup ────────────────────────────────────────────────── */

function findParty_(body) {
  var first = norm_(body.first);
  var last = norm_(body.last);
  if (!first || !last) return { ok: false, error: 'invalid' };

  if (failedSearches_() >= MAX_FAILED_SEARCHES) return { ok: false, error: 'busy' };

  var all = readGuests_();
  var matches = all.filter(function (g) { return g.first === first && g.last === last; });
  if (matches.length === 0) {
    countFailedSearch_();
    return { ok: false, error: 'not_found' };
  }

  /* Guests with the same Party label RSVP together. A guest with no Party
     label is an invitation of their own and RSVPs only for themself. */
  var invitations = {};
  matches.forEach(function (g) { invitations[g.party ? 'party:' + g.party : 'guest:' + g.id] = true; });
  if (Object.keys(invitations).length > 1) return { ok: false, error: 'ambiguous' };

  var match = matches[0];
  var guests = match.party
    ? all.filter(function (g) { return g.party === match.party; })
    : [match];
  return { ok: true, party: match.party, guests: guests };
}

function readGuests_() {
  var values = sheet_(SHEETS.guests, GUEST_HEADERS).getDataRange().getValues();
  var col = headerIndex_(values[0], GUEST_HEADERS);
  var guests = [];
  var ids = {};
  for (var r = 1; r < values.length; r++) {
    var row = values[r];
    var party = String(row[col['Party']] || '').trim();
    var firstName = String(row[col['First Name']] || '').trim();
    var lastName = String(row[col['Last Name']] || '').trim();
    if (!firstName) continue;   // a blank Party is fine: that guest RSVPs alone
    var id = 'g' + hash_(party + '|' + firstName + '|' + lastName);
    if (ids[id]) continue;   // the same guest listed twice in one party (or twice with no party)
    ids[id] = true;
    guests.push({
      id: id,
      party: party,
      name: (firstName + ' ' + lastName).trim(),
      first: norm_(firstName),
      last: norm_(lastName),
    });
  }
  return guests;
}

/* The latest answer for each guest in the party, so a returning guest can
   see and update what they sent before. */
function previousAnswers_(party, guests) {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEETS.responses);
  if (!sheet || sheet.getLastRow() < 2) return null;
  var values = sheet.getDataRange().getValues();
  var col = headerIndex_(values[0], RESPONSE_HEADERS);
  var byName = {};
  guests.forEach(function (g) { byName[g.name] = g.id; });

  var latest = {};
  var latestAt = {};
  var partyRow = null;
  for (var r = 1; r < values.length; r++) {
    var row = values[r];
    if (String(row[col['Party']]) !== party) continue;
    var id = byName[String(row[col['Guest']])];
    if (!id) continue;
    latest[id] = row;   // rows are appended in order, so later rows win
    latestAt[id] = r;
    partyRow = row;
  }
  if (!partyRow) return null;

  /* Days, lodging and room are only saved with a "yes", so take them from
     the most recent current answer of someone who is coming. A later
     decline for just one guest (saved with blank details) mustn't wipe
     them out. */
  var detailsRow = null, detailsAt = -1;
  Object.keys(latest).forEach(function (id) {
    if (String(latest[id][col['Attending']]) === 'Yes' && latestAt[id] > detailsAt) {
      detailsRow = latest[id];
      detailsAt = latestAt[id];
    }
  });

  var out = { guests: {}, party: {}, submittedAt: dateString_(partyRow[col['Submitted At']]) };
  Object.keys(latest).forEach(function (id) {
    var row = latest[id];
    out.guests[id] = {
      attending: String(row[col['Attending']]) === 'Yes' ? 'yes' : 'no',
      dietary: plain_(row[col['Dietary Restrictions']]),
      songs: plain_(row[col['Song Requests']]),
      advice: plain_(row[col['Marriage Advice']]),
    };
  });
  out.party = detailsRow
    ? {
        days: String(detailsRow[col['Days Staying']] || '').split(',')
          .map(function (s) { return s.trim(); })
          .filter(function (s) { return DAYS.indexOf(s) >= 0; }),
        lodging: LODGING.indexOf(String(detailsRow[col['Lodging']])) >= 0 ? String(detailsRow[col['Lodging']]) : '',
        room: plain_(detailsRow[col['Room or Cabin Number']]),
      }
    : { days: [], lodging: '', room: '' };
  return out;
}

/* ── Settings, notifications, limits ──────────────────────────────────── */

function setting_(name) {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEETS.settings);
  if (!sheet) return '';
  var values = sheet.getDataRange().getValues();
  for (var r = 1; r < values.length; r++) {
    if (String(values[r][0]).trim().toLowerCase() === name.toLowerCase()) return values[r][1];
  }
  return '';
}

function isClosed_() {
  var deadline = setting_('RSVP deadline');
  if (!deadline) return false;
  var end = deadline instanceof Date ? new Date(deadline.getTime()) : new Date(String(deadline));
  if (isNaN(end.getTime())) return false;
  end.setHours(23, 59, 59, 999);
  return new Date() > end;
}

function notify_(party, answers, details) {
  var to = String(setting_('Notify email') || '').trim();
  if (!to) return;
  var lines = answers.map(function (a) {
    return a.name + ': ' + (a.attending === 'Yes' ? 'attending' : 'not attending') +
      (a.dietary ? '\n  Dietary: ' + a.dietary : '') +
      (a.songs ? '\n  Songs: ' + a.songs : '') +
      (a.advice ? '\n  Advice: ' + a.advice : '');
  });
  if (details.days || details.lodging || details.room) {
    lines.push('', 'Days staying: ' + (details.days || '-'),
      'Lodging: ' + (details.lodging || '-'), 'Room or cabin: ' + (details.room || '-'));
  }
  try {
    MailApp.sendEmail(to, 'RSVP from ' + party, lines.join('\n'));
  } catch (err) {
    console.error('RSVP email failed: ' + err);   // the RSVP itself is already saved
  }
}

function failedSearches_() {
  return Number(CacheService.getScriptCache().get(failKey_()) || 0);
}

function countFailedSearch_() {
  var cache = CacheService.getScriptCache();
  cache.put(failKey_(), String(failedSearches_() + 1), 600);
}

function failKey_() {
  return 'failed:' + Math.floor(Date.now() / 600000);
}

/* ── Helpers ──────────────────────────────────────────────────────────── */

/* Lower case, no accents, letters and digits only: "O’Brien" == "obrien" */
function norm_(value) {
  return String(value == null ? '' : value)
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]/g, '');
}

function text_(value, max) {
  return String(value == null ? '' : value).replace(/\r\n?/g, '\n').trim().slice(0, max || MAX_TEXT);
}

/* Text a guest typed must never become a formula in the sheet */
function cell_(value) {
  if (typeof value === 'string' && /^[=+\-@]/.test(value)) return "'" + value;
  return value;
}

/* Sheets keeps the apostrophe cell_ adds as a text marker, not as part of
   the value, so answers read back exactly as the guest typed them */
function plain_(value) {
  return String(value == null ? '' : value);
}

function dateString_(value) {
  return value instanceof Date ? value.toISOString() : String(value || '');
}

function hash_(text) {
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, text, Utilities.Charset.UTF_8);
  return bytes.slice(0, 6).map(function (b) { return ((b + 256) % 256).toString(16).padStart(2, '0'); }).join('');
}

function partyDisplayName_(guests) {
  var firsts = guests.map(function (g) { return g.name.split(' ')[0]; });
  if (firsts.length <= 2) return firsts.join(' & ');
  return firsts.slice(0, -1).join(', ') + ' & ' + firsts[firsts.length - 1];
}

function headerIndex_(header, names) {
  var col = {};
  names.forEach(function (name) {
    var i = header.map(function (h) { return String(h).trim(); }).indexOf(name);
    if (i < 0) throw new Error('Missing column "' + name + '" in the ' + header.join(', ') + ' header row');
    col[name] = i;
  });
  return col;
}

function sheet_(name, headers) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
    sheet.setFrozenRows(1);
  }
  return sheet;
}

function json_(data) {
  return ContentService.createTextOutput(JSON.stringify(data))
    .setMimeType(ContentService.MimeType.JSON);
}

/* ── Setup: run from the Apps Script editor; safe to run again ────────── */

/* The couple, kept in the guest list so the RSVP page can be tried out */
var COUPLE = { party: 'Michael & Melody', last: "O'Brien", first: ['Michael', 'Melody'] };

/* Brings the spreadsheet up to date: works on a blank spreadsheet and on one
   set up earlier, and running it again changes nothing. Guest rows and
   replies already in the sheet are kept; each change is written to the
   execution log. */
function setup() {
  var changes = [];
  setupGuests_(changes);
  if (!SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEETS.responses)) {
    sheet_(SHEETS.responses, RESPONSE_HEADERS);
    changes.push('Created the Responses tab');
  }
  setupSettings_(changes);
  console.log(changes.length ? 'Setup made these changes:\n- ' + changes.join('\n- ') : 'Setup: everything was already up to date');
  return changes;
}

function setupGuests_(changes) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(SHEETS.guests);
  if (!sheet) {
    sheet = sheet_(SHEETS.guests, GUEST_HEADERS);
    changes.push('Created the Guests tab');
  }

  var header = headerRow_(sheet);
  if (!header.some(function (h) { return h; })) {
    writeHeader_(sheet, GUEST_HEADERS);
    changes.push('Added the column headers to Guests');
    header = headerRow_(sheet);
  }

  /* Invite codes are no longer used: drop that column (right to left, so
     deleting one doesn't shift the next) */
  for (var i = header.length - 1; i >= 0; i--) {
    if (header[i].toLowerCase() === 'invite code') {
      sheet.deleteColumn(i + 1);
      changes.push('Removed the Invite Code column from Guests');
    }
  }

  header = headerRow_(sheet);
  GUEST_HEADERS.forEach(function (name) {
    if (header.indexOf(name) < 0) {
      sheet.getRange(1, header.length + 1, 1, 1).setValues([[name]]).setFontWeight('bold');
      header.push(name);
      changes.push('Added the "' + name + '" column to Guests');
    }
  });

  var col = headerIndex_(header, GUEST_HEADERS);
  var values = sheet.getLastRow() > 1
    ? sheet.getRange(2, 1, sheet.getLastRow() - 1, header.length).getValues()
    : [];
  COUPLE.first.forEach(function (first) {
    for (var r = 0; r < values.length; r++) {
      var row = values[r];
      if (String(row[col['Party']]).trim() === COUPLE.party && norm_(row[col['First Name']]) === norm_(first)) {
        if (String(row[col['Last Name']]).trim() !== COUPLE.last) {
          sheet.getRange(r + 2, col['Last Name'] + 1, 1, 1).setValues([[COUPLE.last]]);
          changes.push('Set ' + first + '’s last name to ' + COUPLE.last);
        }
        return;
      }
    }
    var newRow = header.map(function () { return ''; });
    newRow[col['Party']] = COUPLE.party;
    newRow[col['First Name']] = first;
    newRow[col['Last Name']] = COUPLE.last;
    sheet.getRange(sheet.getLastRow() + 1, 1, 1, header.length).setValues([newRow]);
    values.push(newRow);
    changes.push('Added ' + first + ' ' + COUPLE.last + ' to Guests');
  });
}

function setupSettings_(changes) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(SHEETS.settings);
  if (!sheet) {
    sheet = ss.insertSheet(SHEETS.settings);
    changes.push('Created the Settings tab');
  }
  if (!headerRow_(sheet).some(function (h) { return h; })) writeHeader_(sheet, SETTING_ROWS[0]);

  var have = sheet.getLastRow() > 1
    ? sheet.getRange(2, 1, sheet.getLastRow() - 1, 1).getValues().map(function (r) { return String(r[0]).trim().toLowerCase(); })
    : [];
  SETTING_ROWS.slice(1).forEach(function (row) {
    if (have.indexOf(row[0].toLowerCase()) < 0) {
      sheet.getRange(sheet.getLastRow() + 1, 1, 1, row.length).setValues([row]);
      changes.push('Added the "' + row[0] + '" setting');
    }
  });
}

function headerRow_(sheet) {
  var n = sheet.getLastColumn();
  if (!n) return [];
  return sheet.getRange(1, 1, 1, n).getValues()[0].map(function (h) { return String(h).trim(); });
}

function writeHeader_(sheet, headers) {
  sheet.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
  sheet.setFrozenRows(1);
}
