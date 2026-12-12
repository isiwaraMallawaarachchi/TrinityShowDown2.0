export const trinityBankDetails = Object.freeze({
  'Account name': 'Rotaract Club of University of Moratuwa',
  'Account number': '307599',
  Bank: 'Bank of Ceylon',
  Branch: 'Katubedda',
});

export const trinityBankInstructions = Object.entries(trinityBankDetails)
  .map(([label, value]) => `${label}: ${value}`).join('\n');

export const townHallLevelPattern = '0*[1-9][0-9]*';
const townHallLevelRegex = new RegExp(`^${townHallLevelPattern}$`);

export function requiresTownHallLevel(gameId) {
  return gameId === 'clash-of-clans';
}

export function parseTownHallLevel(value) {
  if (typeof value !== 'string' || !townHallLevelRegex.test(value)) return null;
  return value.replace(/^0+/, '');
}

export const pubgOpenRegistrationProfile = 'pubg-open-v1';
export const pubgOpenTeamName = 'Open team';

export function isPubgOpenRegistration(gameId, profile) {
  return gameId === 'pubg-mobile' && profile === pubgOpenRegistrationProfile;
}

export function supportedRegistrationFields(gameId, fields) {
  return fields && typeof fields === 'object' && !Array.isArray(fields) &&
    (Object.keys(fields).length === 0 || (Object.keys(fields).length === 1 &&
      isPubgOpenRegistration(gameId, fields.registrationProfile)));
}

export const pubgOpenPrivacyNotice = Object.freeze({
  version: 'pubg-open-1',
  body: 'The Trinity Showdown organizers use your team and player details, university ID or NIC numbers and photos, addresses, leader photo, contact details and payment proof to verify identity, eligibility and payment, review entries and administer the tournament. Authorized organizers can access submissions. If your team is approved, its name, logo and game are displayed on the tournament website. Use the Contact section of the site for questions about your data.',
});
