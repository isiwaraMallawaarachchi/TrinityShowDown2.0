import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import sharp from 'sharp';
import { createApp } from '../src/app.js';
import { hashPassword } from '../src/auth.js';

const gameSizes = { 'cod-mobile': 5, 'pubg-mobile': 4, mlbb: 5, 'clash-of-clans': 5 };
const migration = () => readFile(new URL('../../database/migrations/004_player_claims_per_game.sql', import.meta.url), 'utf8');

async function fixture(t, upgrade = true) {
  const db = await PGlite.create();
  t.after(() => db.close());
  for (const name of ['001_initial.sql', '002_media.sql', '003_team_players.sql']) {
    await db.exec(await readFile(new URL('../../database/migrations/' + name, import.meta.url), 'utf8'));
  }
  if (upgrade) await db.exec(await migration());
  await db.exec(await readFile(new URL('../../database/migrations/005_public_registration_deadline.sql', import.meta.url), 'utf8'));
  const { rows: [{ id: institution }] } = await db.query("INSERT INTO trinity.institutions(name) VALUES ('Test University') RETURNING id");
  const { rows: [{ id: organizer }] } = await db.query(`INSERT INTO trinity.organizers(email, display_name, password_hash)
    VALUES ('reviewer@example.com', 'Test organizer', 'unused-test-hash') RETURNING id`);
  await db.exec(`
    INSERT INTO trinity.editions(slug, title) VALUES ('trinity-showdown', 'Eligibility test');
    INSERT INTO trinity.privacy_notices(version, body) VALUES ('test', 'Test notice');
    INSERT INTO trinity.media(key, content_type, bytes) VALUES ('rules/test', 'application/pdf', convert_to('%PDF-', 'UTF8'));
    INSERT INTO trinity.edition_games(edition_id, game_id, display_order, registration_opens_at, registration_closes_at)
      SELECT e.id, g.id, g.id, now() - interval '1 hour', now() + interval '1 hour'
      FROM trinity.editions e CROSS JOIN trinity.games g;
    INSERT INTO trinity.registration_forms(edition_game_id, version, privacy_notice_id, rulebook_version, rulebook_key,
      fee_lkr, bank_instructions, min_starters, max_starters, min_substitutes, max_substitutes)
      SELECT eg.id, 1, n.id, 'test', 'rules/test', 250, 'Test bank',
        CASE WHEN g.slug = 'pubg-mobile' THEN 4 ELSE 5 END,
        CASE WHEN g.slug = 'pubg-mobile' THEN 4 ELSE 5 END, 0, 1
      FROM trinity.edition_games eg JOIN trinity.games g ON g.id = eg.game_id CROSS JOIN trinity.privacy_notices n;
    UPDATE trinity.edition_games eg SET active_form_id = f.id FROM trinity.registration_forms f WHERE f.edition_game_id = eg.id;
    CREATE ROLE eligibility_api;
  `);
  await db.exec((await readFile(new URL('../../database/grant_runtime.sql', import.meta.url), 'utf8')).replaceAll(':"runtime_role"', 'eligibility_api'));
  const { rows } = await db.query(`SELECT g.slug, eg.id, eg.edition_id, eg.active_form_id AS form_id
    FROM trinity.edition_games eg JOIN trinity.games g ON g.id = eg.game_id`);
  const games = Object.fromEntries(rows.map(row => [row.slug, row]));
  await db.exec('SET ROLE eligibility_api');
  function entry(game, prefix = '') {
    const requestId = randomUUID();
    const player = (index, role) => ({ full_name: 'Test player ' + index, institution_id: institution,
      student_number: prefix + 'Student-' + String(index).padStart(4, '0'), role, is_captain: index === 0,
      in_game_id: 'handle-' + index, extra_fields: {} });
    return { requestId, payload: { edition_game_id: games[game].id, form_id: games[game].form_id, rules_accepted: true,
      team_name: 'Test team', captain_name: 'Test player 0', captain_email: 'captain@example.com', captain_phone: '0771234567',
      logo_key: requestId + '/logo', display_logo_key: requestId + '/display', payment_proof_key: requestId + '/proof',
      players: [...Array.from({ length: gameSizes[game] }, (_, index) => player(index, 'starter')), player(10, 'substitute')] } };
  }
  const submit = async ({ requestId, payload }) => (await db.query('SELECT trinity.submit_registration($1, $2::jsonb) AS id',
    [requestId, JSON.stringify(payload)])).rows[0].id;
  const decide = (id, from, to) => db.query('SELECT trinity.decide_registration($1, $2, $3, $4, $5, $6)',
    [id, organizer, from, to, to === 'approved', to === 'rejected' ? 'Test rejection' : null]);
  const claims = async () => (await db.query('SELECT * FROM trinity.active_player_claims ORDER BY registration_id, student_key')).rows;
  return { db, games, institution, organizer, entry, submit, decide, claims };
}

