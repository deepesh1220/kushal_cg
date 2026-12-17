const express = require('express');
const router = express.Router();
const {
  getPendingVts,
  getAllVts,
  approveVt,
  rejectVt,
  getVtByMobile,
  updateVtProfile,
  requestMobileUpdate,
} = require('../controllers/vtApprovalController');
const { authenticate, authorize, authorizeRole } = require('../middleware/authMiddleware');

// Public route — lookup VT details by mobile (used during registration)
// POST /api/vt/by-mobile  →  body: { mobile }
router.post('/by-mobile', getVtByMobile);

router.use(authenticate);
router.post('/mobile-update-request', authorize('attendance:create'), requestMobileUpdate);

// Headmaster & admin — view pending VTs for their school
router.get('/list', authorizeRole('headmaster'), authorize('vt:approve'), getPendingVts);

// Admin only — view all VTs with status filter (?status=pending|accepted|rejected)
router.get('/all', authorizeRole('admin', 'super_admin'), authorize('vt:approve'), getAllVts);

// Headmaster & admin — approve a VT
router.patch('/:userId/approve', authorizeRole('headmaster', 'admin', 'super_admin'), authorize('vt:approve'), approveVt);

// Headmaster & admin — reject a VT
router.patch('/:userId/reject', authorizeRole('headmaster', 'admin', 'super_admin'), authorize('vt:approve'), rejectVt);

// VT — update own profile on vt_staff_details (VT only)
router.patch('/update-profile', authorize('attendance:create'), updateVtProfile);

module.exports = router;
