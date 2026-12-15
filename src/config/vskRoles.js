// VSK attendance system (the SSO identity provider) role -> this portal's role
// and area. The IdP names roles stateAdmin, districtProgrammer, BEO ...; the
// portal only has super_admin / admin / deo / headmaster, so the rest map onto
// those, narrowed by the account's own scope (district_cd 4 digits, block_cd
// 6 digits) which the IdP returns as scope_type / scope_value.
//
//   Developer                              -> super_admin (state)
//   stateAdmin, stateProgrammer            -> admin       (state)
//   districtAdmin, districtProgrammer, DEO -> deo         (one district)
//   blockAdmin, BEO                        -> deo         (one block, read-only approvals)
//   headMaster (a teacher account)         -> headmaster  (one school, via the headmasters table)
//
// Anything else (Secretary, DMC, DDO, cluster roles, teachers, custom roles)
// is refused: the portal has no screen for them.

const VSK_ROLES = {
  developer: { local: 'super_admin', tier: 'state' },
  stateadmin: { local: 'admin', tier: 'state' },
  stateprogrammer: { local: 'admin', tier: 'state' },
  districtadmin: { local: 'deo', tier: 'district' },
  districtprogrammer: { local: 'deo', tier: 'district' },
  deo: { local: 'deo', tier: 'district' },
  blockadmin: { local: 'deo', tier: 'block' },
  beo: { local: 'deo', tier: 'block' },
  headmaster: { local: 'headmaster', tier: 'school' },
  // Names the portal accepted before this map existed.
  admin: { local: 'admin', tier: 'state' },
  superadmin: { local: 'super_admin', tier: 'state' },
  principal: { local: 'headmaster', tier: 'school' },
  districteducationofficer: { local: 'deo', tier: 'district' },
};

// 'stateAdmin', 'state_admin', 'State Admin' and 'state-admin' are one role.
const normalizeVskRole = (value) => String(value || '').trim().toLowerCase().replace(/[\s_-]+/g, '');

const vskRoleRule = (value) => VSK_ROLES[normalizeVskRole(value)] || null;

module.exports = { VSK_ROLES, normalizeVskRole, vskRoleRule };
