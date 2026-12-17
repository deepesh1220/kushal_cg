const { pool } = require('../config/db');
const { getISTDate } = require('./timeUtils');

const percentage = (count, total) => (
  total > 0 ? Number(((Number(count) / Number(total)) * 100).toFixed(1)) : 0
);

const getVtDashboardSummary = async ({ role, vtpId, udiseCode, districtCd, blockCd }) => {
  const params = [];
  let scopeCondition = 'TRUE';

  if (role === 'vtp') {
    params.push(String(vtpId || '').trim());
    scopeCondition = `TRIM(COALESCE(v.vtp_id::text, '')) = TRIM($1::text)`;
  } else if (role === 'headmaster') {
    params.push(String(udiseCode || '').trim());
    scopeCondition = `CAST(v.udise_code AS TEXT) = TRIM($1::text)`;
  } else if (role === 'deo') {
    params.push(Number(districtCd));
    // blockCd is set for a block official (a Number from the database, safe in the SQL text).
    scopeCondition = `s.vtp = 1 AND s.district_cd = $1${blockCd ? ` AND s.block_cd = ${Number(blockCd)}` : ''}`;
  }

  params.push(getISTDate());
  const dateParam = `$${params.length}`;
  const result = await pool.query(`
    WITH scoped_staff AS (
      SELECT DISTINCT v.id
      FROM vt_staff_details v
      LEFT JOIN mst_schools s
        ON CAST(s.udise_sch_code AS TEXT) = CAST(v.udise_code AS TEXT)
      WHERE ${scopeCondition}
        ${role === 'vtp' ? '' : 'AND COALESCE(v.is_test, FALSE) = FALSE'}
    ), registered_staff AS (
      SELECT ss.id
      FROM scoped_staff ss
      WHERE EXISTS (SELECT 1 FROM users linked_user WHERE linked_user.vt_staff_id = ss.id)
    ), eligible_vts AS (
      SELECT DISTINCT ON (ss.id) ss.id AS vt_staff_id, u.id AS user_id
      FROM scoped_staff ss
      JOIN users u ON u.vt_staff_id = ss.id AND u.is_active = TRUE
      JOIN roles r ON r.id = u.role_id AND r.name = 'vocational_teacher'
      ORDER BY ss.id, u.id
    ), daily_status AS (
      SELECT ev.vt_staff_id, COALESCE((
        SELECT ar.status
        FROM attendance_records ar
        WHERE ar.user_id = ev.user_id AND ar.date = ${dateParam}::date
        ORDER BY ar.id DESC
        LIMIT 1
      ), 'absent') AS attendance_status
      FROM eligible_vts ev
    )
    SELECT
      (SELECT COUNT(*) FROM scoped_staff)::int AS total_vts,
      (SELECT COUNT(*) FROM registered_staff)::int AS registered_vts,
      (SELECT COUNT(*) FROM eligible_vts)::int AS attendance_eligible_vts,
      COUNT(*) FILTER (WHERE attendance_status IN ('present', 'late', 'half_day'))::int AS present,
      COUNT(*) FILTER (WHERE attendance_status NOT IN ('present', 'late', 'half_day', 'on_leave', 'od'))::int AS absent,
      COUNT(*) FILTER (WHERE attendance_status = 'od')::int AS on_duty,
      COUNT(*) FILTER (WHERE attendance_status = 'on_leave')::int AS on_leave
    FROM daily_status
  `, params);

  const row = result.rows[0] || {};
  const totalVts = Number(row.total_vts || 0);
  const registeredVts = Number(row.registered_vts || 0);
  const attendanceEligibleVts = Number(row.attendance_eligible_vts || 0);
  const summary = {
    as_of_date: getISTDate(),
    total_vts: totalVts,
    registered_vts: registeredVts,
    unregistered_vts: Math.max(0, totalVts - registeredVts),
    attendance_eligible_vts: attendanceEligibleVts,
    present: Number(row.present || 0),
    absent: Number(row.absent || 0),
    on_duty: Number(row.on_duty || 0),
    on_leave: Number(row.on_leave || 0),
  };

  summary.percentages = {
    registered: percentage(summary.registered_vts, totalVts),
    unregistered: percentage(summary.unregistered_vts, totalVts),
    present: percentage(summary.present, attendanceEligibleVts),
    absent: percentage(summary.absent, attendanceEligibleVts),
    on_duty: percentage(summary.on_duty, attendanceEligibleVts),
    on_leave: percentage(summary.on_leave, attendanceEligibleVts),
  };

  return summary;
};

module.exports = { getVtDashboardSummary };
