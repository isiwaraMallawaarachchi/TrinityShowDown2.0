import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import sharp from 'sharp';
import writeExcelFile from 'write-excel-file/node';
import { findElement, getChildElements, getOrderOfSiblings, sanitizeTextContent } from 'write-excel-file/utility';
import { HttpError } from './http.js';

const games = [
  { id: 'cod-mobile', name: 'COD Mobile' },
  { id: 'pubg-mobile', name: 'PUBG Mobile' },
  { id: 'mlbb', name: 'Mobile Legends' },
  { id: 'clash-of-clans', name: 'Clash of Clans' },
];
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

function insertSheetElement(xml, name, markup) {
  const root = findElement(xml, 'worksheet');
  const order = getOrderOfSiblings('xl/worksheets/sheet{id}.xml', 'worksheet');
  const next = getChildElements(xml, root).find(child => order.indexOf(child.tagName) > order.indexOf(name));
  const at = next ? next.openingTagStartIndex : root.closingTagStartIndex;
  return xml.slice(0, at) + markup + xml.slice(at);
}

// Public writer extension: insert after all conditional formatting rules, in OOXML order.
const reportControls = { files: { transform: { 'xl/worksheets/sheet{id}.xml': {
  transform(xml, options) {
    xml = insertSheetElement(xml, 'autoFilter', `<autoFilter ref="B6:K${Math.max(6, options.exportCount + 6)}"/>`);
    if (!options.exportCount) return xml;
    const last = options.exportCount + 6;
    const lists = [['C', 'Submitted,Approved,Rejected'], ['D', '✓ Verified,☐ Not verified']];
    const markup = '<dataValidations count="2">' + lists.map(([column, values]) =>
      `<dataValidation type="list" allowBlank="0" showErrorMessage="1" errorStyle="stop" errorTitle="Choose a listed value" error="Use the dropdown to select a value." sqref="${column}7:${column}${last}">` +
      `<formula1>${sanitizeTextContent('"' + values + '"')}</formula1></dataValidation>`).join('') + '</dataValidations>';
    return insertSheetElement(xml, 'dataValidations', markup);
  },
} } } };

const headerStyle = { backgroundColor: '#12544f', textColor: '#e8f5e9', fontWeight: 'bold', height: 32, wrap: true };
const bodyStyle = { type: String, textColor: '#e8f5e9', wrap: true, alignVertical: 'center',
  bottomBorderColor: '#2b504b', bottomBorderStyle: 'thin' };
const shades = { Submitted: ['#423820', '#f7db9c'], Approved: ['#204a43', '#a5d6a7'], Rejected: ['#492d35', '#ffced3'] };

