import { createHash } from 'node:crypto';
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import multer from 'multer';
import sharp from 'sharp';
import { isPubgOpenRegistration, parseTownHallLevel, pubgOpenTeamName, requiresTownHallLevel, supportedRegistrationFields } from '../../shared/registration-rules.mjs';
import { rulebookUpdateNotice } from '../../shared/rulebook-status.mjs';
import { transaction } from './database.js';
import { email, HttpError, isUuid, sendMedia, text } from './http.js';
import { bundledRulebook, bundledRulebookSettings } from './rulebooks.js';
import { receivedUpload, recordClientUpload, uploadField } from './registration-diagnostics.js';

const FORM_SELECT = `
  SELECT eg.id AS edition_game_id, g.slug, eg.registration_opens_at, eg.registration_closes_at,
         coalesce(e.public_registration_closes_at, eg.registration_closes_at) AS public_registration_closes_at,
         f.id AS form_id, f.min_starters, f.max_starters, f.min_substitutes, f.max_substitutes,
         f.fee_lkr, f.bank_instructions, f.rulebook_version, f.rulebook_key, f.field_definitions, n.version AS privacy_version,
         EXISTS (SELECT 1 FROM trinity.media m WHERE m.key = f.rulebook_key AND m.registration_id IS NULL) AS has_rulebook,
         clock_timestamp() >= eg.registration_opens_at AND clock_timestamp() < eg.registration_closes_at AS in_window
    FROM trinity.edition_games eg JOIN trinity.editions e ON e.id = eg.edition_id
    JOIN trinity.games g ON g.id = eg.game_id
`;

const FORM_NOTICE = 'LEFT JOIN trinity.privacy_notices n ON n.id = f.privacy_notice_id';
const FORM_SUPPORTED = 'f.min_starters = f.max_starters AND f.min_substitutes = 0';
const supported = form => form?.form_id && form.min_starters === form.max_starters &&
  form.max_starters >= 2 && form.max_starters <= 5 && form.min_substitutes === 0 && form.max_substitutes <= 2 &&
  supportedRegistrationFields(form.slug, form.field_definitions);
const mediaTypes = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
const maxTextFields = 6 + 2 + 7 * 5; // Team fields, phone numbers and up to seven players with Town Hall levels.
const uploadLimits = { fileSize: 5 * 1024 * 1024, files: 17, fields: maxTextFields, fieldSize: 512, fieldNameSize: 42, fieldNestingDepth: 0 };
const upload = multer({ limits: uploadLimits }).any();
const pubgUpload = multer({ limits: { ...uploadLimits, fieldSize: 1024 } }).any();
const openPubgForm = form => isPubgOpenRegistration(form.slug, form.field_definitions?.registrationProfile);

function slots(form, values) {
  const allContacts = openPubgForm(form);
  const result = [{ id: 'leader', role: 'starter', leader: true, phone: true }];
  for (let position = 2; position <= form.max_starters; position++) {
    result.push({ id: `player-${position}`, role: 'starter', phone: allContacts || position === 2 });
  }
  for (let position = 1; position <= form.max_substitutes; position++) {
    const id = `sub-${position}`;
    if (Object.hasOwn(values, `${id}.name`)) result.push({ id, role: 'substitute', ...(allContacts && { phone: true }) });
  }
  return result;
}

function phone(value, label) {
  const number = text(value, label, 25);
  if (!/^\+?[\d() .-]+$/.test(number) || number.replace(/\D/g, '').length < 7) {
    throw new HttpError(400, `Enter a valid ${label.toLowerCase()}.`);
  }
  return number;
}

