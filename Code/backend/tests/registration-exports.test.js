import assert from 'node:assert/strict';
import test from 'node:test';
import { teamCsv } from '../src/registration-exports.js';

test('team CSV retains all rows and safely quotes formulas and multiline text', () => {
  const rows = Array.from({ length: 53 }, (_, index) => ({
    id: `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`, game_name: 'Mobile Legends',
    team_name: index === 0 ? '=HYPERLINK("https://example.com","fake")' : `Team ${index}`,
    status: index === 0 ? 'rejected' : 'submitted', payment_verified: false,
    rejection_reason: index === 0 ? 'Missing receipt, "please retry"\nContact organizer' : null,
    submitted_at: '2026-12-16T00:00:00Z', reviewed_at: null, reviewed_by: null,
  }));
  const csv = teamCsv(rows, 'https://example.com');
  assert.equal(csv.trimEnd().split('\r\n').length, rows.length + 1);
  assert.ok(csv.includes('"Team 52"'));
  assert.ok(csv.startsWith('\uFEFF'));
  assert.ok(csv.includes('"\'=HYPERLINK(""https://example.com"",""fake"")"'));
  assert.ok(csv.includes('Missing receipt, ""please retry""\nContact organizer'));
  assert.ok(csv.includes('16 Dec 2026, 05:30'));
});
