import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import sharp from 'sharp';
import { createApp } from '../src/app.js';
import { hashPassword } from '../src/auth.js';
import { pubgOpenPrivacyNotice, pubgOpenRegistrationProfile, trinityBankInstructions } from '../../shared/registration-rules.mjs';

const sizes = { 'pubg-mobile': 4, 'cod-mobile': 5, mlbb: 5, 'clash-of-clans': 5 };
const publishingSql = () => readFile(new URL('../../database/publish_pubg_open_registration.sql', import.meta.url), 'utf8');

async function fixture(t, publishNow = true) {
  const db = await PGlite.create();
  t.after(() => db.close());
  for (const file of ['001_initial.sql', '002_media.sql', '003_team_players.sql', '004_player_claims_per_game.sql', '005_public_registration_deadline.sql']) {
    await db.exec(await readFile(new URL('../../database/migrations/' + file, import.meta.url), 'utf8'));
  }
  await db.exec(`
    INSERT INTO trinity.editions(slug, title) VALUES ('trinity-showdown', 'Test edition');
    INSERT INTO trinity.privacy_notices(version, body) VALUES ('test', 'Original test notice');
    INSERT INTO trinity.media(key, content_type, bytes) VALUES ('rules/test', 'application/pdf', convert_to('%PDF-test', 'UTF8'));
    INSERT INTO trinity.institutions(name) VALUES ('Test University');
    INSERT INTO trinity.organizers(email, display_name, password_hash) VALUES ('reviewer@example.com', 'Test reviewer', 'unused-test-hash');
    INSERT INTO trinity.edition_games(edition_id, game_id, display_order, registration_opens_at, registration_closes_at)
      SELECT e.id, g.id, g.id, now() - interval '1 hour', now() + interval '1 hour' FROM trinity.editions e CROSS JOIN trinity.games g;
    INSERT INTO trinity.registration_forms(edition_game_id, version, privacy_notice_id, rulebook_version, rulebook_key,
      fee_lkr, bank_instructions, min_starters, max_starters, min_substitutes, max_substitutes)
      SELECT eg.id, 1, n.id, 'test', 'rules/test', 1000, 'Original bank instructions',
        CASE WHEN g.slug = 'pubg-mobile' THEN 4 ELSE 5 END,
        CASE WHEN g.slug = 'pubg-mobile' THEN 4 ELSE 5 END, 0,
        CASE WHEN g.slug IN ('pubg-mobile', 'mlbb') THEN 2 ELSE 1 END
      FROM trinity.edition_games eg JOIN trinity.games g ON g.id = eg.game_id CROSS JOIN trinity.privacy_notices n;
    UPDATE trinity.edition_games eg SET active_form_id = f.id FROM trinity.registration_forms f WHERE f.edition_game_id = eg.id;
    CREATE ROLE pubg_test_api;
  `);
  await db.exec((await readFile(new URL('../../database/grant_runtime.sql', import.meta.url), 'utf8')).replaceAll(':"runtime_role"', 'pubg_test_api'));
  await db.exec('SET ROLE pubg_test_api');
  const events = [];
  const apiDb = { query: db.query.bind(db), connect: async () => ({ query: db.query.bind(db), release() {} }) };
  const config = { edition: 'trinity-showdown', registrationEnabled: true, acceptAnyUniversity: true,
    receiptEmailEnabled: false, allowedOrigins: [], registrationLog: event => events.push(event) };
  const server = createApp(apiDb, config).listen(0, '127.0.0.1');
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  config.origin = origin;
  config.allowedOrigins.push(origin);
  const event = async () => (await (await fetch(origin + '/api/public/event')).json());
  async function publish() {
    await db.exec('RESET ROLE');
    await db.exec(await publishingSql());
    await db.exec('SET ROLE pubg_test_api');
  }
  if (publishNow) await publish();
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#123456' } }).png().toBuffer();
  const photo = new Blob([png], { type: 'image/png' });
  async function make(game = 'pubg-mobile', { substitutes = 0, university = 'Test University', openTeam = false, prefix = '' } = {}) {
    const settings = (await event()).games[game];
    const modern = settings.registrationProfile === pubgOpenRegistrationProfile;
    const data = new FormData();
    for (const [key, value] of Object.entries({ requestId: randomUUID(), formId: settings.formId, rulesAccepted: 'true',
      teamName: 'PRIVATE_TEAM', 'leader.email': 'private@example.com' })) data.set(key, value);
    if (university !== undefined && university !== null) data.set('university', university);
    if (modern || openTeam) data.set('openTeam', String(openTeam));
    const slots = ['leader', ...Array.from({ length: sizes[game] - 1 }, (_, i) => 'player-' + (i + 2)),
      ...Array.from({ length: substitutes }, (_, i) => 'sub-' + (i + 1))];
    for (const field of ['teamLogo', 'paymentProof', 'leader.portrait']) data.set(field, photo, 'PRIVATE_FILENAME.png');
    for (const slot of slots) {
      data.set(slot + '.name', 'PRIVATE_NAME ' + slot);
      data.set(slot + '.studentId', prefix + '000-' + slot);
      data.set(slot + '.gameName', 'PRIVATE_HANDLE ' + slot);
      data.set(slot + '.gameId', 'PRIVATE_GAME_ID ' + slot);
      if (modern || ['leader', 'player-2'].includes(slot)) data.set(slot + '.phone', '0771234567');
      if (modern) data.set(slot + '.address', 'PRIVATE_ADDRESS ' + slot);
      if (game === 'clash-of-clans') data.set(slot + '.townHallLevel', '13');
      for (const side of ['idFront', 'idBack']) data.set(slot + '.' + side, photo, 'PRIVATE_FILENAME.png');
    }
    return data;
  }
  const post = (data, game = 'pubg-mobile') => fetch(origin + '/api/public/registrations/' + game, {
    method: 'POST', headers: { Origin: origin }, body: data,
  });
  let cookie;
  async function login() {
    const password = 'synthetic-password-1';
    await db.query('UPDATE trinity.organizers SET password_hash = $1', [await hashPassword(password)]);
    const response = await fetch(origin + '/api/organizer/login', { method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'reviewer@example.com', password }) });
    assert.equal(response.status, 200);
    await response.arrayBuffer();
    cookie = response.headers.get('set-cookie').split(';')[0];
  }
  const details = async id => (await (await fetch(origin + '/api/organizer/registrations/' + id, { headers: { Cookie: cookie } })).json());
  const decision = id => fetch(origin + '/api/organizer/registrations/' + id + '/decision', {
    method: 'POST', headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ expectedStatus: 'submitted', decision: 'approved', paymentVerified: true }),
  });
  const exportCsv = () => fetch(origin + '/api/organizer/registrations/export.csv', { headers: { Cookie: cookie } });
  return { db, config, events, origin, event, publish, make, post, login, details, decision, exportCsv };
}