async function readImage(file, field, requestId, displayLogo = false, trace) {
  trace?.set({ phase: 'validating_image', field: uploadField(field) });
  if (!file?.size) throw new HttpError(400, `Attach a JPEG, PNG or WebP for ${field}.`);
  const key = `entries/${requestId}/${field}-${createHash('sha256').update(file.buffer).digest('hex')}`;
  let metadata;
  let reason = 'decode_error';
  try {
    const header = file.buffer;
    const jpeg = header.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]));
    const png = header.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const webp = header.toString('ascii', 0, 4) === 'RIFF' && header.toString('ascii', 8, 12) === 'WEBP';
    if (!jpeg && !png && !webp) { reason = 'invalid_signature'; throw Error(); }
    const image = sharp(file.buffer, { limitInputPixels: 4096 * 4096, failOn: 'warning' });
    metadata = await image.metadata();
    const { format, width, height, pages } = metadata;
    if (!Object.hasOwn(mediaTypes, format)) { reason = 'unsupported_format'; throw Error(); }
    if (width > 4096 || height > 4096) { reason = 'dimensions_exceeded'; throw Error(); }
    if ((pages ?? 1) > 1) { reason = 'animated_image'; throw Error(); }
    const media = [{ key, type: mediaTypes[format], buffer: file.buffer }];
    if (displayLogo) {
      const buffer = await image.rotate().resize(512, 512, { fit: 'inside', withoutEnlargement: true }).webp().toBuffer();
      media.push({ key: key + '-display', type: 'image/webp', buffer });
    } else {
      await image.stats();
    }
    return media;
  } catch (error) {
    trace?.log('registration_image_failed', {
      field: uploadField(field), bytes: file.size, reason: /pixel limit/i.test(error.message) ? 'pixel_limit' : reason,
      width: metadata?.width ?? null, height: metadata?.height ?? null,
      format: metadata?.format && Object.hasOwn(mediaTypes, metadata.format) ? metadata.format : null,
      pages: metadata?.pages ?? null,
    }, 'warn');
    throw new HttpError(400, `Upload a readable, single-frame JPEG, PNG or WebP for ${field}, up to 4096 pixels per side.`);
  }
}

async function registrationPayload(values, files, form, trace) {
  const { requestId } = values;
  const team = text(values.teamName, 'Team name', 100);
  const captainEmail = email(values['leader.email']);
  const uploadFields = new Set();
  const textFields = new Set(['requestId', 'formId', 'university', 'teamName', 'rulesAccepted', 'leader.email']);
  const pubgOpen = openPubgForm(form);
  if (pubgOpen) {
    textFields.add('openTeam');
    if (values.openTeam !== undefined && !['true', 'false'].includes(values.openTeam)) throw new HttpError(400, 'Choose a valid team affiliation.');
  }
  const needsTownHallLevel = requiresTownHallLevel(form.slug);
  const byField = new Map();
  for (const file of files) {
    if (byField.has(file.fieldname)) throw new HttpError(400, 'Attach only one image per field.');
    byField.set(file.fieldname, file);
  }
  const media = [];
  async function attachment(field, displayLogo) {
    uploadFields.add(field);
    const records = await readImage(byField.get(field), field, requestId, displayLogo, trace);
    media.push(...records);
    return records.map(record => record.key);
  }
  const players = [];
  const studentIds = new Set();
  for (const { id, role, leader, phone: needsPhone } of slots(form, values)) {
    function field(name, label, max) {
      const key = `${id}.${name}`;
      textFields.add(key);
      return text(values[key], label, max);
    }
    const studentNumber = field('studentId', `${id} ${pubgOpen ? 'university ID / NIC number' : 'university ID'}`, 64);
    const normalized = studentNumber.toLowerCase();
    if (studentIds.has(normalized)) throw new HttpError(409, 'A player appears more than once on this team.');
    studentIds.add(normalized);
    const member = {
      full_name: field('name', `${id} full name`, 120),
      student_number: studentNumber, role, is_captain: Boolean(leader),
      in_game_id: field('gameId', `${id} in-game ID`, 80),
      extra_fields: { gameName: field('gameName', `${id} in-game name`, 80) },
    };
    if (needsPhone) member.extra_fields.phone = phone(field('phone', `${id} contact number`, 25), `${id} contact number`);
    if (pubgOpen) member.extra_fields.address = field('address', `${id} address`, 250);
    if (needsTownHallLevel) {
      const key = `${id}.townHallLevel`;
      const level = parseTownHallLevel(values[key]);
      if (level === null) {
        throw new HttpError(400, 'Enter a whole Town Hall level of 1 or higher for every Clash of Clans player.');
      }
      textFields.add(key);
      member.extra_fields.townHallLevel = level;
    }
    [member.extra_fields.idFront] = await attachment(`${id}.idFront`);
    [member.extra_fields.idBack] = await attachment(`${id}.idBack`);
    if (leader) [member.extra_fields.portrait] = await attachment(`${id}.portrait`);
    players.push(member);
  }
  const [logo, display] = await attachment('teamLogo', true);
  const [proof] = await attachment('paymentProof');
  if (Object.keys(values).some(field => !textFields.has(field)) || files.some(file => !uploadFields.has(file.fieldname))) {
    throw new HttpError(400, 'The submission contains fields outside this registration form.');
  }
  return { media, payload: {
    edition_game_id: form.edition_game_id, form_id: form.form_id, rules_accepted: true,
    team_name: team, captain_name: players[0].full_name, captain_email: captainEmail,
    captain_phone: players[0].extra_fields.phone, logo_key: logo, display_logo_key: display,
    payment_proof_key: proof, players,
  } };
}

