import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import sharp from 'sharp';
import { createApp } from '../src/app.js';
import { bundledRulebook } from '../src/rulebooks.js';

async function fixture(t) {
  const db = await PGlite.create();
  t.after(() => db.close());
  for (const name of ['001_initial.sql', '002_media.sql', '003_team_players.sql', '004_player_claims_per_game.sql', '005_public_registration_deadline.sql']) {
    await db.exec(await readFile(new URL('../../database/migrations/' + name, import.meta.url), 'utf8'));
  }
  await db.exec(`
    INSERT INTO trinity.editions(slug, title) VALUES ('trinity-showdown', 'Diagnostic test');
    INSERT INTO trinity.privacy_notices(version, body) VALUES ('test', 'Test privacy notice');
    INSERT INTO trinity.edition_games(edition_id, game_id, display_order, registration_opens_at, registration_closes_at)
      SELECT e.id, g.id, 1, now() - interval '1 hour', now() + interval '1 hour'
      FROM trinity.editions e CROSS JOIN trinity.games g WHERE g.slug = 'mlbb';
  `);
  await db.query(`
    INSERT INTO trinity.registration_forms(edition_game_id, version, privacy_notice_id, rulebook_version, rulebook_key,
      fee_lkr, bank_instructions, min_starters, max_starters, min_substitutes, max_substitutes)
    SELECT eg.id, 2, n.id, '2', $1, 1250, 'Test bank', 5, 5, 0, 2
    FROM trinity.edition_games eg CROSS JOIN trinity.privacy_notices n`, [bundledRulebook('trinity-showdown', 'mlbb', '2').key]);
  await db.exec(`
    UPDATE trinity.edition_games eg SET active_form_id = f.id FROM trinity.registration_forms f WHERE f.edition_game_id = eg.id;
    CREATE ROLE diagnostic_api;
  `);
  await db.exec((await readFile(new URL('../../database/grant_runtime.sql', import.meta.url), 'utf8')).replaceAll(':"runtime_role"', 'diagnostic_api'));
  await db.exec('SET ROLE diagnostic_api');
  const events = [];
  const apiDb = { query: db.query.bind(db), connect: async () => ({ query: db.query.bind(db), release() {} }) };
  const config = { edition: 'trinity-showdown', registrationEnabled: true, acceptAnyUniversity: true,
    receiptEmailEnabled: false, allowedOrigins: [], registrationLog: entry => events.push(entry), registrationProgressMs: 25 };
  const server = createApp(apiDb, config).listen(0, '127.0.0.1');
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  config.allowedOrigins.push(origin);
  config.origin = origin;
  const form = (await (await fetch(origin + '/api/public/event')).json()).games.mlbb;
  const png = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#123456' } }).png().toBuffer();
  const photo = new Blob([png], { type: 'image/png' });
  function submission() {
    const requestId = randomUUID();
    const uploadId = randomUUID();
    const data = new FormData();
    for (const [key, value] of Object.entries({ requestId, formId: form.formId, university: 'PRIVATE_UNIVERSITY',
      teamName: 'PRIVATE_TEAM', rulesAccepted: 'true', 'leader.email': 'private-captain@example.com',
      'leader.phone': '0771234567', 'player-2.phone': '0771234568' })) data.set(key, value);
    for (const key of ['teamLogo', 'paymentProof', 'leader.portrait']) data.set(key, photo, 'PRIVATE_FILENAME.png');
    for (const [i, slot] of ['leader', 'player-2', 'player-3', 'player-4', 'player-5', 'sub-1'].entries()) {
      for (const [name, value] of Object.entries({ name: 'PRIVATE_NAME', studentId: requestId + '-' + i,
        gameName: '* • * PRIVATE_PLAYER ✓', gameId: 'PRIVATE_GAME_ID_' + i })) data.set(slot + '.' + name, value);
      for (const side of ['idFront', 'idBack']) data.set(slot + '.' + side, photo, 'PRIVATE_STUDENT_IMAGE.png');
    }
    return { data, requestId, uploadId };
  }
  function post(entry) {
    return fetch(origin + '/api/public/registrations/mlbb', { method: 'POST', headers: {
      Origin: origin, 'X-Trinity-Request-Id': entry.requestId, 'X-Trinity-Upload-Id': entry.uploadId, 'X-Trinity-Attempt': '1',
    }, body: entry.data });
  }
  return { db, apiDb, events, server, origin, submission, post };
}

async function waitFor(predicate) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await delay(10);
  }
  assert.fail('Expected diagnostic event did not arrive');
}

function assertPrivate(events) {
  const output = JSON.stringify(events);
  for (const secret of ['PRIVATE_', 'private-captain@example.com', '0771234567', '0771234568']) {
    assert.ok(!output.includes(secret), 'Diagnostic logs must exclude ' + secret);
  }
}

