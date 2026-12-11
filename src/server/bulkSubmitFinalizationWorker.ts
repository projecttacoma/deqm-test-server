import Queue from 'bee-queue';
import '../config/envConfig';
import { client } from '../database/connection';
import { bulkSubmitFinalizationQueue } from '../queue/bulkSubmitFinalizationQueue';
import type { BulkSubmitFinalizationJobData } from '../queue/bulkSubmitFinalizationQueue';
import logger from './logger';
import { processDataIfFinalized } from '../services/bulkstatus.service';

const queue = new Queue<BulkSubmitFinalizationJobData>('bulk-submit-finalization', {
  redis: {
    host: process.env.REDIS_HOST || 'localhost',
    port: process.env.REDIS_PORT || 6379
  },
  removeOnSuccess: true
});
queue.on('error', (error: Error) => logger.error('bulk-submit-finalization worker error', error));

queue.process(async job => processDataIfFinalized(job.data.submissionClientId));

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;

  try {
    await queue.close(1000);
    await client.close();
  } catch (error) {
    logger.error('Failed to close the bulk-submit-finalization queue', error);
    process.exitCode = 1;
  } finally {
    process.exit();
  }
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
