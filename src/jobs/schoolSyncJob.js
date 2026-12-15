const cron = require('node-cron');
const { runSchoolSync, isConfigured } = require('../services/schoolSync');

// Nightly refresh of the school list and school locations from the VSK attendance system.
// Off when the service account is not set (VSK_SYNC_USERNAME / VSK_SYNC_PASSWORD) or SCHOOL_SYNC_ENABLED=false.
const initSchoolSyncCronJob = () => {
  if (String(process.env.SCHOOL_SYNC_ENABLED).toLowerCase() === 'false' || !isConfigured()) {
    console.log('[SchoolSync] Disabled (not configured or switched off).');
    return null;
  }
  const job = cron.schedule('30 2 * * *', () => runSchoolSync({ trigger: 'cron' })
    .then((r) => console.log(`[SchoolSync] ${r.fetched} schools: ${r.updated} updated, ${r.inserted} added, ${r.with_location} with a location.`))
    .catch((error) => console.error('[SchoolSync] Failed:', error.message)), { timezone: 'Asia/Kolkata' });
  console.log('[SchoolSync] Enabled (daily 02:30, Asia/Kolkata).');
  return job;
};

module.exports = { initSchoolSyncCronJob };
