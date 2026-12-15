const express = require('express');
const cors = require('cors');
const morgan = require('morgan');
const dotenv = require('dotenv');

dotenv.config();

const { createDatabaseIfNotExists } = require('./config/db');
const initDB = require('./config/initDB');
const { initLeaveCreditCronJob } = require('./jobs/leaveCreditJob');
const { initYearEndCarryForwardCronJob } = require('./jobs/yearEndCarryForwardJob');
const { initAutoApprovalCronJob } = require('./jobs/autoApprovalJob');
const { initAutoCheckoutCronJob } = require('./jobs/autoCheckoutJob');
const { initSchoolSyncCronJob } = require('./jobs/schoolSyncJob');

// ─── Routes ───────────────────────────────────────────────────────────────────
const apiRoutes = require('./routes/routes.js');
// Face recognition model loading is temporarily disabled.

const app = express();

// ─── Core Middleware ──────────────────────────────────────────────────────────
app.use(cors(
  {
    origin: [
      "http://10.62.1.102:5000",
      "http://10.62.1.102:5173",
      "http://localhost:5000",
      "http://localhost:5173",
      "http://10.40.40.68:5000"
    ],
    credentials: true,
    optionsSuccessStatus: 200,
    exposedHeaders: ["Set-Cookie"]
  }
));
app.use(morgan('dev'));
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// ─── Static Files ─────────────────────────────────────────────────────────────
app.use('/uploads', express.static('src/uploads'));

// ─── API Routes ───────────────────────────────────────────────────────────────
app.use('/api', apiRoutes);

// ─── Health Check ─────────────────────────────────────────────────────────────
app.get('/api/health', (req, res) => {
  res.status(200).json({ status: 'success', message: 'API is running 🚀' });
});

// ─── 404 Handler ──────────────────────────────────────────────────────────────
app.use((req, res) => {
  res.status(404).json({ status: 'error', message: `Route ${req.originalUrl} not found.` });
});

// ─── Global Error Handler ─────────────────────────────────────────────────────
app.use((err, req, res, next) => {
  console.error('❌ Server Error:', err.stack);
  res.status(500).json({ status: 'error', message: err.message || 'Internal Server Error' });
});

// ─── Bootstrap: Create DB → Init Tables → Start Server ───────────────────────
const PORT = process.env.PORT || 5062;

const startServer = async () => {
  try {
    await createDatabaseIfNotExists(); // Step 1: Ensure DB exists
    await initDB();                    // Step 2: Create tables + seed roles/permissions
    // await loadModels();             // Temporarily disabled: face recognition flow
    app.listen(PORT, "0.0.0.0", () => {
      console.log(`\n🚀 Server running on http://localhost:${PORT}`);
      console.log(`📋 Health check: http://localhost:${PORT}/api/health\n`);

      // Initialize leave credit & year-end cron jobs
      initLeaveCreditCronJob();
      initYearEndCarryForwardCronJob();
      initAutoApprovalCronJob();
      initAutoCheckoutCronJob();
      initSchoolSyncCronJob();
    });
  } catch (error) {
    console.error('❌ Failed to start server:', error.message);
    process.exit(1);
  }
};

startServer();
