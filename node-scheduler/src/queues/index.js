import { Queue } from 'bullmq';

export const QUEUE_NAMES = {
  SCRAPE: 'seo-scrape',
  GENERATE: 'seo-generate',
  PUBLISH: 'seo-publish',
};

export function createQueues(connection) {
  const defaultJobOptions = {
    attempts: 4,
    backoff: {
      type: 'exponential',
      delay: 15_000, // 15s -> 30s -> 60s -> 120s
    },
    removeOnComplete: { age: 7 * 24 * 3600, count: 1000 },
    removeOnFail: { age: 14 * 24 * 3600, count: 2000 },
  };

  const scrapeQueue = new Queue(QUEUE_NAMES.SCRAPE, {
    connection,
    defaultJobOptions,
  });

  const generateQueue = new Queue(QUEUE_NAMES.GENERATE, {
    connection,
    defaultJobOptions,
  });

  const publishQueue = new Queue(QUEUE_NAMES.PUBLISH, {
    connection,
    defaultJobOptions: {
      ...defaultJobOptions,
      attempts: 5,
      backoff: {
        type: 'exponential',
        delay: 60_000, // 1m -> 2m -> 4m -> 8m -> 16m for flaky WP REST APIs
      },
    },
  });

  return { scrapeQueue, generateQueue, publishQueue };
}
