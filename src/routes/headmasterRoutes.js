const { Router } = require('express');
const {
  getHeadmaster,
  createHeadmaster,
  updateHeadmaster,
  deleteHeadmaster,
  getByDistrict,
  getByBlock,
  getSchoolLeaves,
  approveLeaveCancellationByHm,
  getSchoolDetails,
  updateSchoolLatLong,
  getVtList,
  markVtAttendance, 
  updateVtAttendance,
  getDashboardCounts,
} = require('../controllers/headmasterController');
const { authenticate, authorize, authorizeRole } = require('../middleware/authMiddleware');
const { createAttendanceStatusHandlers, markCurrentDayAbsent } = require('../controllers/attendanceStatusController');
const headmasterAttendance = createAttendanceStatusHandlers('headmaster');

const router = Router();
router.get('/dashboard-counts', authenticate, authorize('attendance:create_others'), getDashboardCounts);
router.get('/attendance-status', authenticate, authorize('attendance:create_others'), headmasterAttendance.getStatus);
router.get('/attendance-status/vts', authenticate, authorize('attendance:create_others'), headmasterAttendance.getVts);
router.patch('/attendance-status/vts/:userId/mark-absent', authenticate, authorize('attendance:create_others'), markCurrentDayAbsent);

// ── District / Block lookup (defined BEFORE /:teacher_code to avoid param clash) ─
router.get('/district/:district_id', /* authenticate, */ getByDistrict);
router.get('/block/:block_id',       /* authenticate, */ getByBlock);
router.post('/school',    /* authenticate, */ getSchoolDetails);

// ── School leave requests (headmaster scope) ──────────────────────────────────
// GET /api/headmaster/leaves
// Must be defined BEFORE /:teacher_code to prevent Express treating 'leaves' as a param
router.get('/leaves', authenticate, authorize('leave:view_all'), getSchoolLeaves);
router.patch('/leave-cancellation/:cancellationRequestId/approve', authenticate, authorize('leave:approve'), approveLeaveCancellationByHm);
router.post('/vt-list', authenticate, authorizeRole('headmaster'), getVtList);
router.post('/mark-vt-attendance', authenticate, authorize('attendance:create_others'), markVtAttendance);
router.put('/update-vt-attendance/:id', authenticate, authorize('attendance:create_others'), updateVtAttendance);

// ── CRUD ──────────────────────────────────────────────────────────────────────
router.all('/school-time', (_req, res) => {
  res.status(404).json({ status: 'error', message: 'School timing configuration is unavailable.' });
});
router.get('/:teacher_code',    /* authenticate, */ getHeadmaster);
router.post('/',                /* authenticate, */ createHeadmaster);
router.patch('/update-lat-long', updateSchoolLatLong);
router.patch('/:teacher_code',  /* authenticate, */ updateHeadmaster);
router.delete('/:teacher_code', /* authenticate, */ deleteHeadmaster);

module.exports = router;
