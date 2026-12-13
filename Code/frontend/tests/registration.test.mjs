import test from 'node:test';
import assert from 'node:assert/strict';
import { registrationStatusLabel, reviewRegistration, teamRules, playerSlots } from '../src/features/registration/registration.js';
import { pubgOpenRegistrationProfile, supportedRegistrationFields } from '../../shared/registration-rules.mjs';

test('registration notices follow the published deadline even when submissions are still accepted', () => {
  const closesAt = '2026-12-12T23:59:00+05:30';
  const cutoff = Date.parse(closesAt);
  assert.equal(registrationStatusLabel({ open: true, closesAt }, cutoff - 1), 'Registration is open.');
  for (const now of [cutoff, cutoff + 86400000, cutoff + 3 * 86400000]) {
    assert.equal(registrationStatusLabel({ open: true, closesAt }, now), 'Registration is closed.');
    assert.equal(registrationStatusLabel({ open: false, closesAt }, now), 'Registration is closed.');
  }
  assert.equal(registrationStatusLabel(undefined, cutoff), 'Registration is closed.');
});

test('each portal includes the leader in its starter count and offers optional substitutes', () => {
  for (const [id, starters, substitutes] of [['cod-mobile', 5, 1], ['pubg-mobile', 4, 2], ['mlbb', 5, 2], ['clash-of-clans', 5, 1]]) {
    const slots = playerSlots(teamRules[id]);
    assert.equal(slots.filter((slot) => !slot.optional).length, starters);
    assert.equal(slots.filter((slot) => slot.optional).length, substitutes);
    assert.deepEqual(slots.filter((slot) => slot.phone).map((slot) => slot.id), ['leader', 'player-2']);
    assert.equal(slots[0].leader, true);
  }
});

function entryWithStarters(slots) {
  const form = new FormData();
  form.set('teamName', 'Sample Team');
  form.set('university', 'Sample University');
  for (const slot of slots.filter((slot) => !slot.optional)) {
    form.set(slot.id + '.name', 'Sample ' + slot.label);
    form.set(slot.id + '.studentId', '000-' + slot.id);
    form.set(slot.id + '.gameName', 'Example-' + slot.id);
  }
  return form;
}

test('review counts attached files and excludes unused optional slots', () => {
  const slots = playerSlots(teamRules['pubg-mobile']);
  const form = entryWithStarters(slots);
  form.set('teamLogo', new File(['sample'], 'sample.png', { type: 'image/png' }));
  const result = reviewRegistration(form, slots);
  assert.equal(result.team, 'Sample Team');
  assert.equal(result.files, 1);
  assert.deepEqual(result.players.map((player) => player.id), ['leader', 'player-2', 'player-3', 'player-4']);
  assert.equal(Object.hasOwn(result.players[0], 'studentId'), false);
});

test('review rejects a starter and substitute with the same university ID', () => {
  const slots = playerSlots(teamRules.mlbb);
  const form = entryWithStarters(slots);
  form.set('sub-1.name', 'Sample Substitute');
  form.set('sub-1.studentId', ' 000-LEADER ');
  form.set('sub-1.gameName', 'Example-sub');
  const result = reviewRegistration(form, slots);
  assert.match(result.error, /Team leader and Substitute 1 have the same university ID/);
  assert.equal(result.fieldName, 'sub-1.studentId');
});

test('the PUBG open profile requires contacts for every starter and substitute without changing legacy slots', () => {
  const slots = playerSlots(teamRules['pubg-mobile'], { allPlayerContacts: true });
  assert.equal(slots.length, 6);
  assert.ok(slots.every(slot => slot.phone));
  for (const game of Object.keys(teamRules)) {
    assert.deepEqual(playerSlots(teamRules[game]).filter(slot => slot.phone).map(slot => slot.id), ['leader', 'player-2']);
    assert.equal(supportedRegistrationFields(game, {}), true);
    assert.equal(supportedRegistrationFields(game, { registrationProfile: pubgOpenRegistrationProfile }), game === 'pubg-mobile');
  }
  assert.equal(supportedRegistrationFields('pubg-mobile', { registrationProfile: 'unknown' }), false);
});

test('PUBG review shows an entered university or Open team for mixed and non-university teams', () => {
  const slots = playerSlots(teamRules['pubg-mobile'], { allPlayerContacts: true });
  const form = entryWithStarters(slots);
  const options = { gameId: 'pubg-mobile', registrationProfile: pubgOpenRegistrationProfile };
  form.set('openTeam', 'false');
  assert.equal(reviewRegistration(form, slots, options).university, 'Sample University');
  form.set('openTeam', 'true');
  assert.equal(reviewRegistration(form, slots, options).university, 'Open team');
  assert.equal(reviewRegistration(form, slots, options).openTeam, true);
  form.delete('openTeam');
  form.delete('university');
  assert.equal(reviewRegistration(form, slots, options).university, 'Open team');
  form.set('player-2.studentId', ' 000-LEADER ');
  assert.match(reviewRegistration(form, slots, options).error, /same university ID or NIC number/);
});
