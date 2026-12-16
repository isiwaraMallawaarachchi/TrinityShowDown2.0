import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import sharp from 'sharp';
import { unzipSync, strFromU8 } from 'fflate';
import { createApp } from '../src/app.js';
import { hashPassword } from '../src/auth.js';
import { startReceipts } from '../src/receipts.js';
import { bundledRulebook } from '../src/rulebooks.js';

async function localMailSink() {
  const messages = [];
  const server = createServer(socket => {
    let pending = '';
    let content = null;
    socket.setEncoding('utf8');
    socket.write('220 test SMTP\r\n');
    socket.on('data', chunk => {
      pending += chunk;
      let end;
      while ((end = pending.indexOf('\r\n')) >= 0) {
        const line = pending.slice(0, end);
        pending = pending.slice(end + 2);
        if (content !== null) {
          if (line === '.') {
            messages.push(content.join('\n'));
            content = null;
            socket.write('250 received\r\n');
          } else content.push(line);
        } else if (line === 'DATA') {
          content = [];
          socket.write('354 send message\r\n');
        } else if (line === 'QUIT') {
          socket.end('221 goodbye\r\n');
        } else socket.write('250 OK\r\n');
      }
    });
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, messages };
}

test('bundled rulebooks can be downloaded before registration is configured', async t => {
  const db = { query: async () => ({ rows: [] }) };
  const server = createApp(db, { edition: 'trinity-showdown', registrationEnabled: false }).listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const { games } = await (await fetch(origin + '/api/public/event')).json();
  assert.deepEqual(Object.keys(games).sort(), ['clash-of-clans', 'cod-mobile', 'mlbb', 'pubg-mobile']);
  for (const [game, settings] of Object.entries(games)) {
    assert.equal(settings.open, false);
    const expectedVersion = game === 'mlbb' || game === 'cod-mobile' ? '2' : '1';
    assert.equal(settings.rulebookVersion, expectedVersion);
    assert.equal(settings.rulebookNotice, null);
    const pdf = await fetch(origin + settings.rulebookUrl, { headers: { Range: 'bytes=0-4' } });
    assert.equal(pdf.status, 206);
    assert.equal(pdf.headers.get('content-type'), 'application/pdf');
    assert.equal(pdf.headers.get('content-disposition').replaceAll('"', ''), `attachment; filename=${game}-v${expectedVersion}.pdf`);
    assert.equal(await pdf.text(), '%PDF-');
  }
  const unavailable = await fetch(origin + '/api/public/rulebooks/files/cod-mobile/3');
  assert.equal(unavailable.status, 404);
  await unavailable.arrayBuffer();
});

test('captain and organizer APIs share durable, private submissions and publish only approved teams', async t => {
  const db = await PGlite.create();
  t.after(() => db.close());
  for (const file of ['001_initial.sql', '002_media.sql', '003_team_players.sql', '004_player_claims_per_game.sql', '005_public_registration_deadline.sql']) {
    await db.exec(await readFile(new URL('../../database/migrations/' + file, import.meta.url), 'utf8'));
  }
  const { rows: [{ id: university }] } = await db.query("INSERT INTO trinity.institutions(name) VALUES ('Test University') RETURNING id");
  const { rows: [{ id: organizer }] } = await db.query(`
    INSERT INTO trinity.organizers(email, display_name, password_hash)
    VALUES ('organizer@example.com', 'Test Organizer', $1) RETURNING id`, [await hashPassword('synthetic-password-1')]);
  await db.exec(`
    INSERT INTO trinity.editions(slug, title, event_starts_at, event_ends_at, venue)
      VALUES ('trinity-showdown', 'Test edition', '2026-12-19T09:00:00+05:30', '2026-12-19T18:00:00+05:30', 'Test venue');
    INSERT INTO trinity.privacy_notices(version, body) VALUES ('test', 'Synthetic notice');
    INSERT INTO trinity.media(key, content_type, bytes) VALUES ('rules/test', 'application/pdf', convert_to('%PDF-1.4', 'UTF8'));
    INSERT INTO trinity.edition_games(edition_id, game_id, display_order, registration_opens_at, registration_closes_at)
      SELECT e.id, g.id, g.id, now() - interval '1 hour', now() + interval '1 hour'
      FROM trinity.editions e CROSS JOIN trinity.games g;
  `);
  const cocPdf = bundledRulebook('trinity-showdown', 'clash-of-clans', '1');
  const mlbbPdf = bundledRulebook('trinity-showdown', 'mlbb', '1');
  const codPdf = bundledRulebook('trinity-showdown', 'cod-mobile', '1');
  await db.query(`
    INSERT INTO trinity.registration_forms(edition_game_id, version, privacy_notice_id, rulebook_version, rulebook_key,
      fee_lkr, bank_instructions, min_starters, max_starters, min_substitutes, max_substitutes)
      SELECT eg.id, 1, n.id, CASE WHEN g.slug IN ('clash-of-clans', 'mlbb', 'cod-mobile') THEN '1' ELSE 'test' END,
        CASE g.slug WHEN 'clash-of-clans' THEN $1 WHEN 'mlbb' THEN $2 WHEN 'cod-mobile' THEN $3 ELSE 'rules/test' END,
        100, 'Synthetic bank instructions', 5, 5, 0, 2
      FROM trinity.edition_games eg JOIN trinity.games g ON eg.game_id = g.id CROSS JOIN trinity.privacy_notices n;
  `, [cocPdf.key, mlbbPdf.key, codPdf.key]);
  await db.exec(`
    UPDATE trinity.edition_games eg SET active_form_id = f.id FROM trinity.registration_forms f
      WHERE f.edition_game_id = eg.id;
    CREATE ROLE trinity_test_api;
  `);
  const grants = await readFile(new URL('../../database/grant_runtime.sql', import.meta.url), 'utf8');
  await db.exec(grants.replaceAll(':"runtime_role"', 'trinity_test_api'));
  await db.exec('SET ROLE trinity_test_api');
  const apiDb = { query: db.query.bind(db), connect: async () => ({ query: db.query.bind(db), release() {} }) };
  const config = { edition: 'trinity-showdown', registrationEnabled: true, allowedOrigins: [], registrationLog() {} };
  const server = createApp(apiDb, config).listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  config.origin = origin;
  config.allowedOrigins.push(origin);
  await t.test('Express serves the organizer frontend and its assets', async () => {
    const page = await fetch(origin + '/organizer');
    assert.equal(page.status, 200);
    assert.equal(new URL(page.url).pathname, '/organizer/');
    assert.equal(page.headers.get('x-robots-tag'), 'noindex, nofollow');
    const html = await page.text();
    assert.match(html, /Organizer sign in/);
    const assets = [
      { file: './workspace.css', type: /^text\/css\b/ },
      { file: './workspace.js', type: /javascript/ },
    ];
    await Promise.all(assets.map(async ({ file, type }) => {
      assert.ok(html.includes('"' + file + '"'));
      const asset = await fetch(new URL(file, page.url));
      assert.equal(asset.status, 200);
      assert.match(asset.headers.get('content-type'), type);
      await asset.arrayBuffer();
    }));
  });
  let cookie;
  function request(path, options = {}) {
    const { json, body, authenticated = false } = options;
    const headers = { Origin: origin };
    if (authenticated) headers.Cookie = cookie;
    if (json) headers['Content-Type'] = 'application/json';
    return fetch(origin + '/api/' + path, {
      headers, method: json || body ? 'POST' : 'GET', body: json ? JSON.stringify(json) : body,
    });
  }

  const event = await (await request('public/event')).json();
  assert.deepEqual(event.edition, {
    startsAt: '2026-12-19T03:30:00.000Z', endsAt: '2026-12-19T12:30:00.000Z', venue: 'Test venue', registrationClosesAt: null,
  });
  assert.equal(event.games['cod-mobile'].open, true);
  assert.equal(event.games['cod-mobile'].rulebookNotice, null);
  const cocRulebook = event.games['clash-of-clans'];
  assert.equal(cocRulebook.open, true);
  assert.equal(cocRulebook.rulebookUrl, `/api/public/rulebooks/${cocRulebook.formId}`);
  const bundledPdf = await fetch(origin + cocRulebook.rulebookUrl, { headers: { Range: 'bytes=0-4' } });
  assert.equal(bundledPdf.status, 206);
  assert.equal(bundledPdf.headers.get('content-disposition').replaceAll('"', ''), 'attachment; filename=clash-of-clans-v1.pdf');
  assert.equal(await bundledPdf.text(), '%PDF-');

  await t.test('publishing the new Mobile Legends rulebook preserves old forms and does not change other games', async () => {
    const publish = await readFile(new URL('../../database/publish_mlbb_rulebook_v2.sql', import.meta.url), 'utf8');
    await db.exec('RESET ROLE');
    await db.exec(publish);
    await db.exec(publish);
    await db.exec('SET ROLE trinity_test_api');

    const updated = await (await request('public/event')).json();
    const { mlbb: before, ...otherGames } = event.games;
    const { mlbb: after, ...otherGamesAfter } = updated.games;
    assert.deepEqual(otherGamesAfter, otherGames);
    assert.equal(before.rulebookVersion, '1');
    assert.equal(after.rulebookVersion, '2');
    assert.notEqual(after.formId, before.formId);
    assert.deepEqual(
      { ...after, formId: before.formId, rulebookVersion: '1', rulebookUrl: before.rulebookUrl, privacyUrl: before.privacyUrl },
      before,
    );
    const documents = await Promise.all([before, after].map(({ rulebookUrl }) =>
      fetch(origin + rulebookUrl, { headers: { Range: 'bytes=0-4' } })));
    for (const [index, pdf] of documents.entries()) {
      assert.equal(pdf.status, 206);
      assert.equal(pdf.headers.get('content-disposition').replaceAll('"', ''), `attachment; filename=mlbb-v${index + 1}.pdf`);
      assert.equal(await pdf.text(), '%PDF-');
    }
    const { rows } = await db.query(`
      SELECT version FROM trinity.registration_forms
      WHERE edition_game_id = (SELECT edition_game_id FROM trinity.registration_forms WHERE id = $1)
      ORDER BY version`, [after.formId]);
    assert.deepEqual(rows.map(({ version }) => version), [1, 2]);
  });

  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#123456' } }).png().toBuffer();
  const photo = new Blob([png], { type: 'image/png' });
  function team(game, requestId = randomUUID(), duplicate = false) {
    const data = new FormData();
    for (const [key, value] of Object.entries({ formId: event.games[game].formId, requestId, university,
      rulesAccepted: 'true', teamName: '=Synthetic team', 'leader.email': 'captain@example.com',
      'leader.phone': '0771234567', 'player-2.phone': '0771234568' })) data.set(key, value);
    for (const field of ['teamLogo', 'paymentProof', 'leader.portrait']) data.set(field, photo, field + '.png');
    const slots = ['leader', 'player-2', 'player-3', 'player-4', 'player-5', 'sub-1', 'sub-2'];
    for (const [index, slot] of slots.entries()) {
      data.set(slot + '.name', 'Player ' + index);
      data.set(slot + '.studentId', duplicate && index === 1 ? '0000' : '000' + index);
      data.set(slot + '.gameName', 'Gamer ' + index);
      data.set(slot + '.gameId', 'game-id-' + index);
      for (const side of ['idFront', 'idBack']) data.set(slot + '.' + side, photo, side + '.png');
    }
    return data;
  }

  assert.equal((await request('organizer/registrations')).status, 401);
  const malformed = team('cod-mobile');
  malformed.set('teamLogo', new Blob(['not an image'], { type: 'image/png' }), 'invalid.png');
  assert.equal((await request('public/registrations/cod-mobile', { body: malformed })).status, 400);
  assert.equal((await request('public/registrations/cod-mobile', { body: team('cod-mobile', undefined, true) })).status, 409);
  const data = team('cod-mobile');
  const submitted = await request('public/registrations/cod-mobile', { body: data });
  assert.equal(submitted.status, 201, await submitted.clone().text());
  const { reference } = await submitted.json();
  const retry = await request('public/registrations/cod-mobile', { body: data });
  assert.equal((await retry.json()).reference, reference);
  assert.deepEqual((await (await request('public/event')).json()).teams, []);
  assert.equal((await request(`public/teams/${reference}/logo`)).status, 404);
  assert.equal((await request(`organizer/registrations/${reference}/images/proof`)).status, 401);
  assert.equal((await db.query('SELECT count(*)::int AS count FROM trinity.receipt_outbox')).rows[0].count, 1);
  assert.equal((await db.query('SELECT count(*)::int AS count FROM trinity.media WHERE registration_id = $1', [reference])).rows[0].count, 18);

  await t.test('COD Mobile version 2 downloads the supplied PDF while existing entries keep their accepted form', async () => {
    const before = await (await request('public/event')).json();
    const publish = await readFile(new URL('../../database/publish_codm_rulebook_v2.sql', import.meta.url), 'utf8');
    await db.exec('RESET ROLE');
    await db.exec(publish);
    await db.exec(publish);
    await db.exec('SET ROLE trinity_test_api');

    const after = await (await request('public/event')).json();
    const { 'cod-mobile': oldForm, ...otherGames } = before.games;
    const { 'cod-mobile': newForm, ...otherGamesAfter } = after.games;
    assert.deepEqual(otherGamesAfter, otherGames);
    assert.equal(newForm.rulebookVersion, '2');
    assert.equal(newForm.rulebookNotice, null);
    assert.notEqual(newForm.formId, oldForm.formId);
    assert.deepEqual({
      ...newForm, formId: oldForm.formId, rulebookVersion: '1',
      rulebookUrl: oldForm.rulebookUrl, privacyUrl: oldForm.privacyUrl,
    }, oldForm);

    const pdf = await fetch(origin + newForm.rulebookUrl);
    assert.equal(pdf.status, 200);
    assert.equal(pdf.headers.get('content-type'), 'application/pdf');
    assert.equal(pdf.headers.get('content-disposition').replaceAll('"', ''), 'attachment; filename=cod-mobile-v2.pdf');
    const expected = await readFile(bundledRulebook('trinity-showdown', 'cod-mobile', '2').path);
    assert.deepEqual(Buffer.from(await pdf.arrayBuffer()), expected);

    const previousPdf = await fetch(origin + oldForm.rulebookUrl, { headers: { Range: 'bytes=0-4' } });
    assert.equal(previousPdf.status, 206);
    assert.equal(previousPdf.headers.get('content-disposition').replaceAll('"', ''), 'attachment; filename=cod-mobile-v1.pdf');
    assert.equal(await previousPdf.text(), '%PDF-');
    const { rows: [saved] } = await db.query('SELECT form_id FROM trinity.registrations WHERE id = $1', [reference]);
    assert.equal(saved.form_id, oldForm.formId);
    const { rows } = await db.query(`
      SELECT version FROM trinity.registration_forms
      WHERE edition_game_id = (SELECT edition_game_id FROM trinity.registration_forms WHERE id = $1)
      ORDER BY version`, [newForm.formId]);
    assert.deepEqual(rows.map(({ version }) => version), [1, 2]);
  });

  const login = await request('organizer/login', { json: { email: 'organizer@example.com', password: 'synthetic-password-1' } });
  assert.equal(login.status, 200, await login.clone().text());
  cookie = login.headers.get('set-cookie').split(';')[0];
  assert.match(login.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/i);
  const detailsPath = `organizer/registrations/${reference}`;
  const details = await (await request(detailsPath, { authenticated: true })).json();
  assert.equal(details.players[0].student_number, '0000');
  assert.equal(details.players[0].images.front, '/api/' + detailsPath + '/images/player-1-front');
  assert.equal((await request(detailsPath + '/images/player-1-front', { authenticated: true })).headers.get('content-type'), 'image/png');
  const decide = json => request(detailsPath + '/decision', { authenticated: true, json });
  assert.equal((await decide({ expectedStatus: 'submitted', decision: 'approved' })).status, 400);
  assert.equal((await decide({ expectedStatus: 'submitted', decision: 'approved', paymentVerified: true })).status, 200);
  const published = (await (await request('public/event')).json()).teams;
  assert.equal(published.length, 1);
  assert.deepEqual(Object.keys(published[0]).sort(), ['gameId', 'id', 'logoUrl', 'name']);
  assert.equal(published[0].id, reference);
  assert.equal(published[0].gameId, 'cod-mobile');
  assert.equal((await request(`public/teams/${reference}/logo`)).headers.get('content-type'), 'image/webp');
  assert.equal((await decide({ expectedStatus: 'submitted', decision: 'rejected', reason: 'Test review' })).status, 409);
  assert.equal((await decide({ expectedStatus: 'approved', decision: 'rejected', reason: 'Test review' })).status, 200);
  assert.deepEqual((await (await request('public/event')).json()).teams, []);
  assert.equal((await request(`public/teams/${reference}/logo`)).status, 404);
  assert.equal((await request(detailsPath + '/images/proof', { authenticated: true })).status, 200);
  const pubgSubmission = await request('public/registrations/pubg-mobile', { body: team('pubg-mobile') });
  assert.equal(pubgSubmission.status, 201);
  const { reference: pubgReference } = await pubgSubmission.json();

  config.acceptAnyUniversity = true;
  config.receiptEmailEnabled = false;
  const openToAnyone = await (await request('public/event')).json();
  assert.deepEqual(openToAnyone.institutions, []);
  assert.equal(openToAnyone.games['clash-of-clans'].open, true);
  const coc = team('clash-of-clans');
  coc.set('university', '  Another University  ');
  for (const key of coc.keys()) {
    if (key.endsWith('.studentId')) coc.set(key, 'coc-' + coc.get(key));
  }
  const levels = ['1', '19', '14', '15', '16', '9007199254740993', '21'];
  const cocSlots = ['leader', 'player-2', 'player-3', 'player-4', 'player-5', 'sub-1', 'sub-2'];
  for (const [index, slot] of cocSlots.entries()) coc.set(slot + '.townHallLevel', levels[index]);
  coc.delete('sub-2.townHallLevel');
  const missingLevel = await request('public/registrations/clash-of-clans', { body: coc });
  assert.equal(missingLevel.status, 400);
  assert.match((await missingLevel.json()).error, /Town Hall level of 1 or higher/);
  coc.set('sub-2.townHallLevel', '0');
  const invalidLevel = await request('public/registrations/clash-of-clans', { body: coc });
  assert.equal(invalidLevel.status, 400);
  assert.match((await invalidLevel.json()).error, /Town Hall level of 1 or higher/);
  coc.set('sub-2.townHallLevel', '021');
  const cocSubmission = await request('public/registrations/clash-of-clans', { body: coc });
  assert.equal(cocSubmission.status, 201, await cocSubmission.clone().text());
  const { reference: cocReference, confirmationEmailQueued } = await cocSubmission.json();
  assert.equal(confirmationEmailQueued, false);
  const cocDetails = await request('organizer/registrations/' + cocReference, { authenticated: true });
  assert.equal(cocDetails.status, 200);
  const cocEntry = await cocDetails.json();
  assert.deepEqual(cocEntry.entry_fields, {});
  assert.deepEqual(cocEntry.players.map(player => player.fields.townHallLevel), levels);
  assert.ok(cocEntry.players.every(player => player.university === 'Another University'));
  coc.set('university', 'ANOTHER UNIVERSITY');
  assert.equal((await (await request('public/registrations/clash-of-clans', { body: coc })).json()).reference, cocReference);
  assert.equal((await db.query('SELECT count(*)::int AS count FROM trinity.institutions')).rows[0].count, 2);
  config.acceptAnyUniversity = false;

  await t.test('team reports separate games, include every review state and keep payment bills private', async () => {
    const approval = await request(`organizer/registrations/${pubgReference}/decision`, {
      authenticated: true, json: { expectedStatus: 'submitted', decision: 'approved', paymentVerified: true },
    });
    assert.equal(approval.status, 200);
    const savedBefore = (await db.query('SELECT id, status FROM trinity.registrations ORDER BY id')).rows;
    const auditBefore = (await db.query("SELECT count(*)::int AS count FROM trinity.organizer_audit WHERE action = 'export'")).rows[0].count;
    for (const format of ['csv', 'xlsx']) {
      assert.equal((await request(`organizer/registrations/teams.${format}`)).status, 401);
      assert.equal((await request(`organizer/registrations/teams.${format}?game=unknown`, { authenticated: true })).status, 400);
      assert.equal((await request(`organizer/registrations/teams.${format}?game=mlbb&game=pubg-mobile`, { authenticated: true })).status, 400);
    }
    const report = await request('organizer/registrations/teams.xlsx', { authenticated: true });
    assert.equal(report.status, 200, await report.clone().text());
    assert.match(report.headers.get('content-type'), /spreadsheetml.sheet/);
    assert.match(report.headers.get('content-disposition'), /trinity-all-games-teams.xlsx/);
    assert.equal(report.headers.get('cache-control'), 'no-store');
    const files = unzipSync(new Uint8Array(await report.arrayBuffer()));
    const xml = name => strFromU8(files[name]);
    const workbook = xml('xl/workbook.xml');
    for (const name of ['COD Mobile', 'PUBG Mobile', 'Mobile Legends', 'Clash of Clans']) assert.ok(workbook.includes(name));
    const shared = xml('xl/sharedStrings.xml');
    for (const value of ['Submitted', 'Approved', 'Rejected', 'Test review', 'Test Organizer', '✓ Verified', '☐ Not verified']) {
      assert.ok(shared.includes(value), value);
    }
    assert.ok(!shared.includes('captain@example.com'));
    assert.ok(!shared.includes('University ID'));
    assert.equal(Object.keys(files).filter(name => /^xl\/media\//.test(name)).length, 3);
    for (const number of [1, 2, 4]) {
      const sheet = xml(`xl/worksheets/sheet${number}.xml`);
      assert.match(sheet, /<dataValidations count="2">/);
      assert.match(sheet, /sqref="C7:C7"/);
      assert.match(sheet, /Submitted,Approved,Rejected/);
      assert.match(sheet, /<autoFilter ref="B6:K7"/);
      assert.match(sheet, /ySplit="6"/);
      assert.match(sheet, /HYPERLINK\(/);
      assert.ok(!sheet.includes('Preview unavailable'));
    }
    assert.ok(xml('xl/worksheets/sheet1.xml').includes(origin + `/api/organizer/registrations/${reference}/images/proof`));
    assert.ok(!xml('xl/worksheets/sheet2.xml').includes(reference));
    const sheet3 = xml('xl/worksheets/sheet3.xml');
    assert.ok(!sheet3.includes('<dataValidations'));
    assert.match(shared, /No registrations for this game/);
    const filtered = await request('organizer/registrations/teams.csv?game=cod-mobile', { authenticated: true });
    assert.equal(filtered.status, 200);
    const lines = (await filtered.text()).trimEnd().split('\r\n');
    assert.equal(lines.length, 2, 'one row per team, rather than one per player');
    assert.match(lines[1], /"'=Synthetic team","Rejected","✓ Verified","Test review"/);
    assert.ok(lines[1].includes(origin + `/api/organizer/registrations/${reference}/images/proof`));
    assert.deepEqual((await db.query('SELECT id, status FROM trinity.registrations ORDER BY id')).rows, savedBefore);
    assert.equal((await db.query("SELECT count(*)::int AS count FROM trinity.organizer_audit WHERE action = 'export'")).rows[0].count, auditBefore + 2);
    assert.equal((await request(detailsPath + '/images/proof')).status, 401);
    const limited = await request('organizer/registrations/teams.xlsx', { authenticated: true });
    assert.equal(limited.status, 429);
    assert.match((await limited.json()).error, /wait a minute/);
  });

  const exported = await request('organizer/registrations/export.csv', { authenticated: true });
  const csv = await exported.text();
  assert.match(csv, /"'=Synthetic team"/);
  assert.match(csv, /"Rejection reason","Payment verified at approval"/);
  assert.match(csv, /"rejected","Test review","true"/);
  const [csvHeader, ...csvRows] = csv.split('\r\n');
  assert.match(csvHeader, /,"Town Hall level"$/);
  assert.deepEqual(csvRows.filter(row => row.startsWith('"' + cocReference + '"'))
    .map(row => row.match(/,"(\d+)"$/)?.[1]), levels);

  const invitation = await request('organizer/invites', { authenticated: true, json: { email: 'second@example.com' } });
  assert.equal(invitation.status, 201, await invitation.clone().text());
  const token = new URL((await invitation.json()).url).hash.slice('#invite='.length);
  const accept = () => request('organizer/accept-invite', { json: { token, name: 'Second Organizer', password: 'synthetic-password-2' } });
  const newAccount = await accept();
  assert.equal(newAccount.status, 201, await newAccount.clone().text());
  assert.equal((await accept()).status, 400);
  cookie = newAccount.headers.get('set-cookie').split(';')[0];
  assert.equal((await request(detailsPath, { authenticated: true })).status, 200);
  assert.equal((await request('organizer/logout', { authenticated: true, json: {} })).status, 204);
  assert.equal((await request(detailsPath, { authenticated: true })).status, 401);
  await db.exec('RESET ROLE');
  await db.exec("UPDATE trinity.edition_games SET registration_opens_at = now() - interval '2 hours', registration_closes_at = now() - interval '1 hour'");
  await db.exec('SET ROLE trinity_test_api');
  assert.equal((await request('public/registrations/cod-mobile', { body: team('cod-mobile') })).status, 409);
  assert.equal((await (await request('public/registrations/cod-mobile', { body: data })).json()).reference, reference);
  assert.equal((await db.query("SELECT count(*)::int AS count FROM trinity.organizer_audit WHERE organizer_id = $1 AND action = 'export'", [organizer])).rows[0].count, 3);

  const sink = await localMailSink();
  const mail = {
    origin, smtpUrl: 'smtp://127.0.0.1:' + sink.server.address().port, receiptFrom: 'receipts@example.com',
  };
  const stopPaused = startReceipts({ connect: () => assert.fail('Paused receipts must leave the queue untouched') },
    { ...mail, receiptEmailEnabled: false });
  await stopPaused();
  assert.equal(sink.messages.length, 0);
  const stop = startReceipts(apiDb, mail);
  try {
    const deadline = Date.now() + 5000;
    let sent = 0;
    while (sent < 3 && Date.now() < deadline) {
      await delay(50);
      const result = await db.query('SELECT count(*)::int AS count FROM trinity.receipt_outbox WHERE sent_at IS NOT NULL');
      sent = result.rows[0].count;
    }
    assert.equal(sent, 3);
    assert.equal(sink.messages.filter(message => message.includes(reference)).length, 1);
    assert.ok(sink.messages.every(message => message.replace(/=\n/g, '').includes('awaiting organizer review')));
  } finally {
    await stop();
    await new Promise(resolve => sink.server.close(resolve));
  }

  await t.test('game closing times can differ without changing public deadline labels or saved registrations', async () => {
    await db.exec('RESET ROLE');
    await db.exec("UPDATE trinity.edition_games SET registration_opens_at = '2026-11-16T00:00:00+05:30'::timestamptz");
    await db.exec('SET ROLE trinity_test_api');
    const before = await (await request('public/event')).json();
    const extend = await readFile(new URL('../../database/extend_registration_deadline.sql', import.meta.url), 'utf8');
    const savedBefore = (await db.query('SELECT * FROM trinity.registrations ORDER BY id')).rows;
    await db.exec('RESET ROLE');
    await db.exec(extend);
    await db.exec(extend);
    await db.exec('SET ROLE trinity_test_api');

    const updated = await (await request('public/event')).json();
    for (const game of Object.keys(before.games)) {
      assert.equal(updated.games[game].closesAt, '2026-12-12T18:29:00.000Z');
      assert.deepEqual(
        { ...updated.games[game], closesAt: before.games[game].closesAt, open: before.games[game].open },
        before.games[game],
      );
    }
    assert.equal(updated.edition.registrationClosesAt, '2026-12-12T18:29:00.000Z');
    const actual = await db.query(`SELECT g.slug, eg.registration_closes_at FROM trinity.edition_games eg
      JOIN trinity.games g ON g.id = eg.game_id`);
    for (const row of actual.rows) {
      const day = ['cod-mobile', 'pubg-mobile', 'clash-of-clans'].includes(row.slug) ? '15' : '12';
      assert.equal(new Date(row.registration_closes_at).toISOString(), `2026-12-${day}T18:29:00.000Z`);
    }
    assert.deepEqual((await db.query('SELECT * FROM trinity.registrations ORDER BY id')).rows, savedBefore);
  });
});
