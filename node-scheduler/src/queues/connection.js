import IORedis from 'ioredis';
import { config } from '../config.js';
import { logger } from '../logger.js';

export function createRedisConnection(label = 'bullmq') {
  const conn = new IORedis({
    host: config.redis.host,
    port: config.redis.port,
    password: config.redis.password || undefined,
    maxRetriesPerRequest: null, // Required by BullMQ
    enableReadyCheck: false,
  });

  conn.on('error', (err) => {
    logger.error('Redis connection error', { label, err: err.message });
  });

  return conn;
}
