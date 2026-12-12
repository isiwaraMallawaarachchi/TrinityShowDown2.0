-- Run as the database owner after deploying support for the PUBG open registration form.
BEGIN;

DO $$
DECLARE
    edition_game trinity.edition_games%ROWTYPE;
    current_form trinity.registration_forms%ROWTYPE;
    notice_id uuid;
    new_form_id uuid;
    notice_body constant text := 'The Trinity Showdown organizers use your team and player details, university ID or NIC numbers and photos, addresses, leader photo, contact details and payment proof to verify identity, eligibility and payment, review entries and administer the tournament. Authorized organizers can access submissions. If your team is approved, its name, logo and game are displayed on the tournament website. Use the Contact section of the site for questions about your data.';
    bank_details constant text := E'Account name: Rotaract Club of University of Moratuwa\nAccount number: 307599\nBank: Bank of Ceylon\nBranch: Katubedda';
BEGIN
    SELECT eg.* INTO edition_game FROM trinity.edition_games eg
    JOIN trinity.editions e ON e.id = eg.edition_id
    JOIN trinity.games g ON g.id = eg.game_id
    WHERE e.slug = 'trinity-showdown' AND g.slug = 'pubg-mobile'
    FOR UPDATE OF eg;
    IF edition_game.active_form_id IS NULL THEN
        RAISE EXCEPTION 'Configure the PUBG Mobile registration form before publishing the open form';
    END IF;
    SELECT * INTO STRICT current_form FROM trinity.registration_forms WHERE id = edition_game.active_form_id;
    IF current_form.field_definitions NOT IN ('{}'::jsonb, '{"registrationProfile":"pubg-open-v1"}'::jsonb) THEN
        RAISE EXCEPTION 'The PUBG Mobile form has unsupported custom fields';
    END IF;

    INSERT INTO trinity.privacy_notices(version, body) VALUES ('pubg-open-1', notice_body)
    ON CONFLICT (version) DO NOTHING;
    SELECT id INTO STRICT notice_id FROM trinity.privacy_notices
    WHERE version = 'pubg-open-1' AND body = notice_body;

    IF current_form.field_definitions = '{"registrationProfile":"pubg-open-v1"}'::jsonb
        AND current_form.privacy_notice_id = notice_id AND current_form.min_starters = 4
        AND current_form.max_starters = 4 AND current_form.min_substitutes = 0 AND current_form.max_substitutes = 2
        AND current_form.fee_lkr = 1000 AND current_form.bank_instructions = bank_details THEN
        RETURN;
    END IF;

    INSERT INTO trinity.registration_forms (
        edition_game_id, version, privacy_notice_id, rulebook_version, rulebook_key,
        fee_lkr, bank_instructions, min_starters, max_starters, min_substitutes, max_substitutes, field_definitions
    ) SELECT edition_game.id, max(version) + 1, notice_id, current_form.rulebook_version, current_form.rulebook_key,
        1000, bank_details, 4, 4, 0, 2, '{"registrationProfile":"pubg-open-v1"}'::jsonb
    FROM trinity.registration_forms WHERE edition_game_id = edition_game.id
    RETURNING id INTO new_form_id;

    UPDATE trinity.edition_games SET active_form_id = new_form_id WHERE id = edition_game.id;
END;
$$;

COMMIT;