test('MLBB logs correlate a successful 15-image upload without logging private fields or filenames', async t => {
  const f = await fixture(t);
  const entry = f.submission();
  const response = await f.post(entry);
  const body = await response.json();
  assert.equal(response.status, 201, JSON.stringify(body));
  assert.equal(response.headers.get('x-trinity-upload-id'), entry.uploadId);
  const received = f.events.find(event => event.phase === 'body_received');
  assert.equal(received.fileCount, 15);
  assert.ok(received.fileBytes > 0);
  assert.equal(received.receivedBytes, received.declaredBytes);
  assert.equal(received.files.length, 15);
  const saved = f.events.find(event => event.event === 'registration_saved');
  const finished = f.events.find(event => event.event === 'registration_response_finished');
  assert.equal(saved.registrationReference, body.reference);
  assert.equal(saved.databaseSaved, true);
  assert.equal(finished.status, 201);
  assert.equal(finished.serverRequestId, response.headers.get('x-trinity-server-request-id'));
  assert.notEqual(finished.serverRequestId, entry.uploadId);
  assert.equal(finished.activeUploads, 0);
  assert.ok(f.events.every(event => event.requestId === entry.requestId && event.uploadId === entry.uploadId));
  assertPrivate(f.events);
});

test('a bad image logs its field and rejection reason, while database errors retain their original code', async t => {
  const f = await fixture(t);
  const invalid = f.submission();
  invalid.data.set('sub-1.idBack', new Blob(['PRIVATE_BAD_IMAGE'], { type: 'image/png' }), 'PRIVATE_FILENAME.png');
  const badImage = await f.post(invalid);
  assert.equal(badImage.status, 400);
  await badImage.arrayBuffer();
  const imageFailure = f.events.find(event => event.event === 'registration_image_failed');
  assert.equal(imageFailure.field, 'sub-1.idBack');
  assert.equal(imageFailure.reason, 'invalid_signature');
  const oversized = f.submission();
  oversized.data.set('teamLogo', new Blob([Buffer.alloc(5 * 1024 * 1024 + 1)], { type: 'image/png' }), 'PRIVATE_FILENAME.png');
  const tooLarge = await f.post(oversized);
  assert.equal(tooLarge.status, 400);
  await tooLarge.arrayBuffer();
  assert.ok(f.events.some(event => event.event === 'registration_failed' && event.requestId === oversized.requestId &&
    event.errorCode === 'LIMIT_FILE_SIZE' && event.field === 'teamLogo'));
  const tooWide = f.submission();
  const png = await sharp({ create: { width: 4097, height: 1, channels: 3, background: '#123456' } }).png().toBuffer();
  tooWide.data.set('teamLogo', new Blob([png], { type: 'image/png' }), 'PRIVATE_FILENAME.png');
  assert.equal((await f.post(tooWide)).status, 400);
  assert.ok(f.events.some(event => event.reason === 'dimensions_exceeded' && event.width === 4097 && event.field === 'teamLogo'));
  f.apiDb.connect = async () => { throw Object.assign(new Error('PRIVATE_DATABASE_DETAIL'), { code: 'ECONNREFUSED' }); };
  const databaseEntry = f.submission();
  const databaseFailure = await f.post(databaseEntry);
  assert.equal(databaseFailure.status, 500);
  assert.match((await databaseFailure.json()).error, /Something went wrong/);
  const error = f.events.find(event => event.event === 'registration_failed' && event.requestId === databaseEntry.requestId);
  assert.equal(error.errorCode, 'ECONNREFUSED');
  assert.equal(error.phase, 'database_transaction');
  assert.equal(error.httpStatus, 500);
  assertPrivate(f.events);
});

test('a disconnected multipart request logs incomplete bytes and releases its upload slot', async t => {
  const f = await fixture(t);
  const requestId = randomUUID();
  const uploadId = randomUUID();
  const request = http.request(f.origin + '/api/public/registrations/mlbb', { method: 'POST', headers: {
    Origin: f.origin, 'Content-Type': 'multipart/form-data; boundary=diagnostic-boundary', 'Content-Length': '1000000',
    'X-Trinity-Request-Id': requestId, 'X-Trinity-Upload-Id': uploadId, 'X-Trinity-Attempt': '2',
  } });
  request.on('error', () => {});
  request.write('--diagnostic-boundary\r\nContent-Disposition: form-data; name="teamLogo"; filename="PRIVATE_FILENAME.png"\r\nContent-Type: image/png\r\n\r\n');
  request.write(Buffer.alloc(512, 1));
  await waitFor(() => f.events.some(event => event.event === 'registration_progress' && event.receivedBytes > 0));
  request.destroy();
  await waitFor(() => f.events.some(event => event.event === 'registration_connection_closed'));
  await waitFor(() => f.events.some(event => event.event === 'registration_upload_slot_released'));
  const closed = f.events.find(event => event.event === 'registration_connection_closed');
  assert.equal(closed.requestId, requestId);
  assert.equal(closed.uploadId, uploadId);
  assert.equal(closed.attempt, 2);
  assert.equal(closed.requestComplete, false);
  assert.equal(closed.status, null);
  assert.ok(closed.receivedBytes > 0 && closed.receivedBytes < closed.declaredBytes);
  assert.ok(!f.events.some(event => event.event === 'registration_saved'));
  assert.equal((await f.post(f.submission())).status, 201);
  assertPrivate(f.events);
});