async function received(response) {
  assert.equal(response.status, 201, await response.clone().text());
  return (await response.json()).reference;
}

test('publishing the PUBG open form preserves other games, old submissions, retries and rulebook bytes', async t => {
  const f = await fixture(t, false);
  const before = await f.event();
  const legacy = await f.make();
  const reference = await received(await f.post(legacy));
  const saved = (await f.db.query('SELECT * FROM trinity.registrations WHERE id = $1', [reference])).rows;
  const oldPdf = Buffer.from(await (await fetch(f.origin + before.games['pubg-mobile'].rulebookUrl)).arrayBuffer());
  await f.publish();
  await f.publish();
  const after = await f.event();
  for (const game of ['cod-mobile', 'mlbb', 'clash-of-clans']) assert.deepEqual(after.games[game], before.games[game]);
  assert.deepEqual(after.edition, before.edition);
  const settings = after.games['pubg-mobile'];
  assert.equal(settings.registrationProfile, pubgOpenRegistrationProfile);
  assert.notEqual(settings.formId, before.games['pubg-mobile'].formId);
  assert.equal(settings.starters, 4);
  assert.equal(settings.substitutes, 2);
  assert.equal(Number(settings.fee), 1000);
  assert.equal(settings.bankInstructions, trinityBankInstructions);
  assert.equal(settings.rulebookVersion, before.games['pubg-mobile'].rulebookVersion);
  assert.deepEqual(Buffer.from(await (await fetch(f.origin + settings.rulebookUrl)).arrayBuffer()), oldPdf);
  assert.equal(await (await fetch(f.origin + settings.privacyUrl)).text(), 'Trinity Showdown privacy notice · Version ' + pubgOpenPrivacyNotice.version + '\n\n' + pubgOpenPrivacyNotice.body + '\n');
  assert.equal(await received(await f.post(legacy)), reference);
  assert.deepEqual((await f.db.query('SELECT * FROM trinity.registrations WHERE id = $1', [reference])).rows, saved);
  legacy.set('requestId', randomUUID());
  assert.equal((await f.post(legacy)).status, 409);
  assert.equal((await f.db.query('SELECT count(*)::int AS count FROM trinity.registration_forms')).rows[0].count, 5);
});