const duplicatePlayer = { code: '23505', constraint: 'one_active_team_per_player_per_game' };

test('migration preserves every review state and retry, keeping claims only for approved teams', async t => {
  const f = await fixture(t, false);
  const original = f.entry('cod-mobile');
  const reference = await f.submit(original);
  await f.decide(reference, 'submitted', 'approved');
  const pending = f.entry('mlbb', 'pending-');
  await f.submit(pending);
  const rejected = await f.submit(f.entry('pubg-mobile', 'rejected-'));
  await f.decide(rejected, 'submitted', 'rejected');
  const beforeClaims = (await f.claims()).filter(claim => claim.registration_id === reference);
  const snapshot = async () => ({
    registrations: (await f.db.query('SELECT * FROM trinity.registrations ORDER BY id')).rows,
    players: (await f.db.query('SELECT * FROM trinity.team_players ORDER BY registration_id, position')).rows,
    decisions: (await f.db.query('SELECT * FROM trinity.registration_decisions ORDER BY id')).rows,
    media: (await f.db.query('SELECT * FROM trinity.media ORDER BY key')).rows,
    receipts: (await f.db.query('SELECT * FROM trinity.receipt_outbox ORDER BY registration_id')).rows,
  });
  const before = await snapshot();
  await assert.rejects(f.submit(f.entry('pubg-mobile')), { code: '23505', constraint: 'one_active_team_per_player' });
  await f.db.exec('RESET ROLE');
  await f.db.exec(await migration());
  await f.db.exec(await migration());
  await f.db.exec('SET ROLE eligibility_api');
  assert.deepEqual((await f.claims()).map(({ edition_game_id, ...claim }) => claim), beforeClaims);
  assert.ok((await f.claims()).every(claim => claim.edition_game_id === f.games['cod-mobile'].id));
  assert.deepEqual(await snapshot(), before);
  assert.equal(await f.submit(original), reference);
  assert.equal(await f.submit(pending), before.registrations.find(row => row.request_id === pending.requestId).id);
  for (const game of ['pubg-mobile', 'mlbb', 'clash-of-clans']) {
    await f.decide(await f.submit(f.entry(game)), 'submitted', 'approved');
  }
  for (const game of Object.keys(gameSizes)) await assert.rejects(f.submit(f.entry(game)), duplicatePlayer);
  assert.equal((await f.db.query('SELECT count(*)::int AS count FROM trinity.registrations')).rows[0].count, 6);
  assert.equal((await f.db.query('SELECT count(*)::int AS count FROM trinity.receipt_outbox')).rows[0].count, 6);
});

