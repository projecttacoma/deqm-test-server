import Queue from 'bee-queue';
import '../config/envConfig';
import type { BulkSubmitFinalizationJobData } from '../queue/bulkSubmitFinalizationQueue';
import logger from './logger';


const queue = new Queue<BulkSubmitFinalizationJobData>('bulk-submit-finalization', {
  redis: {
    host: process.env.REDIS_HOST || 'localhost',
    port: process.env.REDIS_PORT || 6379
  },
  removeOnSuccess: true
});
queue.on('error', (error: Error) => logger.error('bulk-submit-finalization worker error', error));

queue.process(async job => maybeFinalizeBulkSubmission(job.data.submissionClientId));

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;

  try {
    await queue.close(1000);
  } catch (error) {
    logger.error('Failed to close the bulk-submit-finalization queue', error);
    process.exitCode = 1;
  }
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
function maybeFinalizeBulkSubmission(submissionClientId: string): any {
  throw new Error('Function not implemented.');
}

