const { pool } = require('../config/db');

// The area of a DEO-role account. District and block officials signed in through VSK SSO carry it on the
// users row (scope_district_cd / scope_block_cd, set at every sign-in). Older DEO accounts are matched to
// a mst_deo row by email or mobile, as before. Returns null when the account has no area.
const resolveDeoScope = async (user) => {
  if (!user) return null;

  if (user.scope_district_cd) {
    const districtCd = Number(user.scope_district_cd);
    const blockCd = user.scope_block_cd ? Number(user.scope_block_cd) : null;
    const names = await pool.query(
      `SELECT district_name, block_name FROM mst_schools WHERE district_cd = $1${blockCd ? ' AND block_cd = $2' : ''} LIMIT 1`,
      blockCd ? [districtCd, blockCd] : [districtCd]
    );
    return {
      district_cd: districtCd,
      district_name: names.rows[0]?.district_name || null,
      block_cd: blockCd,
      block_name: names.rows[0]?.block_name || null,
      deo_name: user.name,
      email: user.email,
      mobile: user.phone || null,
    };
  }

  let deo = null;
  if (user.email) deo = (await pool.query('SELECT * FROM mst_deo WHERE email = $1 LIMIT 1', [user.email])).rows[0] || null;
  if (!deo && user.phone) deo = (await pool.query('SELECT * FROM mst_deo WHERE mobile = $1 LIMIT 1', [user.phone])).rows[0] || null;
  return deo ? { ...deo, block_cd: null, block_name: null } : null;
};

// ` AND s.block_cd = 220101` for a block official, '' for a district one. The code is a Number from the
// database, so it is safe to write into the SQL text; that keeps every query's $1 = district as it was.
const blockSql = (deo, alias = 's') => (
  deo?.block_cd ? ` AND ${alias ? `${alias}.` : ''}block_cd = ${Number(deo.block_cd)}` : ''
);

module.exports = { resolveDeoScope, blockSql };