test('conflicting existing approvals abort the migration without changing any review states', async t => {
  const f = await fixture(t, false);
  const first = await f.submit(f.entry('cod-mobile'));
  const second = await f.submit(f.entry('cod-mobile', 'other-'));
  await f.decide(first, 'submitted', 'approved');
  await f.decide(second, 'submitted', 'approved');
  await f.db.exec('RESET ROLE');
  // Simulate an older inconsistent database with an approved team missing its claims.
  await f.db.query('DELETE FROM trinity.active_player_claims WHERE registration_id = $1', [second]);
  await f.db.query("UPDATE trinity.team_players SET student_number = replace(student_number, 'other-', '') WHERE registration_id = $1", [second]);
  const before = (await f.db.query('SELECT * FROM trinity.registrations ORDER BY id')).rows;
  const beforeClaims = await f.claims();
  await assert.rejects(f.db.exec(await migration()), duplicatePlayer);
  await f.db.exec('ROLLBACK');
  assert.deepEqual((await f.db.query('SELECT * FROM trinity.registrations ORDER BY id')).rows, before);
  assert.deepEqual(await f.claims(), beforeClaims);
  assert.equal((await f.db.query('SELECT count(*)::int AS count FROM trinity.registration_decisions')).rows[0].count, 2);
});

test('pending entries may overlap, but approval checks captain, starter and substitute identities', async t => {
  const f = await fixture(t);
  const original = await f.submit(f.entry('cod-mobile'));
  const candidates = [];
  for (const existingIndex of [0, 1, 10]) {
    for (const newPosition of [0, 1, 5]) {
      const next = f.entry('cod-mobile', randomUUID());
      next.payload.players[newPosition].student_number = '  student-' + String(existingIndex).padStart(4, '0') + '  ';
      candidates.push(await f.submit(next));
    }
  }
  assert.deepEqual(await f.claims(), []);
  await f.decide(original, 'submitted', 'approved');
  for (const candidate of candidates) {
    await assert.rejects(f.decide(candidate, 'submitted', 'approved'), duplicatePlayer);
    assert.equal((await f.db.query('SELECT status FROM trinity.registrations WHERE id = $1', [candidate])).rows[0].status, 'submitted');
    assert.equal((await f.db.query('SELECT count(*)::int AS count FROM trinity.registration_decisions WHERE registration_id = $1', [candidate])).rows[0].count, 0);
  }
  const withinTeam = f.entry('mlbb');
  withinTeam.payload.players[5].student_number = withinTeam.payload.players[0].student_number;
  await assert.rejects(f.submit(withinTeam), { code: '23505', constraint: 'one_player_per_team' });
  assert.equal((await f.db.query('SELECT count(*)::int AS count FROM trinity.registrations')).rows[0].count, 10);
  assert.equal((await f.claims()).length, 6);
});

test('approval keeps per-game claims and rejection releases only that team’s game', async t => {
  const f = await fixture(t);
  const cod = await f.submit(f.entry('cod-mobile'));
  const pubg = await f.submit(f.entry('pubg-mobile'));
  await f.decide(cod, 'submitted', 'approved');
  await f.decide(pubg, 'submitted', 'approved');
  const pubgClaims = (await f.claims()).filter(claim => claim.registration_id === pubg);
  for (const game of ['cod-mobile', 'pubg-mobile']) await assert.rejects(f.submit(f.entry(game)), duplicatePlayer);
  await f.decide(cod, 'approved', 'rejected');
  assert.deepEqual(await f.claims(), pubgClaims);
  const replacement = await f.submit(f.entry('cod-mobile'));
  await assert.rejects(f.submit(f.entry('pubg-mobile')), duplicatePlayer);
  await f.decide(replacement, 'submitted', 'rejected');
  assert.deepEqual(await f.claims(), pubgClaims);
  assert.equal((await f.db.query('SELECT count(*)::int AS count FROM trinity.team_players WHERE registration_id = $1', [cod])).rows[0].count, 6);
});

