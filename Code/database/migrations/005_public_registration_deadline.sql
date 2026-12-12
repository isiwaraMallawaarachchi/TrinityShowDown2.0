BEGIN;

-- Public deadline labels are independent of the acceptance window for each game.
ALTER TABLE trinity.editions ADD COLUMN IF NOT EXISTS public_registration_closes_at timestamptz;

COMMIT;
