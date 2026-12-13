-- Run as the database owner after migration 005. Keep the published deadline unchanged.
BEGIN;

UPDATE trinity.editions
SET public_registration_closes_at = '2026-12-12T23:59:00+05:30'::timestamptz
WHERE slug = 'trinity-showdown';

UPDATE trinity.edition_games AS eg
SET registration_closes_at = CASE
    WHEN g.slug IN ('cod-mobile', 'pubg-mobile', 'clash-of-clans') THEN '2026-12-15T23:59:00+05:30'::timestamptz
    ELSE '2026-12-12T23:59:00+05:30'::timestamptz
END
FROM trinity.editions AS e, trinity.games AS g
WHERE eg.edition_id = e.id
    AND eg.game_id = g.id
    AND e.slug = 'trinity-showdown'
    AND g.slug IN ('cod-mobile', 'pubg-mobile', 'mlbb', 'clash-of-clans')
RETURNING g.slug AS game, eg.registration_closes_at;

COMMIT;
