import {
  addPendingBulkImportRequest,
  createBulkSubmissionStatus,
  deleteBulkSubmissionResources,
  getBulkSubmissionStatus,
  removePendingBulkImportRequest,
  updateSubmissionStatus
} from '../database/dbOperations';
import { importQueue } from '../queue/importQueue';
import logger from '../server/logger';
import { BadRequestError } from '../util/errorUtils';
import { maybeFinalizeBulkSubmission } from './bulkstatus.service';

/**
 * Executes an import of all the resources on the passed in server.
 * @param {Object} req The request object passed in by the client
 * @param {Object} res The response object returned to the client by the server
 */
// TODO: update with relevant types
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function bulkImport(req: any, res: any) {
  logger.info('Base >>> Import');
  logger.debug(`Request headers: ${JSON.stringify(req.headers)}`);
  logger.debug(`Request body: ${JSON.stringify(req.body)}`);
  logger.debug(`Request params: ${JSON.stringify(req.params)}`);

  if (!req.body || req.body.resourceType !== 'Parameters') {
    throw new BadRequestError('Did not receive "Parameters" object as part of request body');
  }
  const parameters = req.body as fhir4.Parameters;
  const submitter = parameters.parameter?.find(p => p.name === 'submitter')?.valueIdentifier as
    fhir4.Identifier | undefined;
  const submissionId = parameters.parameter?.find(p => p.name === 'submissionId')?.valueString;
  const manifestUrl = parameters.parameter?.find(p => p.name === 'manifestUrl')?.valueUrl;
  const baseUrl = parameters.parameter?.find(p => p.name === 'fhirBaseUrl')?.valueUrl;
  const submissionStatus = parameters.parameter?.find(p => p.name === 'submissionStatus')?.valueCoding;
  const replacesManifestUrl = parameters.parameter?.find(p => p.name === 'replacesManifestUrl')?.valueUrl;
  if (!submitter?.value) {
    throw new BadRequestError('Request must include a submitter parameter with a value.');
  }
  if (!submissionId) {
    throw new BadRequestError('Request must include a submissionId parameter.');
  }

  const requestedStatus = submissionStatus?.code;
  let bulkSubmissionStatus = await getBulkSubmissionStatus(submitter, submissionId);
  // A repeated stop can retry cleanup if deletion failed after the status was saved.
  if (
    bulkSubmissionStatus?.status === 'completed' ||
    (bulkSubmissionStatus?.status === 'stopped' && requestedStatus !== 'stopped')
  ) {
    throw new BadRequestError(
      `Request applies a submission update to existing ${bulkSubmissionStatus?.status} submission`
    );
  }

  if (manifestUrl && !baseUrl) {
    throw new BadRequestError('Request must include a fhirBaseUrl parameter.');
  }

  if (requestedStatus === 'stopped') {
    const clientId =
      bulkSubmissionStatus?.status === 'stopped'
        ? bulkSubmissionStatus.id
        : await updateSubmissionStatus(submitter, submissionId, requestedStatus);
    await deleteBulkSubmissionResources(clientId);
    res.status(200);
    return;
  }

  if (!manifestUrl || !baseUrl) {
    if (requestedStatus !== 'completed') {
      throw new BadRequestError('Request must include a manifestUrl parameter or appropriate submission status.');
    }

    await updateSubmissionStatus(submitter, submissionId, requestedStatus);

    // enqueue a "finalization" job to perform any needed processing (if the data has already been loaded)
    if (bulkSubmissionStatus != null) {
      await maybeFinalizeBulkSubmission(bulkSubmissionStatus.id);
    }

    res.status(200);
    return;
  }

  if (!bulkSubmissionStatus) {
    bulkSubmissionStatus = await createBulkSubmissionStatus(
      submitter,
      submissionId,
      requestedStatus === 'completed' ? undefined : submissionStatus,
      req.params.base_version
    );
  }

  // TODO: Two rapidfire requests for the same submission could result in an inconsistent state. Consider the sequence:
  // 1. First request comes in, status: in-progress with a manifest url. It makes it to here when
  // 2. Next request comes in, status: complete with no new manifest. It tries to finalize the submission above.
  // 3. The finalize job starts and sees no in-progress imports, all before this pending bulk import request gets processed.
  // This sequence is extremely unlikely but theoretically possible. Consider a mutex.
  const manifestId = await addPendingBulkImportRequest(bulkSubmissionStatus.id, manifestUrl, baseUrl);

  const job = importQueue.createJob({
    submissionClientId: bulkSubmissionStatus.id,
    manifestUrl,
    providerBaseUrl: baseUrl,
    replacesManifestUrl
  });

  job.retries(30);
  job.backoff('fixed', 1000);

  const createdJob = await job.save().catch(async error => {
    await removePendingBulkImportRequest(manifestId);
    throw error;
  });

  if (requestedStatus === 'completed') {
    await updateSubmissionStatus(submitter, submissionId, requestedStatus);
    await maybeFinalizeBulkSubmission(bulkSubmissionStatus.id);
  }

  logger.debug(`Queued manifest retrieval job ${createdJob.id} for ${manifestUrl}`);

  res.status(200);
  return;
}
module.exports = { bulkImport };