test('PUBG accepts optional university and explicit open teams with zero, one or two substitutes', async t => {
  const f = await fixture(t);
  await f.login();
  for (const [substitutes, university, openTeam] of [[0, '', false], [1, 'University A and University B', true], [2, 'Test University', false]]) {
    const data = await f.make('pubg-mobile', { substitutes, university, openTeam });
    if (substitutes === 0) data.delete('university');
    data.set('leader.studentId', '000012345678');
    data.set('leader.address', 'ආ'.repeat(250));
    const reference = await received(await f.post(data));
    const entry = await f.details(reference);
    assert.equal(entry.players.length, 4 + substitutes);
    assert.equal(entry.players[0].student_number, '000012345678');
    assert.equal(entry.players[0].fields.address, 'ආ'.repeat(250));
    assert.ok(entry.players.every(player => player.fields.address && player.fields.phone));
    assert.equal(entry.entry_fields.teamAffiliation, university && !openTeam ? 'university' : 'open');
    assert.equal(entry.entry_fields.universityName, university && !openTeam ? university : null);
    if (!university || openTeam) {
      const { rows: [savedUniversity] } = await f.db.query(`SELECT jsonb_typeof(extra_fields->'universityName') AS university_type,
        extra_fields->>'teamAffiliation' AS affiliation FROM trinity.registrations WHERE id = $1`, [reference]);
      assert.deepEqual(savedUniversity, { university_type: 'null', affiliation: 'open' });
    }
    const saved = f.events.find(event => event.event === 'registration_saved' && event.registrationReference === reference);
    assert.equal(saved.fileCount, 11 + substitutes * 2);
  }
  const csv = await (await f.exportCsv()).text();
  assert.match(csv, /University ID \/ NIC number/);
  assert.match(csv, /Player address/);
  assert.match(csv, /PRIVATE_ADDRESS sub-2/);
  assert.match(csv, /Open team/);
  const publicData = JSON.stringify(await f.event());
  const logs = JSON.stringify(f.events);
  for (const secret of ['PRIVATE_ADDRESS', 'PRIVATE_NAME', '000012345678', 'private@example.com']) {
    assert.ok(!publicData.includes(secret));
    assert.ok(!logs.includes(secret));
  }
});

for (const field of ['phone', 'address']) {
  test('PUBG requires ' + field + ' for every selected player, including both substitutes', async t => {
    const f = await fixture(t);
    for (const slot of ['leader', 'player-2', 'player-3', 'player-4', 'sub-1', 'sub-2']) {
      const data = await f.make('pubg-mobile', { substitutes: 2, university: '' });
      data.delete(slot + '.' + field);
      const response = await f.post(data);
      assert.equal(response.status, 400);
      assert.match((await response.json()).error, new RegExp(slot + ' ' + (field === 'phone' ? 'contact number' : 'address')));
    }
    assert.equal((await f.db.query('SELECT count(*)::int AS count FROM trinity.registrations')).rows[0].count, 0);
  });
}

test('PUBG open registration preserves approved-only per-game checks and other games keep their original required fields', async t => {
  const f = await fixture(t);
  await f.login();
  const first = await received(await f.post(await f.make('pubg-mobile', { university: '', openTeam: true })));
  const second = await received(await f.post(await f.make('pubg-mobile', { university: '' })));
  const accepted = await f.decision(first);
  assert.equal(accepted.status, 200);
  await accepted.arrayBuffer();
  const conflict = await f.decision(second);
  assert.equal(conflict.status, 409);
  await conflict.arrayBuffer();
  assert.equal((await f.details(second)).status, 'submitted');
  assert.equal((await f.post(await f.make('pubg-mobile', { university: '' }))).status, 409);
  for (const game of ['cod-mobile', 'mlbb', 'clash-of-clans']) {
    const data = await f.make(game);
    const missingUniversity = await f.make(game, { university: '' });
    const response = await f.post(missingUniversity, game);
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /University name/);
    assert.equal(data.has('player-3.phone'), false);
    assert.equal(data.has('leader.address'), false);
    await received(await f.post(data, game));
  }
});

test('PUBG can accept an open team without an approved university list, without opening the other games', async t => {
  const f = await fixture(t);
  f.config.acceptAnyUniversity = false;
  await f.db.exec('RESET ROLE');
  await f.db.exec('DELETE FROM trinity.institutions');
  await f.db.exec('SET ROLE pubg_test_api');
  const before = await f.event();
  assert.deepEqual(before.institutions, []);
  assert.equal(before.games['pubg-mobile'].open, true);
  for (const game of ['cod-mobile', 'mlbb', 'clash-of-clans']) assert.equal(before.games[game].open, false);
  await received(await f.post(await f.make('pubg-mobile', { university: '', openTeam: true })));
  const after = await f.event();
  assert.deepEqual(after.institutions, []);
  for (const game of ['cod-mobile', 'mlbb', 'clash-of-clans']) assert.deepEqual(after.games[game], before.games[game]);
  const { rows: [{ id }] } = await f.db.query("SELECT id FROM trinity.institutions WHERE name = 'Open team'");
  const invalid = await f.make('cod-mobile', { university: id });
  assert.equal((await f.post(invalid, 'cod-mobile')).status, 400);
});