test('competing approvals retain one team per game and claims cannot name a different game', async t => {
  const f = await fixture(t);
  const pending = [await f.submit(f.entry('cod-mobile')), await f.submit(f.entry('cod-mobile'))];
  const results = await Promise.allSettled(pending.map(id => f.decide(id, 'submitted', 'approved')));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.find(result => result.status === 'rejected').reason.constraint, duplicatePlayer.constraint);
  const references = await Promise.all(['mlbb', 'pubg-mobile'].map(game => f.submit(f.entry(game))));
  assert.equal(new Set(references).size, 2);
  await Promise.all(references.map(id => f.decide(id, 'submitted', 'approved')));
  const cod = (await f.claims()).find(claim => claim.edition_game_id === f.games['cod-mobile'].id);
  await f.db.exec('RESET ROLE');
  await assert.rejects(f.db.query(`INSERT INTO trinity.active_player_claims
    (edition_id, edition_game_id, institution_id, student_key, registration_id) VALUES ($1, $2, $3, $4, $5)`,
  [cod.edition_id, f.games['clash-of-clans'].id, cod.institution_id, cod.student_key, cod.registration_id]),
  { code: '23503', constraint: 'player_claim_registration_game' });
  await f.db.exec('SET ROLE eligibility_api');
  await assert.rejects(f.db.query('DELETE FROM trinity.active_player_claims'), { code: '42501' });
  assert.equal((await f.db.query('SELECT count(*)::int AS count FROM trinity.registrations')).rows[0].count, 4);
  assert.equal((await f.db.query("SELECT count(*)::int AS count FROM trinity.registrations WHERE status = 'approved'")).rows[0].count, 3);
});

async function captainApi(t, f) {
  const apiDb = { query: f.db.query.bind(f.db), connect: async () => ({ query: f.db.query.bind(f.db), release() {} }) };
  const config = { edition: 'trinity-showdown', registrationEnabled: true, receiptEmailEnabled: false,
    allowedOrigins: [], registrationLog() {} };
  const server = createApp(apiDb, config).listen(0, '127.0.0.1');
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  config.origin = origin;
  config.allowedOrigins.push(origin);
  const password = 'synthetic-password-1';
  await f.db.query('UPDATE trinity.organizers SET password_hash = $1 WHERE id = $2', [await hashPassword(password), f.organizer]);
  const login = await fetch(origin + '/api/organizer/login', { method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'reviewer@example.com', password }) });
  assert.equal(login.status, 200);
  await login.arrayBuffer();
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const decision = (id, expectedStatus, to) => fetch(origin + '/api/organizer/registrations/' + id + '/decision', {
    method: 'POST', headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ expectedStatus, decision: to, paymentVerified: to === 'approved',
      ...(to === 'rejected' && { reason: 'Test rejection' }) }),
  });
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#123456' } }).png().toBuffer();
  const photo = new Blob([png], { type: 'image/png' });
  const post = game => {
    const entry = f.entry(game);
    const data = new FormData();
    for (const [key, value] of Object.entries({ requestId: entry.requestId, formId: entry.payload.form_id,
      university: f.institution, teamName: 'Test team', rulesAccepted: 'true',
      'leader.email': 'captain@example.com', 'leader.phone': '0771234567', 'player-2.phone': '0771234568' })) data.set(key, value);
    for (const field of ['teamLogo', 'paymentProof', 'leader.portrait']) data.set(field, photo, 'test.png');
    for (const [index, player] of entry.payload.players.entries()) {
      const slot = index === 0 ? 'leader' : player.role === 'substitute' ? 'sub-1' : 'player-' + (index + 1);
      for (const [key, value] of Object.entries({ name: player.full_name, studentId: player.student_number,
        gameName: 'Test handle', gameId: player.in_game_id })) data.set(slot + '.' + key, value);
      if (game === 'clash-of-clans') data.set(slot + '.townHallLevel', '13');
      for (const side of ['idFront', 'idBack']) data.set(slot + '.' + side, photo, 'test.png');
    }
    return fetch(origin + '/api/public/registrations/' + game, { method: 'POST', headers: { Origin: origin }, body: data });
  };
  return { origin, post, decision, cookie };
}

