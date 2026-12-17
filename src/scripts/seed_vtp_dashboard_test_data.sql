-- Dedicated VTP dashboard test account and synthetic VT/school mappings.
-- VTP login password follows the existing login contract: its mobile number.
-- Synthetic records are marked is_test and excluded from global Admin/DEO totals.
BEGIN;

ALTER TABLE vtp
  ADD COLUMN IF NOT EXISTS is_test BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE vt_staff_details
  ADD COLUMN IF NOT EXISTS is_test BOOLEAN NOT NULL DEFAULT FALSE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM mst_vtp WHERE vtp_id = '99' AND vtp_name <> 'TEST ONLY - VTP Demo Organization') THEN
    RAISE EXCEPTION 'VTP ID 99 is already assigned. Choose another unused two-character VTP ID before seeding test data.';
  END IF;
  IF EXISTS (SELECT 1 FROM vtp WHERE (email = 'test.vtp@vtp.local' OR mobile = 9990000001) AND COALESCE(is_test, FALSE) = FALSE) THEN
    RAISE EXCEPTION 'The test VTP email or mobile is already assigned to a live account.';
  END IF;
  IF EXISTS (SELECT 1 FROM vtp WHERE vtp_id = '99' AND email <> 'test.vtp@vtp.local' AND COALESCE(is_test, FALSE) = FALSE) THEN
    RAISE EXCEPTION 'VTP ID 99 is already assigned to a live VTP account.';
  END IF;
  IF EXISTS (SELECT 1 FROM vt_staff_details WHERE vtp_id = '99' AND COALESCE(is_test, FALSE) = FALSE) THEN
    RAISE EXCEPTION 'VTP ID 99 already has live VT records. Choose another unused two-character VTP ID.';
  END IF;
  IF EXISTS (
    SELECT 1 FROM vt_staff_details
    WHERE teacher_code IN ('VT99999999901', 'VT99999999902', 'VT99999999903', 'VT99999999904')
      AND COALESCE(is_test, FALSE) = FALSE
  ) THEN
    RAISE EXCEPTION 'A test teacher code is already assigned to a live VT record.';
  END IF;
END $$;

INSERT INTO mst_vtp (vtp_id, vtp_name)
VALUES ('99', 'TEST ONLY - VTP Demo Organization')
ON CONFLICT (vtp_id) DO UPDATE
SET vtp_name = EXCLUDED.vtp_name;

INSERT INTO vtp (vc_name, vtp_name, mobile, email, vtp_id, status, is_test)
VALUES (
  'Test Coordinator',
  'TEST ONLY - VTP Demo Organization',
  9990000001,
  'test.vtp@vtp.local',
  '99',
  'active',
  TRUE
)
ON CONFLICT (email) DO UPDATE
SET vc_name = EXCLUDED.vc_name,
    vtp_name = EXCLUDED.vtp_name,
    mobile = EXCLUDED.mobile,
    vtp_id = EXCLUDED.vtp_id,
    status = EXCLUDED.status,
    is_test = TRUE,
    updated_at = NOW();

-- This table uses application-managed integer IDs; lock it while allocating IDs.
LOCK TABLE vt_staff_details IN EXCLUSIVE MODE;

WITH sample_rows(teacher_code, vt_name, vt_email, vt_mob, district_name, block_name,
                 school_name, udise_code, trade, remarks) AS (
  VALUES
    ('VT99999999901', 'Demo Teacher One', 'demo.vt1@vtp.local', 9990000101::bigint,
     'Demo District', 'Demo Block', 'TEST SCHOOL 1', 9900000001::bigint, 'IT-ITeS', 'TEST DATA - DO NOT USE'),
    ('VT99999999902', 'Demo Teacher Two', 'demo.vt2@vtp.local', 9990000102::bigint,
     'Demo District', 'Demo Block', 'TEST SCHOOL 2', 9900000002::bigint, 'Retail', 'TEST DATA - DO NOT USE'),
    ('VT99999999903', 'Demo Teacher Three', 'demo.vt3@vtp.local', 9990000103::bigint,
     'Demo District', 'Demo Block', 'TEST SCHOOL 3', 9900000003::bigint, 'IT-ITeS', 'TEST DATA - DO NOT USE'),
    ('VT99999999904', 'Demo Teacher Four', 'demo.vt4@vtp.local', 9990000104::bigint,
     'Demo District', 'Demo Block', 'TEST SCHOOL 4', 9900000004::bigint, 'Tourism', 'TEST DATA - DO NOT USE')
), allocated_rows AS (
  SELECT COALESCE((SELECT MAX(id) FROM vt_staff_details), 0)
           + ROW_NUMBER() OVER (ORDER BY teacher_code)::integer AS id,
         sample_rows.*
  FROM sample_rows
)
INSERT INTO vt_staff_details (
  id, teacher_code, vt_name, vt_email, vt_mob, district_name, block_name,
  school_name, udise_code, vtp_name, vtp_id, trade, remarks, is_active, is_test
)
SELECT id, teacher_code, vt_name, vt_email, vt_mob, district_name, block_name,
       school_name, udise_code, 'TEST ONLY - VTP Demo Organization', '99',
       trade, remarks, TRUE, TRUE
FROM allocated_rows
ON CONFLICT (teacher_code) DO UPDATE
SET vt_name = EXCLUDED.vt_name,
    vt_email = EXCLUDED.vt_email,
    vt_mob = EXCLUDED.vt_mob,
    district_name = EXCLUDED.district_name,
    block_name = EXCLUDED.block_name,
    school_name = EXCLUDED.school_name,
    udise_code = EXCLUDED.udise_code,
    vtp_name = EXCLUDED.vtp_name,
    vtp_id = EXCLUDED.vtp_id,
    trade = EXCLUDED.trade,
    remarks = EXCLUDED.remarks,
    is_active = TRUE,
    is_test = TRUE,
    updated_at = NOW();

COMMIT;

-- Login: test.vtp@vtp.local
-- Password: 9990000001
-- Select the Vocational Teacher Provider role on the login screen.
