require('dotenv').config({ quiet: true });

// --- Sentry Initialisierung (GANZ OBEN, nach dotenv) ---
const Sentry = require("@sentry/node");

// Initialize Sentry BEFORE requiring any other modules!
Sentry.init({
    dsn: process.env.SENTRY_DSN,
    tracesSampleRate: process.env.NODE_ENV === 'production' ? 0.1 : 1.0,
    integrations: [
        Sentry.consoleLoggingIntegration({ levels: ["warn", "error"] }),
    ],
    enableLogs: true,
});


// Require necessary core modules AFTER Sentry is initialized
const express = require('express');
const cors = require('cors');
const pino = require('pino'); // Logging library
const { rateLimit, ipKeyGenerator } = require('express-rate-limit'); // Rate limiting middleware

// Import local modules
const { initializeMaxMind } = require('./maxmind'); // MaxMind DB initialization
const { updateDatabases, databasesExist, scheduleDailyUpdates } = require('./geoipUpdater'); // Daily MaxMind DB auto-update
const ipinfoRoutes = require('./routes/ipinfo');
const pingRoutes = require('./routes/ping');
const tracerouteRoutes = require('./routes/traceroute');
const lookupRoutes = require('./routes/lookup');
const dnsLookupRoutes = require('./routes/dnsLookup');
const whoisLookupRoutes = require('./routes/whoisLookup');
const versionRoutes = require('./routes/version');
const portScanRoutes = require('./routes/portScan');
const macLookupRoutes = require('./routes/macLookup');
const asnLookupRoutes = require('./routes/asnLookup');
const privacyRoutes   = require('./routes/privacy');
const myipRoutes      = require('./routes/myip');
const echoRoutes      = require('./routes/echo');
const speedtestRoutes = require('./routes/speedtest');
const mapConfigRoutes = require('./routes/mapConfig');

// --- Logger Initialisierung ---
const logger = pino({
    level: process.env.LOG_LEVEL || 'info',
    transport: process.env.NODE_ENV !== 'production'
        ? { target: 'pino-pretty', options: { colorize: true, translateTime: 'SYS:standard', ignore: 'pid,hostname' } }
        : undefined,
});

// Create Express app instance
const app = express();
const PORT = process.env.PORT || 3000;



// --- Core Middleware ---
app.use(cors()); // Enable CORS
app.use(express.json()); // Parse JSON bodies
app.set('trust proxy', parseInt(process.env.TRUST_PROXY_COUNT || '2', 10)); // Adjust based on your proxy setup, ensure integer


// --- Rate Limiter ---
// Apply a general limiter to most routes
const generalLimiter = rateLimit({
    windowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS || (5 * 60 * 1000).toString(), 10), // Default 5 minutes
    limit: parseInt(process.env.RATE_LIMIT_MAX || (process.env.NODE_ENV === 'production' ? '20' : '200'), 10), // Requests per window per IP
    standardHeaders: true, // Return rate limit info in the `RateLimit-*` headers
    legacyHeaders: false, // Disable the `X-RateLimit-*` headers
    message: { success: false, error: 'Too many requests from this IP, please try again after a while' },
    keyGenerator: (req) => ipKeyGenerator(req.ip), // Use client IP address from Express
    handler: (req, res, next, options) => {
        logger.warn({ ip: req.ip, route: req.originalUrl }, 'Rate limit exceeded');
        Sentry.captureMessage('Rate limit exceeded', {
            level: 'warning',
            extra: { ip: req.ip, route: req.originalUrl }
        });
        res.status(options.statusCode).send(options.message);
    }
});

// Dedicated, more permissive limiter for the RTT-probe endpoint used by the
// connection-diagnostics page — a single latency/packet-loss test run fires
// ~40 requests, which would blow through the general limiter immediately.
const echoLimiter = rateLimit({
    windowMs: parseInt(process.env.ECHO_RATE_LIMIT_WINDOW_MS || (60 * 1000).toString(), 10), // Default 1 minute
    limit: parseInt(process.env.ECHO_RATE_LIMIT_MAX || '400', 10),
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => ipKeyGenerator(req.ip),
    handler: (req, res, next, options) => {
        res.status(options.statusCode).send(options.message);
    }
});