export async function teamWorkbook(rows, selectedGames, origin, loadProofs, now = new Date()) {
  const sheets = selectedGames.map(game => {
    const entries = rows.filter(row => row.game === game.id);
    const title = value => [null, { value, type: String, columnSpan: 10 }];
    const data = [[],
      [null, { value: `${game.name} — Team payment report`, columnSpan: 10, fontSize: 14,
        fontWeight: 'bold', textColor: '#e8f5e9', backgroundColor: '#092328', height: 30,
        bottomBorderColor: '#668e7c', bottomBorderStyle: 'thin' }],
      title(`${entries.length} teams · Exported ${localTime(now)} · Sri Lanka time · All submission statuses`),
      title('Snapshot only: spreadsheet edits do not update the website. Original bill links require organizer sign-in.'), [],
      [null, ...['Team name', 'Status', 'Payment verification', 'Rejection reason', 'Payment bill preview',
        'Original payment bill', 'Submitted at (Sri Lanka)', 'Reviewed by', 'Reviewed at (Sri Lanka)', 'Reference']
        .map(value => ({ value, ...headerStyle }))],
    ];
    const sheet = { sheet: game.name, data, images: [], exportCount: entries.length,
      columns: [2, 28, 18, 21, 42, 34, 24, 24, 23, 24, 39].map(width => ({ width })),
      stickyRowsCount: 6, stickyColumnsCount: 2, showGridLines: false, orientation: 'landscape',
      conditionalFormatting: Object.entries(shades).map(([value, [backgroundColor, textColor]]) => ({
        cellRange: { from: { row: 7, column: 3 }, to: { row: Math.max(7, entries.length + 6), column: 3 } },
        condition: { operator: '=', value }, style: { backgroundColor, textColor, fontWeight: 'bold' },
      })),
    };
    for (const [index, entry] of entries.entries()) {
      const reason = entry.status === 'rejected' ? entry.rejection_reason ?? '' : '';
      const reasonLines = reason.split(/\r?\n/).reduce((count, line) => count + Math.max(1, Math.ceil(line.length / 38)), 0);
      const height = Math.min(409, Math.max(168, reasonLines * 13 + 20));
      const values = [entry.team_name, labels[entry.status], verifiedLabel(entry.payment_verified),
        reason, 'Preview unavailable — use original bill link',
        '', localTime(entry.submitted_at), entry.reviewed_by ?? '', localTime(entry.reviewed_at), entry.id];
      const cells = values.map(value => ({ value: value ?? '', ...bodyStyle,
        backgroundColor: index % 2 ? '#153a3a' : '#102f33', height }));
      cells[0].fontWeight = 'bold';
      const [backgroundColor, textColor] = shades[labels[entry.status]];
      Object.assign(cells[1], { backgroundColor, textColor, fontWeight: 'bold' });
      Object.assign(cells[2], { textColor: entry.payment_verified ? '#a5d6a7' : '#f7db9c' });
      // Only this constant-label formula is executable; every submitted value is a typed string.
      Object.assign(cells[5], { type: 'Formula',
        value: `HYPERLINK("${proofUrl(origin, entry.id).replaceAll('"', '""')}","Open original bill")`,
        textColor: '#a5d6a7', textDecoration: { underline: true } });
      sheet.data.push([null, ...cells]);
    }
    if (!entries.length) data.push(title('No registrations for this game.'));
    return sheet;
  });

  // Load a few originals at a time, retaining only small previews in the workbook.
  for (let offset = 0; offset < rows.length; offset += 4) {
    const batch = rows.slice(offset, offset + 4);
    const proofs = await loadProofs(batch.map(row => row.id));
    for (const proof of proofs) {
      const entry = batch.find(row => row.id === proof.registration_id);
      if (!entry) continue;
      const sheet = sheets.find(item => item.sheet === selectedGames.find(game => game.id === entry.game)?.name);
      const index = sheet?.data.findIndex((row, i) => i >= 6 && row[10]?.value === entry.id);
      if (index === undefined || index < 0) continue;
      let preview;
      try {
        preview = await sharp(Buffer.from(proof.bytes), { limitInputPixels: 40_000_000 }).rotate()
          .resize({ width: 224, height: 200, fit: 'inside', withoutEnlargement: true })
          .flatten({ background: '#ffffff' }).jpeg({ quality: 85 }).toBuffer({ resolveWithObject: true });
      } catch {
        // An old/corrupt image must not prevent downloading the rest of the report.
        continue;
      }
      sheet.data[index][5].value = '';
      sheet.images.push({ content: preview.data, contentType: 'image/jpeg',
        width: preview.info.width, height: preview.info.height, dpi: 96,
        anchor: { row: index + 1, column: 6 }, offsetX: 8 + (224 - preview.info.width) / 2, offsetY: 12,
        title: 'Payment bill', description: 'Preview only; open the original bill link for full resolution.' });
    }
  }
  return writeExcelFile(sheets, { fontFamily: 'Calibri', fontSize: 10, features: [reportControls] }).toBuffer();
}

export function registrationExportRoutes(db, config) {
  const router = Router();
  const limit = rateLimit({ windowMs: 60_000, limit: 6, standardHeaders: 'draft-8', legacyHeaders: false,
    message: { error: 'Please wait a minute before downloading another report.' } });
  router.get(['/registrations/teams.csv', '/registrations/teams.xlsx'], limit, async (req, res) => {
    const game = req.query.game ?? '';
    if (typeof game !== 'string' || (game && !games.some(item => item.id === game))) {
      throw new HttpError(400, 'Choose a valid game for the export.');
    }
    const selected = games.filter(item => !game || item.id === game);
    const { rows } = await db.query(`SELECT r.id, r.team_name, r.status, r.submitted_at,
      g.slug AS game, g.name AS game_name, ${reviewColumns}
      FROM trinity.registrations r JOIN trinity.edition_games eg ON eg.id = r.edition_game_id
      JOIN trinity.editions e ON e.id = eg.edition_id JOIN trinity.games g ON g.id = eg.game_id
      ${reviewJoin} WHERE e.slug = $1 AND ($2 = '' OR g.slug = $2)
      ORDER BY eg.display_order, r.submitted_at DESC, r.id`, [config.edition, game]);
    const stem = `trinity-${game || 'all-games'}-teams`;
    const xlsx = req.path.endsWith('.xlsx');
    const body = xlsx ? await teamWorkbook(rows, selected, config.origin, async ids => {
      const { rows: proofs } = await db.query(`SELECT m.registration_id, m.bytes FROM trinity.media m
        JOIN trinity.registrations r ON r.id = m.registration_id AND r.payment_proof_key = m.key
        WHERE r.id = ANY($1::uuid[])`, [ids]);
      return proofs;
    }) : teamCsv(rows, config.origin);
    await db.query("INSERT INTO trinity.organizer_audit (organizer_id, action) VALUES ($1, 'export')", [req.organizer.id]);
    res.attachment(stem + (xlsx ? '.xlsx' : '.csv'))
      .type(xlsx ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'text/csv').send(body);
  });
  return router;
}
