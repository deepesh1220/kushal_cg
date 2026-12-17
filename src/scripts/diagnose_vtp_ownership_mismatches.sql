-- Read-only audit for VT ownership records that could be listed under one
-- VTP account but fail or be incorrectly scoped during approval.
-- Expected owner key: vt_staff_details.vtp_id (VT master) -> mst_vtp.vtp_id.

SELECT
  u.id AS user_id,
  u.name AS vt_name,
  v.id AS vt_staff_id,
  v.teacher_code,
  u.vtp_id AS user_vtp_id,
  v.vtp_id AS vt_master_vtp_id,
  v.vtp_name AS vt_master_vtp_name,
  m.vtp_id AS mapped_vtp_id,
  m.vtp_name AS mapped_vtp_name,
  vp.vtp_account_names
FROM users u
JOIN roles r ON r.id = u.role_id AND r.name = 'vocational_teacher'
JOIN vt_staff_details v ON v.id = u.vt_staff_id
LEFT JOIN mst_vtp m
  ON TRIM(m.vtp_id::text) = TRIM(v.vtp_id::text)
LEFT JOIN LATERAL (
  SELECT STRING_AGG(DISTINCT p.vtp_name, ', ' ORDER BY p.vtp_name) AS vtp_account_names
  FROM vtp p
  WHERE TRIM(p.vtp_id::text) = TRIM(v.vtp_id::text)
) vp ON TRUE
WHERE NULLIF(TRIM(v.vtp_id::text), '') IS NULL
   OR m.vtp_id IS NULL
   OR NULLIF(TRIM(u.vtp_id::text), '') IS DISTINCT FROM NULLIF(TRIM(v.vtp_id::text), '')
   OR LOWER(TRIM(COALESCE(v.vtp_name, ''))) IS DISTINCT FROM LOWER(TRIM(COALESCE(m.vtp_name, '')))
   OR NOT EXISTS (
     SELECT 1 FROM vtp p
     WHERE TRIM(p.vtp_id::text) = TRIM(v.vtp_id::text)
       AND LOWER(TRIM(p.vtp_name)) = LOWER(TRIM(v.vtp_name))
   )
ORDER BY v.vtp_id NULLS FIRST, v.teacher_code;
