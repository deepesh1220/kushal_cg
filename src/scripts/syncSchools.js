// npm run sync:schools — refresh the school list and school locations from the VSK attendance system once.
require('dotenv').config();
const { pool } = require('../config/db');
const { runSchoolSync } = require('../services/schoolSync');

runSchoolSync({ trigger: 'cli' })
  .then((r) => { console.log(r); return pool.end(); })
  .catch(async (e) => { console.error(`School sync failed: ${e.message}`); await pool.end(); process.exit(1); });
