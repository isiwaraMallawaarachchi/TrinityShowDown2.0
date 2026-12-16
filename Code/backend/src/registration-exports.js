import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { HttpError } from './http.js';

const games = ['cod-mobile', 'pubg-mobile', 'mlbb', 'clash-of-clans'];
const labels = { submitted: 'Submitted', approved: 'Approved', rejected: 'Rejected' };
const verifiedLabel = value => value ? '✓ Verified' : '☐ Not verified';
const clock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Colombo', dateStyle: 'medium', timeStyle: 'short', hour12: false,
});
const localTime = value => value ? clock.format(new Date(value)) : '';
const proofUrl = (origin, id) => `${origin}/api/organizer/registrations/${id}/images/proof`;

// Approval requires payment verification. Retain that fact even if later rejected.
export const reviewColumns = `latest.reason AS rejection_reason, latest.decided_at AS reviewed_at,
  latest.organizer AS reviewed_by, EXISTS (SELECT 1 FROM trinity.registration_decisions approved
    WHERE approved.registration_id = r.id AND approved.to_status = 'approved') AS payment_verified`;
export const reviewJoin = `LEFT JOIN LATERAL (
  SELECT d.reason, d.decided_at, o.display_name AS organizer FROM trinity.registration_decisions d
  JOIN trinity.organizers o ON o.id = d.organizer_id
  WHERE d.registration_id = r.id ORDER BY d.id DESC LIMIT 1
) latest ON true`;

export function csvCell(value) {
  let cell = String(value ?? '');
  if (/^[\s\uFEFF]*[=+\-@]|^[\t\r\n]/.test(cell)) cell = "'" + cell;
  return '"' + cell.replaceAll('"', '""') + '"';
}

export function teamCsv(rows, origin) {
  const header = ['Reference', 'Game', 'Team name', 'Status', 'Payment verification', 'Rejection reason',
    'Payment bill', 'Submitted at (Sri Lanka)', 'Reviewed by', 'Reviewed at (Sri Lanka)'];
  const records = rows.map(row => [row.id, row.game_name, row.team_name, labels[row.status],
    verifiedLabel(row.payment_verified), row.status === 'rejected' ? row.rejection_reason : '',
    proofUrl(origin, row.id), localTime(row.submitted_at), row.reviewed_by, localTime(row.reviewed_at)]);
  return '\uFEFF' + [header, ...records].map(record => record.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

export function registrationExportRoutes(db, config) {
  const router = Router();
  const limit = rateLimit({ windowMs: 60_000, limit: 6, standardHeaders: 'draft-8', legacyHeaders: false,
    message: { error: 'Please wait a minute before downloading another report.' } });
  router.get('/registrations/teams.csv', limit, async (req, res) => {
    const game = req.query.game ?? '';
    if (typeof game !== 'string' || (game && !games.includes(game))) {
      throw new HttpError(400, 'Choose a valid game for the export.');
    }
    const { rows } = await db.query(`SELECT r.id, r.team_name, r.status, r.submitted_at,
      g.name AS game_name, ${reviewColumns}
      FROM trinity.registrations r JOIN trinity.edition_games eg ON eg.id = r.edition_game_id
      JOIN trinity.editions e ON e.id = eg.edition_id JOIN trinity.games g ON g.id = eg.game_id
      ${reviewJoin} WHERE e.slug = $1 AND ($2 = '' OR g.slug = $2)
      ORDER BY eg.display_order, r.submitted_at DESC, r.id`, [config.edition, game]);
    await db.query("INSERT INTO trinity.organizer_audit (organizer_id, action) VALUES ($1, 'export')", [req.organizer.id]);
    res.attachment(`trinity-${game || 'all-games'}-teams.csv`).type('text/csv').send(teamCsv(rows, config.origin));
  });
  return router;
}
