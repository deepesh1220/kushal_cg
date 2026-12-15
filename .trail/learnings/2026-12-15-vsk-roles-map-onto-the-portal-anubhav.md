---
title: "VSK roles map onto the portal's four roles, and the area comes from the IdP scope, not from an email"
author: Anubhav-codes
date: 2026-12-15
branch: anubhav
cost: { minutes: 84, tokens: 1236171 }
id: l-e547bd88
scope: repo
status: active
src: agent
touches:
  - src/config/vskRoles.js
  - src/models/User.js
  - src/services/schoolSync.js
---

## Decided
2026-12-15: every VSK role that signs in to the portal is mapped in one place; the account's own VSK role decides the portal role and the role picked on the login form is only a hint. Developer -> super_admin, stateAdmin/stateProgrammer -> admin, districtAdmin/districtProgrammer/DEO -> deo (one district), blockAdmin/BEO -> deo narrowed to one block, headMaster -> headmaster. Secretary, DMC, DDO, cluster roles, teachers and custom roles are refused.
Block officials are the deo role with scope_block_cd set: they see only their block everywhere the DEO sees a district, and cannot approve at the DEO layer (read only, my choice; relax noBlockApprovals in reportRoutes.js if they should approve).
The vtp_portal client had never been registered in the attendance sso_clients table, so every sign-in was refused with "Unknown or inactive client_id" whatever the role.
2026-12-15: mst_schools is refreshed nightly (02:30 IST), by `npm run sync:schools`, or by POST /api/admin/schools/sync from the attendance API GET /api/admin/vtp-sync/schools. A school's location is its head master's registered location, else a teacher's (the attendance system's own registration rule, findSchoolLocationFromColleague). A school with no location there keeps the one it has here, and 0,0 is never taken as a location.
Names and area codes follow the attendance system; vtp and the timing columns are the portal's own and are never touched; schools new to the portal are added with vtp = 0 (every portal screen lists vtp = 1 only); schools the attendance system no longer lists are left alone. All pages in one transaction, so a failed run changes nothing.
The portal signs in to attendance as a state-level service account (VSK_SYNC_USERNAME / VSK_SYNC_PASSWORD, stateProgrammer is enough) rather than a static API key, so account deactivation, rate limits and Access Control apply.
2026-12-15: migration 130 registers the web SSO client vtp_portal (kushal_cg / kushal_chhattisgarh, served at /vtp/) with production return URLs; local and staging URLs are set by SQL as its header says. GET /api/admin/vtp-sync/schools (Developer, stateAdmin, stateProgrammer only) pages the active schools with their registration location (head master first, else the first registered active staff member), for the portal's nightly school sync.
In the code: migrations/130_sso_client_vtp_portal.sql, src/controllers/vtpSync.controller.js, src/routes/vtpSync.routes.js.

## Tried and ruled out
Linking a district official to mst_deo by email or mobile (the old way): the attendance IdP returns no email or phone for dashboard accounts, only scope_type and scope_value (district_cd 4 digits, block_cd 6 digits), so no DEO ever matched.

## Watch out
A browser never started the silent sign-in (beginVskSsoLogin had no caller), so someone already signed in to the attendance dashboard still got a password form; the frontend now tries once per tab session and shows the form with no message on login_required.
In the code: src/config/vskRoles.js, src/utils/deoScope.js (resolveDeoScope, blockSql), authController.js resolveSsoIdentity / resolveDeoSsoUser, users.scope_district_cd / scope_block_cd; attendance migration 130_sso_client_vtp_portal.sql (local and staging return URLs are set by SQL, see its header).
The manual location edits (PATCH /api/admin/schools/:udise/location and the head master's update-coordinates) still exist and are overwritten at the next sync whenever the attendance system has a location for that school.
mst_schools is an imported table not created by initDB: the sync reads column types from information_schema, skips a code the column cannot hold (a 10-digit cluster code in an int column), and was only run against a scratch copy; an unknown NOT NULL column on the real table would fail the run (logged in school_sync_runs, nothing changed).
In the code: src/services/schoolSync.js, school_sync_runs table; attendance src/controllers/vtpSync.controller.js.
The login limiter is 15 attempts per 5 minutes per IP, so a test script signing in more than that gets 429 as an empty token; clear the rl:* keys in Redis.
