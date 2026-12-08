// Local leads database — SQLite file stored on a Railway Volume.
//
// This is the system of record. It replaces the old design where every lead
// had to round-trip through a Google Apps Script Web App bound to a
// spreadsheet — that path turned out to be unreliable (Apps Script would run
// successfully but the HTTP response back to the caller often got mangled,
// and rows didn't reliably land). A local database on a Railway Volume has
// no such moving parts: no external HTTP hop, no Google auth, nothing that
// needs redeploying in a separate UI.

const path = require('path');
const Database = require('better-sqlite3');

const DB_PATH = process.env.DB_PATH || '/data/leads.db';
const db = new Database(DB_PATH);

// Before ANY schema change: a one-time safety copy of the existing database
// (/data/backups/leads-pre-ghl-<timestamp>.db). See db-backup.js.
require('./db-backup').backupBeforeMigration(db, DB_PATH);

db.pragma('journal_mode = WAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS leads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    target TEXT NOT NULL DEFAULT 'DMA',      -- 'DMA', 'BARR' (BuyAndRentRobots), 'CHECKCHERRY', or 'CHATLEAD'
    date_received TEXT NOT NULL,
    source TEXT,
    name TEXT,
    company TEXT,
    email TEXT,
    phone TEXT,
    location TEXT,
    interest TEXT,
    status TEXT DEFAULT 'New',
    owner TEXT,
    notes TEXT,
    next_follow_up TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

db.exec(`CREATE INDEX IF NOT EXISTS idx_leads_email ON leads(email);`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_leads_target ON leads(target);`);

// Tombstones for leads a human explicitly deleted from /admin. Every
// polling sync (Wix Forms, CheckCherry, CheckCherry Proposals, GHL) shares
// the same upsertLead() path and the same dedup identity — email + target,
// exactly what findLead() already keys on — so without this, a sync that
// runs every 15 minutes silently re-inserts a deleted lead the next time
// it sees the same source record, since there's nothing left in `leads`
// for findLead() to match against once the row is gone. dedup_key is the
// same normalized (lowercased/trimmed) email upsertLead() already stores,
// not a new identity scheme. `source` is recorded for reference only
// (which integration the deleted row came from) — it is not part of the
// match, since the match needs to block *any* source from recreating the
// same email+target, matching how upsertLead() already treats email+target
// as one identity regardless of which source last wrote to it.
db.exec(`
  CREATE TABLE IF NOT EXISTS deleted_leads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    dedup_key TEXT NOT NULL,
    target TEXT NOT NULL,
    source TEXT,
    deleted_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);
db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_deleted_leads_key ON deleted_leads(dedup_key, target);`);

// Migration: adds CheckCherry's UTM tracking columns to a table that may
// already exist and already hold real rows on the production volume — a
// bare ALTER TABLE ADD COLUMN (checked against PRAGMA table_info first, so
// it's a no-op on a DB that already has them) doesn't touch or rewrite any
// existing row data, unlike a CREATE TABLE-based migration would.
const UTM_COLUMNS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'];
const existingColumns = db.prepare(`PRAGMA table_info(leads)`).all().map((c) => c.name);
UTM_COLUMNS.forEach((col) => {
  if (!existingColumns.includes(col)) {
    db.exec(`ALTER TABLE leads ADD COLUMN ${col} TEXT DEFAULT ''`);
  }
});

// Migration: the normalized lead shape (see lead-shape.js). Same ADD COLUMN
// approach as UTM above: no-op once present, never rewrites existing rows.
// Old rows keep these blank; backfill-ghl-fields.js re-derives what it can
// from their legacy interest/notes text.
const SHAPE_COLUMNS = [
  'event_date', 'event_type', 'guest_count', 'budget_range', 'city',
  'secondary_interest', 'lead_type', 'marketing_consent', 'campaign',
  'event_time', // start time as the lead typed it
  'extra', // form answers no field could take (kept off `notes`, which staff edit and syncs would overwrite)
];
const columnsNow = db.prepare(`PRAGMA table_info(leads)`).all().map((c) => c.name);
SHAPE_COLUMNS.forEach((col) => {
  if (!columnsNow.includes(col)) db.exec(`ALTER TABLE leads ADD COLUMN ${col} TEXT DEFAULT ''`);
});

// Migration: Google Ads click ids captured from the landing page (CheckCherry hidden
// field / UTM param). Same additive ADD COLUMN approach; fill-only on update.
const CLICK_ID_COLUMNS = ['gclid', 'gbraid', 'wbraid', 'origin', 'cc_source']; // + CheckCherry's `origin` and free-text `source`
const columnsForClickIds = db.prepare(`PRAGMA table_info(leads)`).all().map((c) => c.name);
CLICK_ID_COLUMNS.forEach((col) => {
  if (!columnsForClickIds.includes(col)) db.exec(`ALTER TABLE leads ADD COLUMN ${col} TEXT DEFAULT ''`);
});

// One row per Google Ads offline click conversion attempt, keyed by source submission id
// ("checkcherry:<id>"). status: 'uploaded' and 'rejected' are terminal (never re-sent);
// 'error' is transient and retried on a later sync (attempts is capped by the caller).
// click_id is unique among terminal rows' lookups (see hasAdsConversionForClick) so one
// click can't be counted twice via two leads.
db.exec(`CREATE TABLE IF NOT EXISTS ads_conversions (
  sid TEXT PRIMARY KEY, click_id TEXT, click_type TEXT, status TEXT NOT NULL, detail TEXT,
  attempts INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);

// Migration: ghl_pushed records whether a lead has been pushed to GHL (see
// ghl-push.js). NULL = pending (eligible to push); anything else is terminal:
// 'pushed', 'legacy', 'excluded_barr', 'excluded_source', 'excluded_proposal'.
//
// SAFETY: the moment the column is first created, EVERY row already in the
// table is stamped 'legacy' — the back catalog (historical Wix / CheckCherry /
// Meta rows) must never be sent to GHL. The ALTER and the stamp run in ONE
// transaction (SQLite DDL is transactional), so a crash between them can't
// leave the existing rows as NULL ("pending") on the next boot. Guarded by the
// column-doesn't-exist check, so it runs exactly once and never re-stamps rows
// added after the migration. (Two independent guards back this up in
// ghl-push.js: pushes only trigger for freshly inserted / still-pending rows,
// and only rows with date_received >= the configured go-live cutoff.)
if (!db.prepare(`PRAGMA table_info(leads)`).all().some((c) => c.name === 'ghl_pushed')) {
  db.transaction(() => {
    db.exec(`ALTER TABLE leads ADD COLUMN ghl_pushed TEXT DEFAULT NULL`);
    db.exec(`UPDATE leads SET ghl_pushed = 'legacy'`);
  })();
  console.log(`ghl_pushed migration: column added, ${db.prepare(`SELECT COUNT(*) n FROM leads WHERE ghl_pushed = 'legacy'`).get().n} existing row(s) marked legacy`);
}

// Emails that CheckCherry has an event (proposal/booking) for, refreshed from
// the events feed on every successful CheckCherry cycle (see sync.js). Stored
// here — not just held in memory — so EVERY source's GHL push can consult it:
// a Wix / Meta / Google lead whose email has a CheckCherry proposal must not be
// tagged new-lead just because it arrived through a different door. Persisting
// it also means a restart doesn't leave the other sources without a set while
// the (slow, ~40s) events fetch runs. Not GHL push state — it is a cache of
// CheckCherry data and is written in every mode, dry-run included.
db.exec(`CREATE TABLE IF NOT EXISTS proposal_emails (email TEXT PRIMARY KEY)`);
db.exec(`CREATE TABLE IF NOT EXISTS sync_state (key TEXT PRIMARY KEY, value TEXT)`);

// One row per CheckCherry proposal event already handled by the "cc-proposal-sent" tagging
// (ghl-push.js tagProposalSentContacts), so each event is tagged at most once and the
// 15-minute sync never re-tags. Additive (CREATE IF NOT EXISTS); only written in live mode.
// One row per source SUBMISSION (Wix submission id, Meta leadgen id, Google lead id, CheckCherry
// lead id; namespaced "wix:…" etc.) already delivered to GHL. Leads dedupe by email in `leads`,
// so a second submission from the same person only updates the stored row; this table is what
// lets every NEW submission reach GHL (as a repeat inquiry) exactly once. Additive; written
// only in live mode.
const submissionsTableExisted = !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'submissions'`).get();
db.exec(`CREATE TABLE IF NOT EXISTS submissions (
  sid TEXT PRIMARY KEY, row_id INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);
// BASELINE: the day this table is first created on a database that already holds leads, every
// submission up to and including that day is treated as already handled (the old code pushed those
// leads without recording their submission ids; without this, the first sync would re-push each of
// them once as a "repeat inquiry"). Only strictly later submissions can become repeat inquiries.
// A fresh/empty database (tests, new installs) gets no baseline.
if (!submissionsTableExisted && db.prepare(`SELECT COUNT(*) n FROM leads`).get().n > 0) {
  db.prepare(`INSERT OR IGNORE INTO sync_state (key, value) VALUES ('submissions_baseline_date', ?)`).run(new Date().toISOString().slice(0, 10));
}
function getSubmissionsBaselineDate() {
  const row = db.prepare(`SELECT value FROM sync_state WHERE key = 'submissions_baseline_date'`).get();
  return row ? row.value : '';
}

db.exec(`CREATE TABLE IF NOT EXISTS cc_proposal_tags (
  event_id TEXT PRIMARY KEY, email TEXT, outcome TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);

// One-time fixup: rows synced before CheckCherry got its own tab were
// routed to DMA/BARR by content keywords alone (the only rule that existed
// at the time), even though their source is 'CheckCherry'. computeTarget()
// below now routes any CheckCherry-sourced lead to 'CHECKCHERRY' regardless
// of content — reclassify whatever's already in the table so it actually
// shows up on the new tab instead of silently staying put forever. Scoped
// to source = 'CheckCherry' exactly, so GHL's 'Chat Lead' rows are
// untouched. Idempotent (only touches rows not already CHECKCHERRY), so
// this runs harmlessly on every boot rather than needing a separate
// one-off script.
db.exec(`UPDATE leads SET target = 'CHECKCHERRY' WHERE source = 'CheckCherry' AND target != 'CHECKCHERRY'`);

// Same fixup, same reasoning, for GHL's Chat Lead rows: computeTarget()
// below now routes source = 'Chat Lead' to 'CHATLEAD', so reclassify
// anything already sitting on DMA/BARR from before that tab existed.
// Scoped to source = 'Chat Lead' exactly, so CheckCherry/BuyAndRentRobots/
// Meta Ads/Google Ads/Wix rows are untouched. Idempotent, runs harmlessly
// on every boot.
//
// Also scoped to date_received >= 2026-01-01 — matching computeTarget()'s
// own date check below and the CHATLEAD tab's own date-filtered display
// query (listChatLeadLeads() in this file) — on purpose: that tab never
// shows anything older, so a pre-2026 Chat Lead row migrated to CHATLEAD
// would vanish from every /admin tab entirely (not DMA/BARR, since its
// target changed away from them; not CHATLEAD, since the date filter
// excludes it). Leaving older rows on DMA/BARR instead means they keep
// showing up exactly where they always have.
//
// Logs before/after DMA/BARR/CHATLEAD counts so the migration is
// verifiable straight from deploy logs, without needing a separate ad-hoc
// query.
const chatLeadMigrationBefore = {
  DMA: db.prepare(`SELECT COUNT(*) n FROM leads WHERE target = 'DMA'`).get().n,
  BARR: db.prepare(`SELECT COUNT(*) n FROM leads WHERE target = 'BARR'`).get().n,
  CHATLEAD: db.prepare(`SELECT COUNT(*) n FROM leads WHERE target = 'CHATLEAD'`).get().n,
};
db.exec(`
  UPDATE leads SET target = 'CHATLEAD'
  WHERE source = 'Chat Lead' AND date_received >= '2026-01-01' AND target != 'CHATLEAD'
`);
const chatLeadMigrationAfter = {
  DMA: db.prepare(`SELECT COUNT(*) n FROM leads WHERE target = 'DMA'`).get().n,
  BARR: db.prepare(`SELECT COUNT(*) n FROM leads WHERE target = 'BARR'`).get().n,
  CHATLEAD: db.prepare(`SELECT COUNT(*) n FROM leads WHERE target = 'CHATLEAD'`).get().n,
};
console.log(
  'Chat Lead target migration — before:', JSON.stringify(chatLeadMigrationBefore),
  'after:', JSON.stringify(chatLeadMigrationAfter)
);

const findByEmailAndTarget = db.prepare(
  `SELECT * FROM leads WHERE email = ? AND target = ? AND email != '' ORDER BY id DESC LIMIT 1`
);

const findDeletion = db.prepare(
  `SELECT 1 FROM deleted_leads WHERE dedup_key = ? AND target = ? LIMIT 1`
);
const recordDeletionStmt = db.prepare(`
  INSERT INTO deleted_leads (dedup_key, target, source, deleted_at)
  VALUES (@dedup_key, @target, @source, datetime('now'))
  ON CONFLICT(dedup_key, target) DO UPDATE SET source = excluded.source, deleted_at = excluded.deleted_at
`);

// True if a human has already deleted this exact email+target from
// /admin — the same identity findLead() uses, so this only ever blocks a
// sync from recreating the specific row that was removed, never a
// different target bucket or a different email.
function isLeadDeleted(email, target) {
  const normalizedEmail = (email || '').toString().trim().toLowerCase();
  if (!normalizedEmail) return false; // no email -> findLead() could never have matched this anyway
  return !!findDeletion.get(normalizedEmail, target);
}

// Tombstones an email+target so upsertLead() skips it on every future
// sync. Idempotent — deleting the same lead twice (or a lead that somehow
// gets recreated and re-deleted) just refreshes deleted_at rather than
// erroring on the unique index.
function recordDeletion(email, target, source) {
  const normalizedEmail = (email || '').toString().trim().toLowerCase();
  if (!normalizedEmail) return; // nothing for a future sync to match against anyway
  recordDeletionStmt.run({ dedup_key: normalizedEmail, target, source: source || '' });
}

const insertLead = db.prepare(`
  INSERT INTO leads (
    target, date_received, source, name, company, email, phone, location, interest,
    status, owner, notes, next_follow_up, utm_source, utm_medium, utm_campaign, utm_content, utm_term, ghl_pushed, gclid, gbraid, wbraid, origin, cc_source,
    event_date, event_type, guest_count, budget_range, city, secondary_interest, lead_type, marketing_consent, campaign, extra, event_time
  )
  VALUES (
    @target, @date_received, @source, @name, @company, @email, @phone, @location, @interest,
    @status, @owner, @notes, @next_follow_up, @utm_source, @utm_medium, @utm_campaign, @utm_content, @utm_term, @ghl_pushed, @gclid, @gbraid, @wbraid, @origin, @cc_source,
    @event_date, @event_type, @guest_count, @budget_range, @city, @secondary_interest, @lead_type, @marketing_consent, @campaign, @extra, @event_time
  )
`);

const updateLeadFields = db.prepare(`
  UPDATE leads SET
    status = COALESCE(NULLIF(@status, ''), status),
    notes = COALESCE(NULLIF(@notes, ''), notes),
    next_follow_up = COALESCE(NULLIF(@next_follow_up, ''), next_follow_up),
    owner = COALESCE(NULLIF(@owner, ''), owner),
    utm_source = COALESCE(NULLIF(@utm_source, ''), utm_source),
    utm_medium = COALESCE(NULLIF(@utm_medium, ''), utm_medium),
    utm_campaign = COALESCE(NULLIF(@utm_campaign, ''), utm_campaign),
    utm_content = COALESCE(NULLIF(@utm_content, ''), utm_content),
    utm_term = COALESCE(NULLIF(@utm_term, ''), utm_term),
    gclid = COALESCE(NULLIF(@gclid, ''), gclid),
    gbraid = COALESCE(NULLIF(@gbraid, ''), gbraid),
    wbraid = COALESCE(NULLIF(@wbraid, ''), wbraid),
    origin = COALESCE(NULLIF(@origin, ''), origin),
    cc_source = COALESCE(NULLIF(@cc_source, ''), cc_source),
    event_date = COALESCE(NULLIF(@event_date, ''), event_date),
    event_type = COALESCE(NULLIF(@event_type, ''), event_type),
    guest_count = COALESCE(NULLIF(@guest_count, ''), guest_count),
    budget_range = COALESCE(NULLIF(@budget_range, ''), budget_range),
    city = COALESCE(NULLIF(@city, ''), city),
    secondary_interest = COALESCE(NULLIF(@secondary_interest, ''), secondary_interest),
    lead_type = COALESCE(NULLIF(@lead_type, ''), lead_type),
    marketing_consent = COALESCE(NULLIF(@marketing_consent, ''), marketing_consent),
    campaign = COALESCE(NULLIF(@campaign, ''), campaign),
    extra = COALESCE(NULLIF(@extra, ''), extra),
    event_time = COALESCE(NULLIF(@event_time, ''), event_time),
    updated_at = datetime('now')
  WHERE id = @id
`);

// How the app recognizes a BuyAndRentRobots lead: a keyword match, not a
// stored brand flag. Shared with ghl-push.js, which must exclude BARR leads
// from the DMA Events GHL funnel. Deliberately NOT broadened to plain "robot"
// — DMA sells robotics/Glambot too.
const BARR_PATTERN = /humanoid|robot rental|buyandrentrobots/i;

// Every form on DMA's Wix site (sync.js labels them "Wix Form - <name>") is always DMA,
// even if the visitor's text says "humanoid" etc. None of the site's forms is a
// BuyAndRentRobots form; only the BARR site's own intake (POST /webhook/barr-lead) and
// genuine BuyAndRentRobots sources produce BARR.
const DMA_WIX_SOURCE = /^Wix Form - /i;

// Exposed so callers can compute the target a lead would land in before
// they actually upsert it (e.g. to look up its current row first).
//
// CheckCherry and GHL's Chat Lead each get their own tab: a source of
// exactly 'CheckCherry' or 'Chat Lead' routes there regardless of what the
// interest text says, taking priority over the DMA/BARR content-keyword
// check below. These are exact source checks, not a broader pattern match,
// so CheckCherry/BuyAndRentRobots/Meta Ads/Google Ads/Wix routing is
// unaffected and keeps going by content same as before.
//
// The Chat Lead tab only ever displays date_received >= 2026-01-01 (see
// listChatLeadLeads() below), so that check is gated the same way here:
// an older Chat Lead row keeps routing to DMA/BARR by content instead of
// CHATLEAD, where it would otherwise vanish from every /admin tab (not
// DMA/BARR, since it's no longer their target; not CHATLEAD, since its
// date filter would exclude it). In practice every real Chat Lead synced
// so far is well within 2026, so this only matters for a manually-added
// or backdated one.
function computeTarget(data) {
  const source = data.source || '';
  if (data.target === 'DMA') return 'DMA'; // a mapper that knows the form is DMA's
  if (source === 'CheckCherry') return 'CHECKCHERRY';
  if (source === 'Chat Lead') {
    const dateReceived = data.dateReceived || new Date().toISOString().slice(0, 10);
    if (dateReceived >= '2026-01-01') return 'CHATLEAD';
  }
  if (DMA_WIX_SOURCE.test(source)) return 'DMA';
  // Same text the old folded `interest` carried (every submitted answer), so a
  // row's target doesn't change now that answers live in separate fields.
  const text = [data.interest, data.secondaryInterest, data.eventType, data.budgetRange, data.guestCount, data.leadType, data.extra]
    .filter(Boolean).join(' ');
  return BARR_PATTERN.test(source + ' ' + text) ? 'BARR' : 'DMA';
}

// Returns the existing lead row for a given email + target, or undefined if
// there's no match — the same lookup upsertLead() does internally, exposed
// so callers can check a lead's current state (e.g. its notes) before
// deciding whether to do expensive work ahead of an upsert.
function findLead(email, target) {
  const normalizedEmail = (email || '').toString().trim().toLowerCase();
  if (!normalizedEmail) return undefined;
  return findByEmailAndTarget.get(normalizedEmail, target);
}

// camelCase shape fields on a lead -> snake_case columns (blank when absent).
function shapeParams(data) {
  const v = (x) => (x == null ? '' : String(x).trim());
  return {
    event_date: v(data.eventDate), event_type: v(data.eventType), guest_count: v(data.guestCount),
    budget_range: v(data.budgetRange), city: v(data.city), secondary_interest: v(data.secondaryInterest),
    lead_type: v(data.leadType), marketing_consent: v(data.marketingConsent), campaign: v(data.campaign),
    extra: v(data.extra), event_time: v(data.eventTime),
    gclid: v(data.gclid), gbraid: v(data.gbraid), wbraid: v(data.wbraid),
    origin: v(data.origin), cc_source: v(data.ccSource),
  };
}

function getAdsConversion(sid) {
  return db.prepare(`SELECT * FROM ads_conversions WHERE sid = ?`).get(sid);
}
// True when a DIFFERENT submission already has a non-error upload for this click id.
function hasAdsConversionForClick(clickId, exceptSid) {
  return !!db.prepare(`SELECT 1 FROM ads_conversions WHERE click_id = ? AND sid != ? AND status IN ('uploaded','rejected')`).get(clickId, exceptSid || '');
}
function recordAdsConversion({ sid, clickId, clickType, status, detail }) {
  db.prepare(`INSERT INTO ads_conversions (sid, click_id, click_type, status, detail) VALUES (?,?,?,?,?)
    ON CONFLICT(sid) DO UPDATE SET status = excluded.status, detail = excluded.detail, click_id = excluded.click_id,
      click_type = excluded.click_type, attempts = attempts + 1, updated_at = datetime('now')`)
    .run(sid, clickId, clickType, status, String(detail || '').slice(0, 1000));
}

function upsertLead(data) {
  const target = computeTarget(data);
  const email = (data.email || '').toString().trim().toLowerCase();

  // A human deleted this exact email+target from /admin — every sync
  // (Wix Forms, CheckCherry, CheckCherry Proposals, GHL) shares this same
  // upsert path, so checking here once covers all of them rather than
  // needing a per-sync guard. Only ever blocks recreating the specific
  // row that was removed; a genuinely different email sails through
  // untouched.
  if (isLeadDeleted(email, target)) {
    return { action: 'skipped_deleted', target };
  }

  const existing = findLead(email, target);

  if (existing) {
    updateLeadFields.run({
      id: existing.id,
      status: data.status || '',
      notes: data.notes || '',
      next_follow_up: data.nextFollowUp || '',
      owner: data.owner || '',
      // Only overwritten when the new value is non-empty (see
      // updateLeadFields' COALESCE/NULLIF above) — this is what lets a
      // plain re-sync backfill UTM data onto a lead that predates this
      // column existing, without needing a separate one-off script.
      utm_source: data.utmSource || '',
      utm_medium: data.utmMedium || '',
      utm_campaign: data.utmCampaign || '',
      utm_content: data.utmContent || '',
      utm_term: data.utmTerm || '',
      ...shapeParams(data),
    });
    return { action: 'updated', id: existing.id, target };
  }

  const info = insertLead.run({
    target,
    // Callers can pass an explicit dateReceived (e.g. a CSV backfill's real
    // created_time) to preserve the lead's actual received date instead of
    // defaulting to today — used by the Meta Ads sync for historical rows.
    date_received: data.dateReceived || new Date().toISOString().slice(0, 10),
    source: data.source || '',
    name: data.name || '',
    company: data.company || '',
    // Stored lowercased/trimmed to match how findLead() queries — email is
    // compared with a plain SQL "=" (no COLLATE NOCASE), so a mixed-case
    // email that isn't also normalized at write time silently fails to
    // match itself on a later sync, producing a duplicate row instead of
    // an update.
    email,
    phone: data.phone || '',
    location: data.location || '',
    interest: data.interest || '',
    status: data.status || 'New',
    owner: data.owner || '',
    notes: data.notes || '',
    next_follow_up: data.nextFollowUp || 'Yes',
    utm_source: data.utmSource || '',
    utm_medium: data.utmMedium || '',
    utm_campaign: data.utmCampaign || '',
    utm_content: data.utmContent || '',
    utm_term: data.utmTerm || '',
    // NULL = pending push. Callers that know a row must never be pushed
    // (e.g. CheckCherry proposal-event rows) pass an explicit terminal value.
    ghl_pushed: data.ghlPushed || null,
    ...shapeParams(data),
  });
  return { action: 'inserted', id: info.lastInsertRowid, target };
}

function listLeads(target) {
  if (target) {
    return db.prepare(`SELECT * FROM leads WHERE target = ? ORDER BY id DESC`).all(target);
  }
  return db.prepare(`SELECT * FROM leads ORDER BY id DESC`).all();
}

// Powers the /admin GHL tab: unlike DMA/BARR/CheckCherry (which show every
// row for their target regardless of date), this tab is explicitly scoped
// to dateReceived >= 2026-01-01 — anything older is left off. Queries by
// source rather than target so it stays correct even if some historical
// Chat Lead row's target were ever out of sync with its source.
function listChatLeadLeads() {
  return db.prepare(
    `SELECT * FROM leads WHERE source = 'Chat Lead' AND date_received >= '2026-01-01' ORDER BY id DESC`
  ).all();
}

function getLead(id) {
  return db.prepare(`SELECT * FROM leads WHERE id = ?`).get(id);
}

function updateLeadFromAdmin(id, fields) {
  db.prepare(`
    UPDATE leads SET
      status = @status,
      owner = @owner,
      notes = @notes,
      next_follow_up = @next_follow_up,
      updated_at = datetime('now')
    WHERE id = @id
  `).run({ id, ...fields });
}

// Records a tombstone for this row's email+target before removing it, so
// the next sync cycle doesn't silently bring it right back — see
// isLeadDeleted()/recordDeletion() above. Looked up here (rather than
// requiring the caller to pass the row) so every caller gets this for
// free; a row with no email is deleted with no tombstone recorded, since
// findLead() could never have matched it back to a sync record anyway.
function deleteLead(id) {
  const lead = db.prepare(`SELECT email, target, source FROM leads WHERE id = ?`).get(id);
  if (lead) recordDeletion(lead.email, lead.target, lead.source);
  db.prepare(`DELETE FROM leads WHERE id = ?`).run(id);
}

function addLeadFromAdmin(fields) {
  const info = insertLead.run({
    target: fields.target || 'DMA',
    date_received: fields.date_received || new Date().toISOString().slice(0, 10),
    source: fields.source || 'Manual entry',
    name: fields.name || '',
    company: fields.company || '',
    email: (fields.email || '').toString().trim().toLowerCase(),
    phone: fields.phone || '',
    location: fields.location || '',
    interest: fields.interest || '',
    status: fields.status || 'New',
    owner: fields.owner || '',
    notes: fields.notes || '',
    next_follow_up: fields.next_follow_up || 'Yes',
    // Manual entries don't have UTM data of their own, but the column still
    // needs a value for the prepared statement — pass through whatever was
    // given (matching this function's existing snake_case field naming),
    // blank otherwise.
    utm_source: fields.utm_source || '',
    utm_medium: fields.utm_medium || '',
    utm_campaign: fields.utm_campaign || '',
    utm_content: fields.utm_content || '',
    utm_term: fields.utm_term || '',
    ghl_pushed: 'excluded_source', // manual entries are never pushed to GHL
    ...shapeParams({ eventTime: fields.eventTime }),
  });
  return info.lastInsertRowid;
}

// Rows received on/after `since`, newest first — for the admin GHL dry-run
// preview (which evaluates them read-only, regardless of ghl_pushed).
function listLeadsSince(since, limit) {
  return db.prepare(`SELECT * FROM leads WHERE date_received >= ? ORDER BY id DESC LIMIT ?`).all(since, limit);
}

const replaceProposalEmails = db.transaction((emails) => {
  db.exec(`DELETE FROM proposal_emails`);
  const ins = db.prepare(`INSERT OR IGNORE INTO proposal_emails (email) VALUES (?)`);
  for (const e of emails) ins.run(e);
  db.prepare(`INSERT INTO sync_state (key, value) VALUES ('proposal_emails_loaded_at', datetime('now'))
              ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run();
});

