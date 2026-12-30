// Sets up queue which processes the jobs pushed to Redis
// This queue is run in a child process when the server is started
import Queue, { Job } from 'bee-queue';
import {
  addPendingBulkImportRequest,
  cancelBulkImport,
  getBulkImportStatus,
  getNdjsonFileStatus,
  ExportManifest,
  initializeBulkFileCount,
  isSubmissionStopped,
  pushImportJob,
  pushNdjsonJobs,
  failBulkImportRequest,
  completeBulkImportRequest
} from '../database/dbOperations';
import ndjsonQueue from '../queue/ndjsonProcessQueue';
import logger from './logger';
import { checkCancelled, setCancelled } from '../server/redisClient';
import FHIRClient from '../util/fhirClient';
import { createManifestHash } from '../util/baseUtils';
import { BadRequestError } from '../util/errorUtils';
import { deleteQueue } from '../queue/deleteQueue';
import { maybeFinalizeBulkSubmission } from '../services/bulkstatus.service';

logger.info(`import-worker-${process.pid}: Import Worker Started!`);
interface ImportJobData {
  submissionClientId: string;
  manifestUrl?: string;
  providerBaseUrl: string;
  replacesManifestUrl?: string;
}

const importQueue = new Queue<ImportJobData>('import', {
  redis: {
    host: process.env.REDIS_HOST || 'localhost',
    port: process.env.REDIS_PORT || 6379
  },
  removeOnSuccess: true,
  activateDelayedJobs: true
});

importQueue.process(async job => {
  const { submissionClientId, manifestUrl } = job.data;
  if (manifestUrl != null) {
    const manifestEntry = createManifestHash(submissionClientId, manifestUrl);
    try {
      await processManifest(job, manifestEntry);
    } catch (error) {
      if (job.options.retries === 0) {
        await failBulkImportRequest(manifestEntry, error instanceof Error ? error : new Error(String(error)));
        // if this was the last import and it failed, finalize the submission anyway
        await maybeFinalizeBulkSubmission(submissionClientId);
      }
      throw error;
    }
  }

  await maybeFinalizeBulkSubmission(submissionClientId);
  return true;
});

async function processManifest(job: Job<ImportJobData>, manifestEntry: string) {
  if (await checkCancelled(job.id)) {
    throw new Error('Import job canceled before start');
  }

  const { submissionClientId, manifestUrl, providerBaseUrl, replacesManifestUrl } = job.data;
  if (await isSubmissionStopped(submissionClientId)) {
    return;
  }

  if (manifestUrl == null) {
    // Shouldn't have entered this function in the first place; just for type-safety
    return;
  }

  // Jobs queued before the submit handler created pending rows still need a row.
  if (!(await getBulkImportStatus(manifestEntry))) {
    await addPendingBulkImportRequest(submissionClientId, manifestUrl, providerBaseUrl);
  }

  const providerClient = new FHIRClient(providerBaseUrl);

  let manifest: ExportManifest;
  try {
    manifest = await providerClient.get(manifestUrl, {
      headers: { Accept: 'application/json' }
    });
  } catch (error) {
    if (await isSubmissionStopped(submissionClientId)) {
      return;
    }
    // Throwing lets Bee Queue apply retries/backoff.
    if (job.options.retries > 0) {
      logger.warn(`Manifest ${manifestUrl} is not available yet; job ${job.id} will retry`);
    }
    throw error;
  }
  if (await isSubmissionStopped(submissionClientId)) {
    return;
  }

  // Replace the previous import only after the new manifest has been retrieved.
  if (replacesManifestUrl) {
    const manifestId = createManifestHash(submissionClientId, replacesManifestUrl);
    const existingBulkImportRequest = await getBulkImportStatus(manifestId);
    if (manifestId === manifestEntry || !existingBulkImportRequest?.importManifest) {
      throw new BadRequestError(`Unable to find status for manifest specified for replacement: ${replacesManifestUrl}`);
    }
    const jobInformation = await cancelBulkImport(manifestId);
    await stopJobs(jobInformation);
  }

  await pushImportJob(manifestEntry, job.id);
  await initializeBulkFileCount(manifestEntry, manifest.output.length, -1, manifest);
  if (manifest.output.length === 0) {
    await completeBulkImportRequest(manifestEntry);
    return true;
  }

  if (await isSubmissionStopped(submissionClientId)) {
    return;
  }
  const ndjsonJobs = manifest.output.map(output =>
    ndjsonQueue.createJob({
      fileUrl: output.url,
      clientId: manifestEntry,
      resourceCount: -1,
      providerBaseUrl,
      requiresAccessToken: manifest.requiresAccessToken
    })
  );

  await ndjsonQueue.saveAll(ndjsonJobs);

  await pushNdjsonJobs(
    manifestEntry,
    ndjsonJobs.map(ndjsonJob => ndjsonJob.id)
  );
}

async function stopJobs(jobInformation: { importJobIds: string[]; ndjsonJobIds: string[] }) {
  const { importJobIds, ndjsonJobIds } = jobInformation;

  // Prevent the creation of new ndjson jobs
  await Promise.all(
    importJobIds.map(async jobId => {
      await setCancelled(jobId); //set store cancelled flag for active job
      const job = await importQueue.getJob(jobId);
      if (job) {
        await job.remove();
        logger.info(`Import job ${jobId} was removed.`);
      } else {
        logger.info(`Import job ${jobId} not found in the queue (already removed).`);
      }
    })
  );

  // TODO: handle paging - page size seems to default to 100
  const jobPromises = [
    ndjsonQueue.getJobs('waiting'),
    ndjsonQueue.getJobs('delayed'),
    ndjsonQueue.getJobs('failed'),
    ndjsonQueue.getJobs('succeeded'),
    ndjsonQueue.getJobs('active')
  ];

  Promise.all(jobPromises).then((results: Job<NDJSONJobDataType>[][]) => {
    const waitingIds = results[0];
    const delayedIds = results[1];
    const failedIds = results[2];
    const succeededIds = results[3];
    const activeIds = results[4];

    waitingIds
      .concat(delayedIds)
      .filter(job => ndjsonJobIds.includes(job.id))
      .map(async job => {
        await job.remove();
        logger.info(`Ndjson job ${job.id} was cancelled before processing.`);
      });

    failedIds
      .concat(succeededIds)
      .filter(job => ndjsonJobIds.includes(job.id))
      .map(async job => {
        // Then discard data using delete queue
        const ndjsonStatus = await getNdjsonFileStatus(job.data.clientId, job.data.fileUrl);
        const jobData = {
          ndjsonStatus: ndjsonStatus
        };
        const deleteJob = await deleteQueue.createJob(jobData).save();
        logger.info(`Created delete job with id ${deleteJob.id}`);
        logger.info(`Ndjson job ${job.id} was cancelled after processing.`);
      });

    activeIds
      .filter(job => ndjsonJobIds.includes(job.id))
      .map(async job => {
        await setCancelled(job.id); //set store cancelled flag
        logger.info(`Ndjson job ${job.id} was cancelled during processing.`);
      });
  });
}

interface NDJSONJobDataType {
  fileUrl: string;
  clientId: string;
  resourceCount: number;
}

process.on('exit', exitHandler);
process.on('SIGINT', exitHandler);
process.on('SIGTERM', exitHandler);

let stopping = false;
function exitHandler() {
  if (!stopping) {
    stopping = true;
    logger.info(`import-worker-${process.pid}: Import Worker Stopping`);
    process.exit();
  }
}
