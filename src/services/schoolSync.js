// School list + school location come from the VSK attendance system (the same system that signs people in).
// Nothing is typed here any more: this refreshes mst_schools from the attendance API
// GET /api/admin/vtp-sync/schools (attendance src/controllers/vtpSync.controller.js).
//
//  - A school's location is its head master's registered location; with no head master, any teacher's
//    (decided on the attendance side, same rule as its registration geofence). A school the attendance
//    system has no location for keeps what it has here.
//  - Names and area codes are the attendance system's. `vtp` and the school timing columns are this
//    portal's own and are never touched; a school new to the portal is added with vtp = 0.
//  - A school the attendance system no longer lists (closed / merged) is left alone, not deleted.
//
// Signs in to the attendance system as a state-level service account (VSK_SYNC_USERNAME / VSK_SYNC_PASSWORD,
// role stateProgrammer is enough) through the normal login for client VSK_SSO_CLIENT_ID.
const axios = require('axios');
const { pool } = require('../config/db');

const PAGE_SIZE = 2000;
const LOCK_ID = 47204813; // one run at a time across processes

const config = () => ({
  apiUrl: String(process.env.VSK_SSO_API_URL || '').trim().replace(/\/+$/, ''),
  clientId: String(process.env.VSK_SSO_CLIENT_ID || '').trim(),
  username: String(process.env.VSK_SYNC_USERNAME || '').trim(),
  password: String(process.env.VSK_SYNC_PASSWORD || ''),
});

const isConfigured = () => {
  const c = config();
  return Boolean(c.apiUrl && c.clientId && c.username && c.password);
};

const syncError = (message, code) => Object.assign(new Error(message), { code });

async function signIn({ apiUrl, clientId, username, password }) {
  try {
    const res = await axios.post(`${apiUrl}/auth/login`, { username, password, client_id: clientId }, { timeout: 15000 });
    if (!res.data?.token) throw syncError('The VSK sign-in gave no token.', 'SYNC_NO_TOKEN');
    return res.data.token;
  } catch (error) {
    if (error.code === 'SYNC_NO_TOKEN') throw error;
    const detail = error.response?.data?.error || error.message;
    throw syncError(`Could not sign in to the VSK attendance system: ${detail}`, 'SYNC_LOGIN_FAILED');
  }
}

async function* fetchPages({ apiUrl }, token) {
  let after = '0';
  for (;;) {
    let page;
    try {
      page = (await axios.get(`${apiUrl}/admin/vtp-sync/schools`, {
        params: { after, limit: PAGE_SIZE },
        headers: { Authorization: `Bearer ${token}` },
        timeout: 60000,
      })).data;
    } catch (error) {
      const detail = error.response?.data?.error || error.message;
      throw syncError(`Could not read the school list from the VSK attendance system: ${detail}`, 'SYNC_FETCH_FAILED');
    }
    if (page.schools?.length) yield page.schools;
    if (!page.next_after) return;
    after = page.next_after;
  }
}

// mst_schools is an imported table: take each column's own type so a code kept as int or as text both work.
async function columnTypes(db) {
  const r = await db.query(
    `SELECT column_name, data_type FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = 'mst_schools'
       AND column_name IN ('udise_sch_code','school_name','district_cd','district_name','block_cd','block_name','cluster_cd','cluster_name','latitude','longitude','vtp')`
  );
  const types = Object.fromEntries(r.rows.map((x) => [x.column_name, x.data_type]));
  // Some imports leave `id` required with no default: a new school then has to be numbered here.
  types.numberId = (await db.query(
    `SELECT 1 FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = 'mst_schools' AND column_name = 'id'
       AND is_nullable = 'NO' AND column_default IS NULL AND is_identity = 'NO'`
  )).rows.length > 0;
  return types;
}

// A code the column cannot hold (a 10-digit cluster code in an int column) is left out, so the school keeps its own
// instead of the whole run failing.
const INT_LIMITS = { smallint: 32767, integer: 2147483647 };
const fitCode = (type, value) => {
  if (value == null || value === '') return null;
  const limit = INT_LIMITS[type];
  if (!limit) return String(value);
  const n = Number(value);
  return Number.isInteger(n) && Math.abs(n) <= limit ? String(n) : null;
};