// Replaces the stored set with the latest successfully-fetched one (all-or-
// nothing). Only call with a COMPLETE set — never after a failed fetch.
function setProposalEmails(emailSet) {
  replaceProposalEmails([...emailSet]);
}

// { loaded, loadedAt, count } — loaded=false until the first successful load.
function getProposalState() {
  const row = db.prepare(`SELECT value FROM sync_state WHERE key = 'proposal_emails_loaded_at'`).get();
  return {
    loaded: !!row,
    loadedAt: row ? row.value : null,
    count: row ? db.prepare(`SELECT COUNT(*) n FROM proposal_emails`).get().n : 0,
  };
}

function hasProposalEmail(email) {
  const e = (email || '').toString().trim().toLowerCase();
  if (!e) return false;
  return !!db.prepare(`SELECT 1 FROM proposal_emails WHERE email = ?`).get(e);
}

function hasSubmission(sid) {
  return !!db.prepare(`SELECT 1 FROM submissions WHERE sid = ?`).get(String(sid));
}

function recordSubmission(sid, rowId) {
  db.prepare(`INSERT OR IGNORE INTO submissions (sid, row_id) VALUES (?, ?)`).run(String(sid), rowId || null);
}

function getProposalTagOutcome(eventId) {
  const row = db.prepare(`SELECT outcome FROM cc_proposal_tags WHERE event_id = ?`).get(String(eventId));
  return row ? row.outcome : null;
}

