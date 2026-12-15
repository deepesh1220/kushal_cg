const { runSchoolSync, listRuns } = require('../services/schoolSync');

const STATUS_BY_CODE = { SYNC_NOT_CONFIGURED: 503, SYNC_ALREADY_RUNNING: 409, SYNC_LOGIN_FAILED: 502, SYNC_FETCH_FAILED: 502, SYNC_EMPTY: 502 };

// POST /api/admin/schools/sync — refresh the school list and school locations from the VSK attendance system now.
const syncSchools = async (req, res) => {
  try {
    const result = await runSchoolSync({ trigger: 'manual', startedBy: req.user.id });
    return res.status(200).json({ status: true, message: 'Schools refreshed from the VSK attendance system.', data: result });
  } catch (error) {
    const httpStatus = STATUS_BY_CODE[error.code] || 500;
    if (httpStatus === 500) console.error('syncSchools error:', error.message);
    return res.status(httpStatus).json({ status: false, code: error.code, message: httpStatus === 500 ? 'Server error refreshing schools.' : error.message });
  }
};

// GET /api/admin/schools/sync/runs — the last runs, newest first.
const getSyncRuns = async (req, res) => {
  try {
    return res.status(200).json({ status: true, data: await listRuns(20) });
  } catch (error) {
    console.error('getSyncRuns error:', error.message);
    return res.status(500).json({ status: false, message: 'Server error fetching sync runs.' });
  }
};

module.exports = { syncSchools, getSyncRuns };