function formRulebook(edition, form) {
  const file = bundledRulebook(edition, form.slug, form.rulebook_version);
  return file?.key === form.rulebook_key ? file : null;
}

function downloadRulebook(res, next, file) {
  res.download(file.path, file.name, error => {
    if (error) next(error.code === 'ENOENT' ? new HttpError(404, 'Rulebook unavailable.') : error);
  });
}

export function publicRoutes(db, config) {
  const router = Router();
  let activeUploads = 0;
  router.get('/event', async (_req, res) => {
    const [edition, forms, institutions, teams] = await Promise.all([
      db.query(`SELECT event_starts_at AS "startsAt", event_ends_at AS "endsAt", venue,
        public_registration_closes_at AS "registrationClosesAt"
        FROM trinity.editions WHERE slug = $1`, [config.edition]),
      db.query(`${FORM_SELECT} LEFT JOIN trinity.registration_forms f ON f.id = eg.active_form_id
        ${FORM_NOTICE} WHERE e.slug = $1 ORDER BY eg.display_order`, [config.edition]),
      config.acceptAnyUniversity ? { rows: [] } : db.query('SELECT id, name FROM trinity.institutions WHERE lower(btrim(name)) <> lower($1) ORDER BY name', [pubgOpenTeamName]),
      db.query(`SELECT t.id, t.game_slug AS "gameId", t.team_name AS name FROM trinity.public_teams t
        JOIN trinity.editions e ON e.id = t.edition_id WHERE e.slug = $1 ORDER BY t.team_name`, [config.edition]),
    ]);
    const games = bundledRulebookSettings(config.edition);
    for (const form of forms.rows) {
      const rulebookNotice = rulebookUpdateNotice(config.edition, form.slug);
      const hasRulebook = form.has_rulebook || formRulebook(config.edition, form);
      const rulebook = form.form_id ? {
        rulebookUrl: hasRulebook ? `/api/public/rulebooks/${form.form_id}` : null,
        rulebookVersion: form.rulebook_version,
      } : games.get(form.slug);
      games.set(form.slug, {
        open: Boolean(config.registrationEnabled && form.in_window && hasRulebook && supported(form) &&
          (openPubgForm(form) || config.acceptAnyUniversity || institutions.rows.length)),
        opensAt: form.registration_opens_at, closesAt: form.public_registration_closes_at,
        formId: form.form_id, starters: supported(form) ? form.max_starters : null, substitutes: supported(form) ? form.max_substitutes : null,
        fee: form.fee_lkr, bankInstructions: form.bank_instructions,
        rulebookUrl: rulebookNotice ? null : rulebook?.rulebookUrl ?? null,
        rulebookVersion: rulebook?.rulebookVersion ?? null, rulebookNotice,
        privacyVersion: form.privacy_version,
        privacyUrl: form.form_id ? `/api/public/privacy/${form.form_id}` : null,
        ...(openPubgForm(form) && { registrationProfile: form.field_definitions.registrationProfile }),
      });
    }
    res.json({
      edition: edition.rows[0] ?? null,
      institutions: institutions.rows,
      teams: teams.rows.map(team => ({ ...team, logoUrl: `/api/public/teams/${team.id}/logo` })),
      games: Object.fromEntries(games),
    });
  });

  router.get('/rulebooks/files/:game/:version', (req, res, next) => {
    const file = bundledRulebook(config.edition, req.params.game, req.params.version);
    if (!file) throw new HttpError(404, 'Rulebook unavailable.');
    const notice = rulebookUpdateNotice(config.edition, req.params.game);
    if (notice) throw new HttpError(503, notice);
    downloadRulebook(res, next, file);
  });

  router.get('/rulebooks/:id', async (req, res, next) => {
    if (!isUuid(req.params.id)) throw new HttpError(404, 'File unavailable.');
    const { rows: [form] } = await db.query(`
      SELECT g.slug, f.rulebook_key, f.rulebook_version, m.content_type, m.bytes FROM trinity.registration_forms f
      JOIN trinity.edition_games eg ON eg.id = f.edition_game_id JOIN trinity.editions e ON e.id = eg.edition_id
      JOIN trinity.games g ON g.id = eg.game_id
      LEFT JOIN trinity.media m ON m.key = f.rulebook_key AND m.registration_id IS NULL
      WHERE f.id = $1 AND e.slug = $2`, [req.params.id, config.edition]);
    if (!form) throw new HttpError(404, 'Rulebook unavailable.');
    const notice = rulebookUpdateNotice(config.edition, form.slug);
    if (notice) throw new HttpError(503, notice);
    const file = formRulebook(config.edition, form);
    if (file) return downloadRulebook(res, next, file);
    if (form.bytes) res.attachment(`${form.slug}-rulebook.pdf`);
    sendMedia(res, form.bytes ? form : null);
  });

  router.get('/privacy/:id', async (req, res) => {
    if (!isUuid(req.params.id)) throw new HttpError(404, 'Privacy notice unavailable.');
    const { rows: [notice] } = await db.query(`
      SELECT n.version, n.body FROM trinity.registration_forms f
      JOIN trinity.edition_games eg ON eg.id = f.edition_game_id JOIN trinity.editions e ON e.id = eg.edition_id
      JOIN trinity.privacy_notices n ON n.id = f.privacy_notice_id
      WHERE f.id = $1 AND e.slug = $2`, [req.params.id, config.edition]);
    if (!notice) throw new HttpError(404, 'Privacy notice unavailable.');
    res.type('text/plain').send(`Trinity Showdown privacy notice · Version ${notice.version}\n\n${notice.body}\n`);
  });

  router.get('/teams/:id/logo', async (req, res) => {
    if (!isUuid(req.params.id)) throw new HttpError(404, 'File unavailable.');
    const { rows: [file] } = await db.query(`
      SELECT m.content_type, m.bytes FROM trinity.public_teams t
      JOIN trinity.editions e ON e.id = t.edition_id JOIN trinity.registrations r ON r.id = t.id
      JOIN trinity.media m ON m.key = r.display_logo_key AND m.registration_id = r.id
      WHERE t.id = $1 AND e.slug = $2`, [req.params.id, config.edition]);
    sendMedia(res, file);
  });

  router.post('/registration-diagnostics/:game', rateLimit({ windowMs: 10 * 60_000, limit: 120 }), (req, res) => {
    recordClientUpload(config, req);
    res.status(204).end();
  });

  router.post('/registrations/:game', rateLimit({ windowMs: 10 * 60_000, limit: 12,
    message: { error: 'Too many registration attempts. Try again in a few minutes.' },
    handler(req, res, _next, options) {
      req.registrationTrace?.failure(new HttpError(429, options.message.error));
      res.status(429).json(options.message);
    } }), async (req, res) => {
    const trace = req.registrationTrace;
    trace?.stage('admission', { activeUploads, uploadLimit: 2 });
    if (!config.registrationEnabled) throw new HttpError(409, 'Registration is currently closed.');
    if (activeUploads >= 2) throw new HttpError(503, 'The server is busy. Please retry this submission.');
    if (Number(req.get('Content-Length')) > 86 * 1024 * 1024) throw new HttpError(413, 'The upload is too large.');
    activeUploads++;
    trace?.stage('receiving_files', { activeUploads });
    try {
      await new Promise((resolve, reject) => {
        (req.params.game === 'pubg-mobile' ? pubgUpload : upload)(req, res, error => error ? reject(error) : resolve());
        trace?.trackBody();
      });
      receivedUpload(req);
      const values = req.body ?? {};
      if (!isUuid(values.requestId) || !isUuid(values.formId) || values.rulesAccepted !== 'true') {
        throw new HttpError(400, 'Accept the rulebook and privacy notice before submitting.');
      }
      trace?.set({ formId: values.formId });
      trace?.stage('checking_form');
      const { rows: [form] } = await db.query(`${FORM_SELECT}
        JOIN trinity.registration_forms f ON f.edition_game_id = eg.id ${FORM_NOTICE}
        WHERE e.slug = $1 AND g.slug = $2 AND f.id = $3 AND ${FORM_SUPPORTED}`, [config.edition, req.params.game, values.formId]);
      if (!supported(form) || !(form.has_rulebook || formRulebook(config.edition, form))) {
        throw new HttpError(409, 'This registration form is unavailable. Reopen registration for the current form.');
      }
      const pubgOpen = openPubgForm(form);
      let university;
      let openTeam = false;
      if (pubgOpen) {
        university = values.university == null || (typeof values.university === 'string' && !values.university.trim())
          ? '' : text(values.university, 'University name', 120);
        openTeam = values.openTeam === 'true' || !university || university.toLowerCase() === pubgOpenTeamName.toLowerCase();
        if (openTeam) university = pubgOpenTeamName;
      } else {
        university = config.acceptAnyUniversity ? text(values.university, 'University name', 120) : values.university;
        if (config.acceptAnyUniversity && university.toLowerCase() === pubgOpenTeamName.toLowerCase()) {
          throw new HttpError(400, 'Enter a university name for this game.');
        }
        if (!config.acceptAnyUniversity && !isUuid(university)) throw new HttpError(400, 'Select a university from the list.');
      }
      if (!pubgOpen && !config.acceptAnyUniversity) {
        const { rows } = await db.query('SELECT id FROM trinity.institutions WHERE id = $1 AND lower(btrim(name)) <> lower($2)', [university, pubgOpenTeamName]);
        if (!rows.length) throw new HttpError(400, 'Select a university from the list.');
      }
      trace?.stage('validating_submission');
      const { media, payload } = await registrationPayload(values, req.files ?? [], form, trace);
      if (pubgOpen) payload.extra_fields = { registrationProfile: form.field_definitions.registrationProfile,
        teamAffiliation: openTeam ? 'open' : 'university', universityName: openTeam ? null : university };
      trace?.stage('database_transaction', { field: null, formId: form.form_id, playerCount: payload.players.length });
      const reference = await transaction(db, async client => {
        trace?.set({ phase: 'institution_lookup' });
        let institutionId = university;
        if (pubgOpen || config.acceptAnyUniversity) {
          const { rows: [created] } = await client.query(`
            INSERT INTO trinity.institutions(name) VALUES ($1)
            ON CONFLICT DO NOTHING RETURNING id`, [university]);
          const institution = created ?? (await client.query(`
            SELECT id FROM trinity.institutions WHERE lower(btrim(name)) = lower(btrim($1))`, [university])).rows[0];
          institutionId = institution.id;
        }
        for (const player of payload.players) player.institution_id = institutionId;
        trace?.set({ phase: 'saving_registration' });
        const { rows: [{ id }] } = await client.query('SELECT trinity.submit_registration($1, $2::jsonb) AS id',
          [values.requestId, JSON.stringify(payload)]);
        for (const [index, file] of media.entries()) {
          trace?.set({ phase: 'saving_media', mediaIndex: index + 1, mediaCount: media.length });
          await client.query(`INSERT INTO trinity.media (key, registration_id, content_type, bytes)
            VALUES ($1, $2, $3, $4) ON CONFLICT (key) DO NOTHING`, [file.key, id, file.type, file.buffer]);
        }
        trace?.set({ phase: 'committing_registration' });
        return id;
      });
      trace?.set({ phase: 'responding', databaseSaved: true, registrationReference: reference });
      trace?.log('registration_saved');
      const confirmationEmailQueued = config.receiptEmailEnabled !== false && Boolean(config.smtpUrl && config.receiptFrom);
      res.status(201).json({ reference, confirmationEmailQueued });
    } catch (error) {
      const status = ['23505', '55000', '22023'].includes(error.code) ? 409
        : error instanceof multer.MulterError ? 400 : error.status ?? 500;
      trace?.failure(error, status);
      if (error.code === '23505') throw new HttpError(409, 'One or more players already belong to an approved team for this game.');
      if (error.code === '55000') throw new HttpError(409, 'Registration is closed for this game.');
      if (error.code === '22023') throw new HttpError(409, 'The form changed or this request was already used with different details.');
      if (error instanceof multer.MulterError) throw new HttpError(400, 'Check that each required upload is present and no larger than 5 MB.');
      throw error;
    } finally {
      activeUploads--;
      trace?.set({ activeUploads });
      trace?.log('registration_upload_slot_released');
    }
  });
  return router;
}
