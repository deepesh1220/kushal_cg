const { pool } = require('../config/db');

const parseLocationCode = (value) => {
  const raw = String(value ?? '').trim();
  if (!raw) return { value: null };
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) return { error: 'Location codes must be positive integers.' };
  return { value: parsed };
};

const parseApprovalFilters = (query = {}) => {
  const district = parseLocationCode(query.district_cd);
  const block = parseLocationCode(query.block_cd);
  if (district.error || block.error) return { error: district.error || block.error };
  if (block.value && !district.value) return { error: 'district_cd is required when block_cd is provided.' };
  return { districtCd: district.value, blockCd: block.value };
};

const validateApprovalLocation = async (districtCd, blockCd) => {
  if (!districtCd) return null;
  const result = await pool.query(`
    SELECT d.district_cd, b.block_cd
    FROM mst_district d
    LEFT JOIN mst_block b ON b.district_cd = d.district_cd AND b.block_cd = $2
    WHERE d.district_cd = $1
    LIMIT 1
  `, [districtCd, blockCd]);
  if (!result.rowCount) return 'Selected district was not found.';
  if (blockCd && !result.rows[0].block_cd) return 'Selected block does not belong to the selected district.';
  return null;
};

const getVtRegistrationApprovalSummary = async ({ districtCd = null, blockCd = null } = {}) => {
  const params = [];
  const conditions = ["r.name = 'vocational_teacher'", 'u.vt_staff_id IS NOT NULL'];
  if (districtCd) {
    params.push(districtCd);
    conditions.push(`s.district_cd = $${params.length}`);
  }
  if (blockCd) {
    params.push(blockCd);
    conditions.push(`s.block_cd = $${params.length}`);
  }

  const result = await pool.query(`
    WITH registered_vts AS (
      SELECT DISTINCT ON (u.id)
        u.id,
        COALESCE(u.vt_approval_status, 'pending') AS principal_approval_status,
        COALESCE(u.vtp_approval_status, 'pending') AS vtp_approval_status
      FROM users u
      JOIN roles r ON r.id = u.role_id
      JOIN vt_staff_details v ON v.id = u.vt_staff_id
      LEFT JOIN mst_schools s
        ON TRIM(CAST(s.udise_sch_code AS TEXT)) = TRIM(CAST(v.udise_code AS TEXT))
      WHERE ${conditions.join(' AND ')}
      ORDER BY u.id
    )
    SELECT
      COUNT(*)::int AS total_registered,
      COUNT(*) FILTER (
        WHERE principal_approval_status = 'accepted' AND vtp_approval_status = 'accepted'
      )::int AS approved_for_login,
      COUNT(*) FILTER (
        WHERE principal_approval_status <> 'accepted' OR vtp_approval_status <> 'accepted'
      )::int AS approvals_remaining
    FROM registered_vts
  `, params);
  return result.rows[0] || { total_registered: 0, approved_for_login: 0, approvals_remaining: 0 };
};

const getVtRegistrationApprovalList = async ({ districtCd = null, blockCd = null, page = 1, limit = 10 } = {}) => {
  const safePage = Math.max(1, Number.parseInt(page, 10) || 1);
  const safeLimit = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 10));
  const offset = (safePage - 1) * safeLimit;
  const params = [];
  const conditions = [
    "r.name = 'vocational_teacher'",
    'u.vt_staff_id IS NOT NULL',
    "(COALESCE(u.vt_approval_status, 'pending') <> 'accepted' OR COALESCE(u.vtp_approval_status, 'pending') <> 'accepted')",
  ];
  if (districtCd) {
    params.push(districtCd);
    conditions.push(`s.district_cd = $${params.length}`);
  }
  if (blockCd) {
    params.push(blockCd);
    conditions.push(`s.block_cd = $${params.length}`);
  }

  const whereClause = conditions.join(' AND ');
  const countResult = await pool.query(`
    SELECT COUNT(DISTINCT u.id)::int AS total
    FROM users u
    JOIN roles r ON r.id = u.role_id
    JOIN vt_staff_details v ON v.id = u.vt_staff_id
    LEFT JOIN mst_schools s
      ON TRIM(CAST(s.udise_sch_code AS TEXT)) = TRIM(CAST(v.udise_code AS TEXT))
    WHERE ${whereClause}
  `, params);
  const total = Number(countResult.rows[0]?.total || 0);
  const dataParams = [...params, safeLimit, offset];
  const result = await pool.query(`
    SELECT DISTINCT ON (u.id)
      u.id AS user_id,
      v.id AS vt_staff_id,
      v.vt_name,
      v.teacher_code,
      v.udise_code,
      COALESCE(NULLIF(TRIM(s.school_name), ''), v.school_name) AS school_name,
      s.district_cd,
      s.district_name,
      s.block_cd,
      s.block_name,
      COALESCE(u.vt_approval_status, 'pending') AS principal_approval_status,
      COALESCE(u.vtp_approval_status, 'pending') AS vtp_approval_status
    FROM users u
    JOIN roles r ON r.id = u.role_id
    JOIN vt_staff_details v ON v.id = u.vt_staff_id
    LEFT JOIN mst_schools s
      ON TRIM(CAST(s.udise_sch_code AS TEXT)) = TRIM(CAST(v.udise_code AS TEXT))
    WHERE ${whereClause}
    ORDER BY u.id, LOWER(v.vt_name), v.id
    LIMIT $${dataParams.length - 1} OFFSET $${dataParams.length}
  `, dataParams);

  return {
    data: result.rows,
    pagination: {
      totalItems: total,
      totalPages: Math.max(1, Math.ceil(total / safeLimit)),
      currentPage: safePage,
      limit: safeLimit,
    },
  };
};

module.exports = {
  parseApprovalFilters,
  validateApprovalLocation,
  getVtRegistrationApprovalSummary,
  getVtRegistrationApprovalList,
};
