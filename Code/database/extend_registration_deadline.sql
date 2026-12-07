-- Run as the database owner to extend registration through 12 December 2026.
BEGIN;

UPDATE trinity.edition_games AS eg
SET registration_closes_at = '2026-12-12T23:59:00+05:30'::timestamptz
FROM trinity.editions AS e, trinity.games AS g
WHERE eg.edition_id = e.id
    AND eg.game_id = g.id
    AND e.slug = 'trinity-showdown'
    AND g.slug IN ('cod-mobile', 'pubg-mobile', 'mlbb', 'clash-of-clans')
RETURNING g.slug AS game, eg.registration_closes_at;

COMMIT;