// One page, one transaction: update the schools already here, add the ones that are not.
async function applyPage(db, types, schools) {
  const col = (name) => (types[name] ? name : null);
  const cast = (name, arg) => `${arg}::${types[name] === 'character varying' ? 'text' : types[name]}`;
  const has = (name) => Boolean(types[name]);

  const arrays = {
    udise: schools.map((s) => s.udise_code),
    name: schools.map((s) => s.school_name),
    dcd: schools.map((s) => fitCode(types.district_cd, s.district_cd)), dnm: schools.map((s) => s.district_name),
    bcd: schools.map((s) => fitCode(types.block_cd, s.block_cd)), bnm: schools.map((s) => s.block_name),
    ccd: schools.map((s) => fitCode(types.cluster_cd, s.cluster_cd)), cnm: schools.map((s) => s.cluster_name),
    lat: schools.map((s) => s.latitude), lon: schools.map((s) => s.longitude),
  };
  // text[] in, then cast per column; numeric arrays arrive as double precision[]
  const feed = `
    SELECT ${cast('udise_sch_code', 'u.udise')} AS udise_sch_code, u.name AS school_name,
           ${has('district_cd') ? `${cast('district_cd', 'u.dcd')} AS district_cd,` : ''} u.dnm AS district_name,
           ${has('block_cd') ? `${cast('block_cd', 'u.bcd')} AS block_cd,` : ''} u.bnm AS block_name,
           ${has('cluster_cd') ? `${cast('cluster_cd', 'u.ccd')} AS cluster_cd,` : ''} u.cnm AS cluster_name,
           u.lat AS latitude, u.lon AS longitude
    FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::float8[], $10::float8[])
         AS u(udise, name, dcd, dnm, bcd, bnm, ccd, cnm, lat, lon)`;
  const params = [arrays.udise, arrays.name, arrays.dcd, arrays.dnm, arrays.bcd, arrays.bnm, arrays.ccd, arrays.cnm, arrays.lat, arrays.lon];

  // anything the attendance system has no value for (or one that does not fit) keeps what the school has here
  const sets = ['school_name', 'district_cd', 'district_name', 'block_cd', 'block_name', 'cluster_cd', 'cluster_name', 'latitude', 'longitude']
    .filter(has).map((c) => `${c} = COALESCE(f.${c}, m.${c})`);

  const updated = await db.query(
    `WITH f AS (${feed})
     UPDATE mst_schools m SET ${sets.join(', ')}
     FROM f WHERE m.udise_sch_code = f.udise_sch_code
     RETURNING 1`,
    params
  );

  const insertCols = ['udise_sch_code', col('school_name'), has('district_cd') && 'district_cd', col('district_name'),
    has('block_cd') && 'block_cd', col('block_name'), has('cluster_cd') && 'cluster_cd', col('cluster_name'),
    has('latitude') && 'latitude', has('longitude') && 'longitude'].filter(Boolean);
  // max+1 is safe: only the sync adds schools, one run at a time (advisory lock).
  const idCol = types.numberId ? 'id, ' : '';
  const idVal = types.numberId ? '(SELECT COALESCE(MAX(id::text::numeric), 0) FROM mst_schools) + row_number() OVER (), ' : '';
  const inserted = await db.query(
    `WITH f AS (${feed})
     INSERT INTO mst_schools (${idCol}${insertCols.join(', ')}${has('vtp') ? ', vtp' : ''})
     SELECT ${idVal}${insertCols.map((c) => `f.${c}`).join(', ')}${has('vtp') ? ', 0' : ''}
     FROM f WHERE NOT EXISTS (SELECT 1 FROM mst_schools m WHERE m.udise_sch_code = f.udise_sch_code)
     RETURNING 1`,
    params
  );
  return { updated: updated.rowCount, inserted: inserted.rowCount };
}

// Runs one sync. Returns the run summary; throws only before anything was written.
async function runSchoolSync({ trigger = 'manual', startedBy = null } = {}) {
  if (!isConfigured()) {
    throw syncError('School sync is not set up: VSK_SSO_API_URL, VSK_SSO_CLIENT_ID, VSK_SYNC_USERNAME and VSK_SYNC_PASSWORD are required.', 'SYNC_NOT_CONFIGURED');
  }
  const cfg = config();
  const lock = await pool.connect();
  try {
    if (!(await lock.query('SELECT pg_try_advisory_lock($1) AS ok', [LOCK_ID])).rows[0].ok) {
      throw syncError('A school sync is already running.', 'SYNC_ALREADY_RUNNING');
    }
    const run = (await pool.query(
      `INSERT INTO school_sync_runs (trigger, started_by) VALUES ($1, $2) RETURNING id`, [trigger, startedBy]
    )).rows[0];
    const summary = { fetched: 0, updated: 0, inserted: 0, with_location: 0, from_hos: 0, from_teacher: 0 };
    try {
      const token = await signIn(cfg);
      const types = await columnTypes(pool);
      if (!types.udise_sch_code) throw syncError('mst_schools has no udise_sch_code column.', 'SYNC_BAD_TABLE');
      const db = await pool.connect();
      try {
        await db.query('BEGIN'); // all pages or none: a failed fetch half way never leaves a half-refreshed master
        for await (const schools of fetchPages(cfg, token)) {
          const valid = schools.filter((s) => /^\d+$/.test(String(s.udise_code)));
          const result = await applyPage(db, types, valid);
          summary.fetched += valid.length;
          summary.updated += result.updated;
          summary.inserted += result.inserted;
          for (const s of valid) {
            if (s.latitude != null && s.longitude != null) {
              summary.with_location += 1;
              if (s.location_source === 'hos') summary.from_hos += 1; else summary.from_teacher += 1;
            }
          }
        }
        if (summary.fetched === 0) throw syncError('The attendance system returned no schools; nothing was changed.', 'SYNC_EMPTY');
        await db.query('COMMIT');
      } catch (error) {
        await db.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        db.release();
      }
      await pool.query(
        `UPDATE school_sync_runs SET finished_at = NOW(), status = 'ok', fetched = $2, updated = $3, inserted = $4, with_location = $5 WHERE id = $1`,
        [run.id, summary.fetched, summary.updated, summary.inserted, summary.with_location]
      );
      return { id: run.id, status: 'ok', ...summary };
    } catch (error) {
      await pool.query(`UPDATE school_sync_runs SET finished_at = NOW(), status = 'failed', error = $2 WHERE id = $1`, [run.id, error.message]);
      throw error;
    }
  } finally {
    await lock.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]).catch(() => {});
    lock.release();
  }
}

const listRuns = async (limit = 10) => (await pool.query(
  `SELECT id, trigger, status, started_at, finished_at, fetched, updated, inserted, with_location, error
   FROM school_sync_runs ORDER BY id DESC LIMIT $1`, [limit]
)).rows;

module.exports = { applyPage, columnTypes, runSchoolSync, listRuns, isConfigured };
