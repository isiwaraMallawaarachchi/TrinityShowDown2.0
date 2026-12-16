import assert from 'node:assert/strict';
import test from 'node:test';
import { unzipSync, strFromU8 } from 'fflate';
import sharp from 'sharp';
import { teamCsv, teamWorkbook } from '../src/registration-exports.js';

test('team exports retain all rows, quote hostile text, and handle missing or invalid bills', async () => {
  const rows = Array.from({ length: 53 }, (_, index) => ({
    id: `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`, game: 'mlbb', game_name: 'Mobile Legends',
    team_name: index === 0 ? '=HYPERLINK("https://example.com","fake")' : `Team ${index}`,
    status: index === 0 ? 'rejected' : 'submitted', payment_verified: false,
    rejection_reason: index === 0 ? 'Missing receipt, "please retry"\nContact organizer' : null,
    submitted_at: '2026-12-16T00:00:00Z', reviewed_at: null, reviewed_by: null,
  }));
  const original = await sharp({ create: { width: 140, height: 400, channels: 3, background: '#abcdef' } }).webp().toBuffer();
  const requests = [];
  const bytes = await teamWorkbook(rows, [{ id: 'mlbb', name: 'Mobile Legends' }], 'https://example.com', async ids => {
    requests.push(ids);
    return ids.filter(id => [rows[0].id, rows[1].id].includes(id)).map(registration_id => ({ registration_id,
      bytes: registration_id === rows[0].id ? original : Buffer.from('corrupt image'),
    }));
  });
  assert.deepEqual(requests.flat(), rows.map(row => row.id));
  assert.ok(requests.every(ids => ids.length <= 4));
  const files = unzipSync(bytes);
  const sheet = strFromU8(files['xl/worksheets/sheet1.xml']);
  const strings = strFromU8(files['xl/sharedStrings.xml']);
  assert.match(sheet, /<autoFilter ref="B6:K59"/);
  assert.match(sheet, /sqref="C7:C59"/);
  assert.match(sheet, /sqref="D7:D59"/);
  assert.match(sheet, /r="B7"[^>]*t="s"/, 'a formula-like team name remains typed text');
  assert.match(sheet, /r="G7"[^>]*><f>HYPERLINK/, 'only the original bill link is a formula');
  assert.match(strings, /Preview unavailable/);
  const images = Object.keys(files).filter(name => /^xl\/media\//.test(name));
  assert.equal(images.length, 1);
  const info = await sharp(files[images[0]]).metadata();
  assert.equal(info.format, 'jpeg');
  assert.ok(info.height <= 200 && info.width <= 224);
  assert.equal(info.width / info.height, 140 / 400, 'preview keeps the complete bill aspect ratio');
  const csv = teamCsv(rows, 'https://example.com');
  assert.ok(csv.startsWith('\uFEFF'));
  assert.ok(csv.includes('"\'=HYPERLINK(""https://example.com"",""fake"")"'));
  assert.ok(csv.includes('Missing receipt, ""please retry""\nContact organizer'));
  assert.ok(csv.includes('16 Dec 2026, 05:30'));
});
