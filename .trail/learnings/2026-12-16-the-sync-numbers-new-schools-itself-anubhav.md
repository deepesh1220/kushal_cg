---
title: The sync numbers new schools itself because the school table id has no default
author: Anubhav-codes
date: 2026-12-16
branch: anubhav
cost: { minutes: 1, tokens: 86387 }
id: l-f0885079
scope: repo
status: active
src: agent
touches:
  - src/services/schoolSync.js
---

## Decided
The server school table has a required id with no default, so the school sync numbers new schools itself (max id + 1) rather than altering the imported table.

## Watch out
Safe only while the sync is the sole thing adding schools. In the code: src/services/schoolSync.js, columnTypes and applyPage.
