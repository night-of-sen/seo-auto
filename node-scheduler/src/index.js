import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { createBullBoard } from '@bull-board/api';
import { BullMQAdapter } from '@bull-board/api/bullMQAdapter';
import { ExpressAdapter } from '@bull-board/express';

import { config, loadTargets, setSiteStore } from './config.js';
import { logger } from './logger.js';
import { createDatabase } from './db/sqlite.js';
import { createRedisConnection } from './queues/connection.js';
import { createQueues } from './queues/index.js';
import { startScrapeWorker } from './workers/scrapeWorker.js';
import { startGenerateWorker } from './workers/generateWorker.js';
import { startPublishWorker } from './workers/publishWorker.js';
import { createApiRouter } from './routes/api.js';
import { startCronJobs } from './scheduler/cron.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_INDEX = path.join(__dirname, 'public', 'index.html');
const PUBLIC_WP_PLUGIN = path.join(__dirname, 'public', 'seo-auto-connector.zip');
const PUBLIC_STATIC_BRIDGE = path.join(__dirname, 'public', 'seo-ingest.php');

function basicAuthMiddleware(req, res, next) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Basic ')) {
    res.setHeader('WWW-Authenticate', 'Basic realm="SEO Matrix Console"');
    return res.status(401).send('Authentication required');
  }
  const decoded = Buffer.from(header.slice(6), 'base64').toString('utf-8');
  const [user, ...passParts] = decoded.split(':');
  const pass = passParts.join(':');
  if (user !== config.adminUser || pass !== config.adminPassword) {
    res.setHeader('WWW-Authenticate', 'Basic realm="SEO Matrix Console"');
    return res.status(401).send('Invalid credentials');
  }
  return next();
}

async function main() {
  const store = createDatabase(config.sqlitePath);
  setSiteStore(store);

  const targets = loadTargets();
  logger.info('Loaded site targets', {
    sites: Object.keys(targets.sites || {}),
    mockMode: config.mockMode,
  });

  const queueConn = createRedisConnection('queues');
  const { scrapeQueue, generateQueue, publishQueue } = createQueues(queueConn);

  const scrapeWorker = startScrapeWorker({
    connection: createRedisConnection('scrape-worker'),
    store,
    generateQueue,
  });
  const generateWorker = startGenerateWorker({
    connection: createRedisConnection('generate-worker'),
    store,
    publishQueue,
  });
  const publishWorker = startPublishWorker({
    connection: createRedisConnection('publish-worker'),
    store,
  });

  const cronJobs = startCronJobs({ store, scrapeQueue });

  const app = express();
  app.use(express.json({ limit: '2mb' }));

  app.get('/health', async (req, res) => {
    try {
      await queueConn.ping();
      res.json({
        status: 'ok',
        service: 'node-scheduler',
        mock_mode: config.mockMode,
        redis: 'connected',
      });
    } catch (err) {
      res.status(503).json({ status: 'degraded', error: err.message });
    }
  });

  // Web Control Console UI behind Basic Auth
  app.get('/', basicAuthMiddleware, (req, res) => {
    res.sendFile(PUBLIC_INDEX);
  });

  app.get('/downloads/seo-auto-connector.zip', basicAuthMiddleware, (req, res) => {
    res.download(PUBLIC_WP_PLUGIN, 'seo-auto-connector.zip');
  });

  app.get('/downloads/seo-ingest.php', basicAuthMiddleware, (req, res) => {
    res.download(PUBLIC_STATIC_BRIDGE, 'seo-ingest.php');
  });

  // Bull Board UI behind Basic Auth
  const serverAdapter = new ExpressAdapter();
  serverAdapter.setBasePath('/admin/queues');
  createBullBoard({
    queues: [
      new BullMQAdapter(scrapeQueue),
      new BullMQAdapter(generateQueue),
      new BullMQAdapter(publishQueue),
    ],
    serverAdapter,
  });
  app.use('/admin/queues', basicAuthMiddleware, serverAdapter.getRouter());

  // Management API (Bearer Token or Basic Auth)
  app.use('/api', createApiRouter({ store, scrapeQueue, publishQueue }));

  const server = app.listen(config.port, '0.0.0.0', () => {
    logger.info('SEO node-scheduler listening', {
      port: config.port,
      mockMode: config.mockMode,
      bullBoard: `/admin/queues`,
    });
  });

  async function shutdown(signal) {
    logger.info('Shutting down gracefully', { signal });
    cronJobs.stop();
    server.close();
    await Promise.allSettled([
      scrapeWorker.close(),
      generateWorker.close(),
      publishWorker.close(),
      scrapeQueue.close(),
      generateQueue.close(),
      publishQueue.close(),
    ]);
    queueConn.disconnect();
    store.close();
    process.exit(0);
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  logger.error('Fatal startup error', { err: err.message, stack: err.stack });
  process.exit(1);
});
