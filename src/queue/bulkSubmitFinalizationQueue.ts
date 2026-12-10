import Queue from 'bee-queue';

export interface BulkSubmitFinalizationJobData {
  submissionClientId: string;
}

export const bulkSubmitFinalizationQueue = new Queue<BulkSubmitFinalizationJobData>('bulk-submit-finalization', {
  redis: {
    host: process.env.REDIS_HOST || 'localhost',
    port: process.env.REDIS_PORT || 6379
  },
  removeOnSuccess: true,
  isWorker: false
});

bulkSubmitFinalizationQueue.on('error', (error: Error) => {
  console.log('bulk-submit-finalization queue error: ', error);
});
