BEGIN;
SET LOCAL search_path = pg_catalog;

-- Wait for submissions and reviews, then change the claim key and writers together.
LOCK TABLE trinity.registrations, trinity.active_player_claims IN ACCESS EXCLUSIVE MODE;

ALTER TABLE trinity.active_player_claims ADD COLUMN IF NOT EXISTS edition_game_id uuid;
UPDATE trinity.active_player_claims AS claim
SET edition_game_id = registration.edition_game_id
FROM trinity.registrations AS registration
WHERE registration.id = claim.registration_id AND claim.edition_game_id IS NULL;
ALTER TABLE trinity.active_player_claims ALTER COLUMN edition_game_id SET NOT NULL;

ALTER TABLE trinity.active_player_claims DROP CONSTRAINT IF EXISTS one_active_team_per_player;

DO $upgrade$
BEGIN
    IF NOT EXISTS (SELECT FROM pg_constraint
        WHERE conrelid = 'trinity.registrations'::regclass AND conname = 'registration_game_key') THEN
        ALTER TABLE trinity.registrations
            ADD CONSTRAINT registration_game_key UNIQUE (id, edition_game_id);
    END IF;
    IF NOT EXISTS (SELECT FROM pg_constraint
        WHERE conrelid = 'trinity.active_player_claims'::regclass AND conname = 'player_claim_registration_game') THEN
        ALTER TABLE trinity.active_player_claims
            ADD CONSTRAINT player_claim_registration_game FOREIGN KEY (registration_id, edition_game_id)
                REFERENCES trinity.registrations (id, edition_game_id);
    END IF;
    IF NOT EXISTS (SELECT FROM pg_constraint
        WHERE conrelid = 'trinity.active_player_claims'::regclass AND conname = 'one_active_team_per_player_per_game') THEN
        ALTER TABLE trinity.active_player_claims
            ADD CONSTRAINT one_active_team_per_player_per_game
                PRIMARY KEY (edition_game_id, institution_id, student_key);
    END IF;
END;
$upgrade$;

-- Pending entries do not reserve players. Preserve all registration and review states.
DELETE FROM trinity.active_player_claims AS claim
USING trinity.registrations AS registration
WHERE registration.id = claim.registration_id AND registration.status <> 'approved';

-- Rebuild any missing approved claims without silently resolving conflicting approvals.
INSERT INTO trinity.active_player_claims (edition_id, edition_game_id, institution_id, student_key, registration_id)
SELECT registration.edition_id, registration.edition_game_id, player.institution_id, player.student_key, registration.id
FROM trinity.registrations AS registration
JOIN trinity.team_players AS player ON player.registration_id = registration.id
WHERE registration.status = 'approved' AND NOT EXISTS (
    SELECT FROM trinity.active_player_claims AS claim
    WHERE claim.registration_id = registration.id AND claim.institution_id = player.institution_id
        AND claim.student_key = player.student_key
)
ORDER BY registration.edition_game_id, player.institution_id, player.student_key;

CREATE OR REPLACE FUNCTION trinity.submit_registration(p_request_id uuid, p_submission jsonb)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v_digest bytea;
    v_registration trinity.registrations%ROWTYPE;
    v_game trinity.edition_games%ROWTYPE;
    v_form trinity.registration_forms%ROWTYPE;
    v_now timestamptz;
    v_starters integer;
    v_substitutes integer;
