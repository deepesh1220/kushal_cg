const express = require('express');
const router  = express.Router();
const adminController = require('../controllers/adminController');
const { authenticate, authorize, authorizeRole } = require('../middleware/authMiddleware');
const vtLocationUpdateController = require('../controllers/vtLocationUpdateController');
const schoolSyncController = require('../controllers/schoolSyncController');

// All routes require a valid token
router.use(authenticate);

// ── Admin routes go here ───────────────────────────────────────────────────────
router.get('/dashboard-counts', authorize('users:view'), adminController.getDashboardCounts);
router.get('/vt-registration-approvals/summary', authorize('users:view'), adminController.getVtRegistrationApprovalSummaryAdmin);
router.get('/vt-registration-approvals', authorize('users:view'), adminController.getVtRegistrationApprovalListAdmin);
router.get('/attendance-status', authorize('users:view'), adminController.getAttendanceStatus);
router.get('/attendance-status/vts', authorize('users:view'), adminController.getAttendanceStatusVts);
router.get('/attendance-status/district-summary', authorize('users:view'), adminController.getAttendanceDistrictSummary);
router.get('/attendance-status/daily', authorize('users:view'), adminController.getDailyAttendanceCheckInOut);
router.get('/trades', authorize('users:view'), adminController.getTrades);
router.get('/get-count', authorize('users:view'), adminController.getCount);
router.get('/attendance-tracking', authorize('users:view'), adminController.getAttendanceTracking);
router.get('/schools', authorize('users:view'), adminController.getSchools);
// School list and locations come from the VSK attendance system (services/schoolSync.js)
router.post('/schools/sync', authorizeRole('admin', 'super_admin'), schoolSyncController.syncSchools);
router.get('/schools/sync/runs', authorizeRole('admin', 'super_admin'), schoolSyncController.getSyncRuns);
router.get('/schools/:udiseCode/location', authorize('users:view'), adminController.getSchoolLocationByUdise);
router.patch('/schools/:udiseCode/location', authorize('users:update'), adminController.updateSchoolLocationByUdise);
router.get('/vtp', authorize('users:view'), adminController.getVtpList);
router.get('/vtp-options', authorize('users:view'), adminController.getVtpOptions);
router.post('/vtp', authorize('users:create'), adminController.createVtp);
router.put('/vtp/:id', authorize('users:update'), adminController.updateVtp);
router.delete('/vtp/:id', authorize('users:delete'), adminController.deleteVtp);
router.get('/deos', authorize('users:view'), adminController.getDeoList);
router.put('/deos/:id', authorize('users:update'), adminController.updateDeo);
router.get('/vt-updation-requests', authorizeRole('admin'), authorize('users:view'), vtLocationUpdateController.listRequests);
router.patch('/vt-updation-requests/:requestId', authorizeRole('admin'), authorize('users:update'), vtLocationUpdateController.reviewRequest);

module.exports = router;