// Dedicated, stricter limiter for the bandwidth-heavy speedtest endpoints.
const speedtestLimiter = rateLimit({
    windowMs: parseInt(process.env.SPEEDTEST_RATE_LIMIT_WINDOW_MS || (10 * 60 * 1000).toString(), 10), // Default 10 minutes
    limit: parseInt(process.env.SPEEDTEST_RATE_LIMIT_MAX || '10', 10),
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => ipKeyGenerator(req.ip),
    handler: (req, res, next, options) => {
        res.status(options.statusCode).send(options.message);
    }
});

// Mounted before the general limiter so these routes use their own limits
// instead of falling through to it.
app.use('/api/echo', echoLimiter, echoRoutes);
app.use('/api/speedtest', speedtestLimiter, speedtestRoutes);

// Apply the limiter to ALL other API routes
app.use('/api', generalLimiter);


// --- API Routes ---
// Mount the imported route handlers
app.use('/api/ipinfo', ipinfoRoutes);
app.use('/api/ping', pingRoutes);
app.use('/api/traceroute', tracerouteRoutes);
app.use('/api/lookup', lookupRoutes);
app.use('/api/dns-lookup', dnsLookupRoutes);
app.use('/api/whois-lookup', whoisLookupRoutes);
app.use('/api/version', versionRoutes);
app.use('/api/port-scan', portScanRoutes);
app.use('/api/mac-lookup', macLookupRoutes);
app.use('/api/asn-lookup', asnLookupRoutes);
app.use('/api/privacy',   privacyRoutes);
app.use('/api/myip',      myipRoutes);
app.use('/api/map-config', mapConfigRoutes);


// Sentry error handler — must be after routes, before custom error handler
Sentry.setupExpressErrorHandler(app);


// --- Fallback Error Handler ---
// Optional: Catches errors not handled by Sentry or passed via next(err)
app.use((err, req, res, next) => {
    logger.error({
        error: err.message,
        stack: err.stack,
        url: req.originalUrl,
        method: req.method,
        status: err.status,
        sentryId: res.sentry // Sentry ID if available
    }, 'Unhandled error caught by fallback handler');

    // Avoid sending stack trace in production
    const errorResponse = {
        error: err.message || 'Internal Server Error',
        ...(res.sentry && { sentryId: res.sentry }) // Include Sentry ID if available
    };

    res.status(err.status || 500).json(errorResponse);
});


// --- Server Start ---
let server; // Variable to hold the server instance for graceful shutdown

// Initialize external resources (MaxMind DBs) then start the server.
// If no local databases exist yet (e.g. first boot on a fresh volume), download
// them first; otherwise start immediately and let the daily job refresh later.
(databasesExist() ? Promise.resolve() : updateDatabases())
    .then(() => initializeMaxMind())
    .then(() => {
        server = app.listen(PORT, () => {
            logger.info({ port: PORT, node_env: process.env.NODE_ENV || 'development' }, `Server listening`);
            // Log available routes (optional)
            logger.info(`API base URL: http://localhost:${PORT}/api`);
        });
        scheduleDailyUpdates();
    }).catch(error => {
        logger.fatal({ error: error.message, stack: error.stack }, "Server could not start due to initialization errors.");
        Sentry.captureException(error); // Capture initialization errors
        process.exit(1); // Exit if initialization fails
    });


// --- Graceful Shutdown ---
const signals = { 'SIGINT': 2, 'SIGTERM': 15 };

async function gracefulShutdown(signal) {
    logger.info(`Received ${signal}, shutting down gracefully...`);
    if (server) {
        server.close(async () => {
            logger.info('HTTP server closed.');
            // Close Sentry to allow time for events to be sent
            try {
                await Sentry.close(2000); // 2 second timeout
                logger.info('Sentry closed.');
            } catch (e) {
                logger.error({ error: e.message }, 'Error closing Sentry');
            } finally {
                process.exit(128 + signals[signal]); // Standard exit code for signals
            }
        });
    } else {
        // If server never started, still try to close Sentry and exit
        logger.warn('Server was not running, attempting to close Sentry and exit.');
        try {
            await Sentry.close(2000);
            logger.info('Sentry closed (server never started).');
        } catch (e) {
            logger.error({ error: e.message }, 'Error closing Sentry (server never started)');
        } finally {
            process.exit(128 + signals[signal]);
        }
    }

    // Force exit after a timeout if graceful shutdown hangs
    setTimeout(() => {
        logger.warn('Graceful shutdown timed out, forcing exit.');
        process.exit(1);
    }, 5000); // 5 seconds
}

// Register signal handlers
Object.keys(signals).forEach((signal) => {
    process.on(signal, () => gracefulShutdown(signal));
});