BEGIN
    IF p_request_id IS NULL OR jsonb_typeof(p_submission) IS DISTINCT FROM 'object'
        OR jsonb_typeof(p_submission->'players') IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION 'Invalid registration payload' USING ERRCODE = '22023';
    END IF;

    v_digest := sha256(convert_to(p_submission::text, 'UTF8'));
    PERFORM pg_advisory_xact_lock(hashtextextended(p_request_id::text, 2604));
    SELECT * INTO v_registration FROM trinity.registrations WHERE request_id = p_request_id;
    IF FOUND THEN
        -- Preserve retries for submissions made before the player-list key was renamed.
        IF v_registration.request_player_key <> 'players' THEN
            v_digest := sha256(convert_to(((p_submission - 'players') ||
                jsonb_build_object(v_registration.request_player_key, p_submission->'players'))::text, 'UTF8'));
        END IF;
        IF v_registration.request_digest <> v_digest THEN
            RAISE EXCEPTION 'Registration retry does not match the original request' USING ERRCODE = '22023';
        END IF;
        RETURN v_registration.id;
    END IF;

    SELECT * INTO v_game FROM trinity.edition_games
        WHERE id = (p_submission->>'edition_game_id')::uuid FOR SHARE;
    v_now := clock_timestamp();
    IF NOT FOUND OR v_game.active_form_id IS NULL OR v_game.registration_opens_at IS NULL
        OR v_now < v_game.registration_opens_at OR v_now >= v_game.registration_closes_at THEN
        RAISE EXCEPTION 'Registration is closed' USING ERRCODE = '55000';
    END IF;
    IF (p_submission->>'form_id')::uuid IS DISTINCT FROM v_game.active_form_id
        OR (p_submission->'rules_accepted') IS DISTINCT FROM 'true'::jsonb THEN
        RAISE EXCEPTION 'The current form and rulebook must be accepted' USING ERRCODE = '22023';
    END IF;
    SELECT * INTO STRICT v_form FROM trinity.registration_forms WHERE id = v_game.active_form_id;

    INSERT INTO trinity.registrations (
        edition_id, edition_game_id, form_id, request_id, request_digest, submitted_at,
        team_name, captain_name, captain_email, captain_phone, logo_key, display_logo_key,
        payment_proof_key, extra_fields
    ) VALUES (
        v_game.edition_id, v_game.id, v_form.id, p_request_id, v_digest, v_now,
        p_submission->>'team_name', p_submission->>'captain_name',
        p_submission->>'captain_email', p_submission->>'captain_phone',
        p_submission->>'logo_key', p_submission->>'display_logo_key',
        p_submission->>'payment_proof_key', coalesce(p_submission->'extra_fields', '{}'::jsonb)
    ) RETURNING * INTO v_registration;

    INSERT INTO trinity.team_players (
        registration_id, position, full_name, institution_id, student_number,
        role, is_captain, in_game_id, extra_fields
    )
    SELECT v_registration.id, player.ordinality, player.fields->>'full_name',
        (player.fields->>'institution_id')::uuid, player.fields->>'student_number',
        (player.fields->>'role')::trinity.player_role,
        coalesce((player.fields->>'is_captain')::boolean, false), player.fields->>'in_game_id',
        coalesce(player.fields->'extra_fields', '{}'::jsonb)
    FROM jsonb_array_elements(p_submission->'players') WITH ORDINALITY AS player(fields, ordinality);

    SELECT count(*) FILTER (WHERE role = 'starter'), count(*) FILTER (WHERE role = 'substitute')
        INTO v_starters, v_substitutes
        FROM trinity.team_players WHERE registration_id = v_registration.id;
    IF v_starters NOT BETWEEN v_form.min_starters AND v_form.max_starters
        OR v_substitutes NOT BETWEEN v_form.min_substitutes AND v_form.max_substitutes THEN
        RAISE EXCEPTION 'Team size does not match the selected game requirements' USING ERRCODE = '22023';
    END IF;

    -- Only approved teams block a new submission. Approval checks again atomically.
    IF EXISTS (
        SELECT FROM trinity.team_players AS player
        JOIN trinity.active_player_claims AS claim ON claim.edition_game_id = v_game.id
            AND claim.institution_id = player.institution_id AND claim.student_key = player.student_key
        WHERE player.registration_id = v_registration.id
    ) THEN
        RAISE EXCEPTION 'A player already belongs to an approved team for this game'
            USING ERRCODE = '23505', CONSTRAINT = 'one_active_team_per_player_per_game';
    END IF;
    INSERT INTO trinity.receipt_outbox (registration_id) VALUES (v_registration.id);
    RETURN v_registration.id;
END;
$$;

CREATE OR REPLACE FUNCTION trinity.decide_registration(
    p_registration_id uuid, p_organizer_id uuid, p_expected_status trinity.registration_status,
    p_decision trinity.registration_status, p_payment_verified boolean, p_reason text DEFAULT NULL
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v_registration trinity.registrations%ROWTYPE;
BEGIN
    PERFORM 1 FROM trinity.organizers WHERE id = p_organizer_id AND disabled_at IS NULL FOR SHARE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Organizer access is required' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_registration FROM trinity.registrations WHERE id = p_registration_id FOR UPDATE;
    IF NOT FOUND OR v_registration.status IS DISTINCT FROM p_expected_status THEN
        RAISE EXCEPTION 'Registration state changed before review' USING ERRCODE = '55000';
    END IF;
    IF NOT coalesce(
        (v_registration.status = 'submitted' AND p_decision = 'approved' AND p_payment_verified IS TRUE AND p_reason IS NULL)
        OR (v_registration.status IN ('submitted', 'approved') AND p_decision = 'rejected' AND btrim(p_reason) <> ''),
        false
    ) THEN
        RAISE EXCEPTION 'Invalid review decision' USING ERRCODE = '22023';
    END IF;

    IF p_decision = 'approved' THEN
        -- The unique key serializes overlapping approvals, including different organizers.
        -- A conflict rolls back every claim and leaves the entry submitted with no decision.
        INSERT INTO trinity.active_player_claims (edition_id, edition_game_id, institution_id, student_key, registration_id)
            SELECT v_registration.edition_id, v_registration.edition_game_id, institution_id, student_key, registration_id
            FROM trinity.team_players WHERE registration_id = p_registration_id
            ORDER BY institution_id, student_key;
    END IF;

    INSERT INTO trinity.registration_decisions (registration_id, organizer_id, from_status, to_status, reason)
        VALUES (p_registration_id, p_organizer_id, v_registration.status, p_decision, p_reason);
    UPDATE trinity.registrations SET status = p_decision WHERE id = p_registration_id;
    IF p_decision = 'rejected' THEN
        DELETE FROM trinity.active_player_claims WHERE registration_id = p_registration_id;
    END IF;
END;
$$;

REVOKE EXECUTE ON FUNCTION trinity.submit_registration(uuid, jsonb) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION trinity.decide_registration(uuid, uuid, trinity.registration_status,
    trinity.registration_status, boolean, text) FROM PUBLIC;

COMMIT;