test('captain and organizer APIs allow overlapping submissions and enforce approval conflicts in all four games', async t => {
  const f = await fixture(t);
  const { origin, post, decision, cookie } = await captainApi(t, f);
  const approved = [];
  for (const game of Object.keys(gameSizes)) {
    const references = [];
    for (let i = 0; i < 2; i++) {
      const response = await post(game);
      assert.equal(response.status, 201, await response.clone().text());
      references.push((await response.json()).reference);
    }
    const accepted = await decision(references[0], 'submitted', 'approved');
    assert.equal(accepted.status, 200, await accepted.clone().text());
    await accepted.arrayBuffer();
    const conflicting = await decision(references[1], 'submitted', 'approved');
    assert.equal(conflicting.status, 409);
    assert.equal((await conflicting.json()).error, 'Cannot approve this team: one or more players already belong to another approved team for this game.');
    const unchanged = await (await fetch(origin + '/api/organizer/registrations/' + references[1], { headers: { Cookie: cookie } })).json();
    assert.equal(unchanged.status, 'submitted');
    assert.deepEqual(unchanged.decisions, []);
    const duplicate = await post(game);
    assert.equal(duplicate.status, 409);
    assert.equal((await duplicate.json()).error, 'One or more players already belong to an approved team for this game.');
    const rejected = await decision(references[0], 'approved', 'rejected');
    assert.equal(rejected.status, 200);
    await rejected.arrayBuffer();
    const replacement = await decision(references[1], 'submitted', 'approved');
    assert.equal(replacement.status, 200, await replacement.clone().text());
    await replacement.arrayBuffer();
    approved.push(references[1]);
  }
  const published = await (await fetch(origin + '/api/public/event')).json();
  assert.deepEqual(published.teams.map(team => team.id).sort(), approved.sort());
});

test('COD Mobile, PUBG and CoC accept entries after the public deadline while MLBB stays closed, then stop at their own cutoff', async t => {
  const f = await fixture(t);
  await f.db.exec('RESET ROLE');
  await f.db.exec(`UPDATE trinity.editions SET public_registration_closes_at = now() - interval '1 hour';
    UPDATE trinity.edition_games eg SET registration_opens_at = now() - interval '2 hours',
      registration_closes_at = CASE WHEN g.slug IN ('cod-mobile', 'pubg-mobile', 'clash-of-clans')
        THEN now() + interval '1 hour' ELSE now() - interval '1 hour' END
    FROM trinity.games g WHERE g.id = eg.game_id`);
  await f.db.exec('SET ROLE eligibility_api');
  const { origin, post } = await captainApi(t, f);
  const event = await (await fetch(origin + '/api/public/event')).json();
  assert.ok(Date.parse(event.edition.registrationClosesAt) < Date.now());
  for (const game of Object.keys(gameSizes)) {
    const allowed = ['cod-mobile', 'pubg-mobile', 'clash-of-clans'].includes(game);
    assert.equal(event.games[game].open, allowed);
    assert.equal(event.games[game].closesAt, event.edition.registrationClosesAt);
    const response = await post(game);
    assert.equal(response.status, allowed ? 201 : 409, await response.clone().text());
    if (!allowed) {
      assert.match((await response.json()).error, /Registration is closed/);
      await assert.rejects(f.submit(f.entry(game)), { code: '55000' });
    } else await response.arrayBuffer();
  }
  await f.db.exec('RESET ROLE');
  await f.db.exec("UPDATE trinity.edition_games SET registration_closes_at = now() - interval '1 second'");
  await f.db.exec('SET ROLE eligibility_api');
  const closed = await (await fetch(origin + '/api/public/event')).json();
  for (const game of ['cod-mobile', 'pubg-mobile', 'clash-of-clans']) {
    assert.equal(closed.games[game].open, false);
    assert.equal(closed.games[game].closesAt, event.edition.registrationClosesAt);
    const response = await post(game);
    assert.equal(response.status, 409);
    assert.match((await response.json()).error, /Registration is closed/);
    await assert.rejects(f.submit(f.entry(game)), { code: '55000' });
  }
  assert.equal((await f.db.query('SELECT count(*)::int AS count FROM trinity.registrations')).rows[0].count, 3);
});
