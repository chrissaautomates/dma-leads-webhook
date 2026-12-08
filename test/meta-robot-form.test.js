const { test } = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');
const fs = require('fs');

process.env.DB_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'robot-')), 'leads.db');
const { mapMetaAdsRow } = require('../sync');
const { upsertLead } = require('../db');

const row = {
  id: 'l:1', created_time: '2026-12-08T10:00:00-05:00', campaign_name: 'Holiday',
  'when_is_your_event?': 'mid December', 'what_kind_of_event_will_you_be_using_the_robots_for?': 'humanoid show at our gala',
  email: 'sample@example.com', phone: 'p:+14165550100', first_name: 'Sample', last_name: 'Person',
  'start_time_or_time_of_event': '6:00 PM',
  company_name: 'Sample Co', city: 'Toronto', lead_status: '',
};

test('Holiday Robot Form rows keep their answers and are filed under DMA', () => {
  const lead = mapMetaAdsRow(row);
  assert.strictEqual(lead.name, 'Sample Person');
  assert.strictEqual(lead.company, 'Sample Co');
  assert.strictEqual(lead.phone, '+14165550100');
  assert.strictEqual(lead.city, 'Toronto');
  assert.strictEqual(lead.eventTime, '6:00 PM');
  assert.strictEqual(lead.eventType, 'humanoid show at our gala');
  assert.strictEqual(lead.extra, 'Event date: mid December');
  assert.strictEqual(upsertLead(lead).target, 'DMA');
});