test('logs distinguish a saved registration with a lost response, and a retry returns that saved reference', async t => {
  const f = await fixture(t);
  const originalConnect = f.apiDb.connect;
  let outgoing;
  let dropResponse = true;
  f.server.on('request', (_req, res) => { outgoing = res; });
  f.apiDb.connect = async () => {
    const client = await originalConnect();
    return { ...client, query: async (sql, values) => {
      const result = await client.query(sql, values);
      if (sql === 'COMMIT' && dropResponse) { dropResponse = false; outgoing.destroy(); }
      return result;
    } };
  };
  const entry = f.submission();
  await assert.rejects(f.post(entry), /fetch failed/);
  await waitFor(() => f.events.some(event => event.event === 'registration_saved'));
  const saved = f.events.find(event => event.event === 'registration_saved');
  assert.equal(saved.requestId, entry.requestId);
  assert.equal(saved.databaseSaved, true);
  await waitFor(() => f.events.some(event => event.event === 'registration_connection_closed'));
  assert.ok(f.events.some(event => event.event === 'registration_connection_closed' && event.requestComplete));
  const retry = await f.post({ ...entry, uploadId: randomUUID() });
  assert.equal(retry.status, 201);
  assert.equal((await retry.json()).reference, saved.registrationReference);
  assert.equal((await f.db.query('SELECT count(*)::int AS count FROM trinity.registrations')).rows[0].count, 1);
  assertPrivate(f.events);
});

test('browser failure reports are bounded, explicitly untrusted, and stripped of private or arbitrary fields', async t => {
  const f = await fixture(t);
  const requestId = randomUUID();
  const uploadId = randomUUID();
  const report = { requestId, uploadId, attempt: 3, event: 'submission_failed', outcome: 'timeout', status: 0,
    durationMs: 540000, uploadedBytes: 4096, uploadTotalBytes: 99999, fileCount: 15, fileBytes: 80000,
    online: true, visibility: 'visible', effectiveType: '4g', teamName: 'PRIVATE_TEAM', email: 'private-captain@example.com',
    filename: 'PRIVATE_FILENAME.png', rawError: 'PRIVATE_ERROR' };
  const send = body => fetch(f.origin + '/api/public/registration-diagnostics/mlbb', {
    method: 'POST', headers: { Origin: f.origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal((await send(report)).status, 204);
  const entry = f.events.find(event => event.event === 'registration_client_report');
  assert.equal(entry.clientReported, true);
  assert.equal(entry.outcome, 'timeout');
  assert.equal(entry.httpStatus, 0);
  assert.equal(entry.requestId, requestId);
  assert.equal(entry.uploadId, uploadId);
  assert.equal(entry.fileCount, 15);
  assert.equal((await send({ ...report, requestId: 'PRIVATE_INVALID_ID' })).status, 400);
  assertPrivate(f.events);
});

test('origin and rate-limit rejections are logged before multipart parsing', async t => {
  const f = await fixture(t);
  const requestId = randomUUID();
  const headers = { Origin: 'https://invalid.example', 'Content-Type': 'application/json',
    'X-Trinity-Request-Id': requestId };
  const send = () => fetch(f.origin + '/api/public/registrations/mlbb', { method: 'POST', headers, body: '{}' });
  const denied = await send();
  assert.equal(denied.status, 403);
  await denied.arrayBuffer();
  assert.ok(f.events.some(event => event.event === 'registration_failed' && event.requestId === requestId &&
    event.originAllowed === false && event.httpStatus === 403 && event.phase === 'headers'));
  headers.Origin = f.origin;
  for (let i = 0; i < 13; i++) {
    const response = await send();
    assert.equal(response.status, i === 12 ? 429 : 400);
    await response.arrayBuffer();
  }
  assert.ok(f.events.some(event => event.event === 'registration_failed' && event.httpStatus === 429));
  assert.ok(!f.events.some(event => event.event === 'registration_saved'));
  assertPrivate(f.events);
});