function recordProposalTag(eventId, email, outcome) {
  db.prepare(`INSERT OR IGNORE INTO cc_proposal_tags (event_id, email, outcome) VALUES (?, ?, ?)`).run(String(eventId), email || '', outcome);
}

// GHL push state for one row: { ghl_pushed, date_received, target, ... }.
function getGhlState(id) {
  return db.prepare(`SELECT id, ghl_pushed, date_received, target, created_at, status FROM leads WHERE id = ?`).get(id);
}

// Only ever moves a row OUT of pending (NULL) — never overwrites a terminal
// state such as 'legacy', so a bug elsewhere can't re-arm a locked-out row.
function markGhlPushed(id, value) {
  return db.prepare(`UPDATE leads SET ghl_pushed = ? WHERE id = ? AND ghl_pushed IS NULL`).run(value, id).changes;
}

module.exports = {
  db,
  getSubmissionsBaselineDate,
  getAdsConversion,
  hasAdsConversionForClick,
  recordAdsConversion,
  BARR_PATTERN,
  DMA_WIX_SOURCE,
  getGhlState,
  setProposalEmails,
  getProposalState,
  hasProposalEmail,
  hasSubmission,
  recordSubmission,
  getProposalTagOutcome,
  recordProposalTag,
  markGhlPushed,
  listLeadsSince,
  upsertLead,
  findLead,
  computeTarget,
  listLeads,
  listChatLeadLeads,
  getLead,
  updateLeadFromAdmin,
  addLeadFromAdmin,
  deleteLead,
  DB_PATH,
};
