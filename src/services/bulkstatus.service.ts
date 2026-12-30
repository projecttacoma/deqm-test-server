import { mkdtemp, rename, rm, writeFile } from 'fs/promises';
import {
  BulkImportStatus,
  BulkSubmitStatusManifest,
  claimBulkSubmissionFinalization,
  finalizeBulkSubmission,
  getBulkImportStatuses,
  getBulkSubmissionStatusById,
  getNdjsonFileStatus
} from '../database/dbOperations';
import { bulkSubmitFinalizationQueue } from '../queue/bulkSubmitFinalizationQueue';
import logger from '../server/logger';
import { GoneError, NotFoundError } from '../util/errorUtils';
const fs = require('fs');
const path = require('path');

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function checkBulkStatus(req: any, res: any) {
  const clientId: string = req.params.client_id;
  logger.debug(`Retrieving bulkStatus entry for client: ${clientId}`);

  const submissionStatus = await getBulkSubmissionStatusById(clientId);
  if (submissionStatus?.status === 'stopped') {
    res.type('application/fhir+json');
    throw new GoneError(`Submission ${submissionStatus.submissionId} was stopped.`);
  }

  const bulkStatuses = await getBulkImportStatuses(clientId);

  if (!submissionStatus) {
    throw new NotFoundError(`Could not find submission with id: ${clientId}`);
  }

  const separateExportStatus = req.query?.ses === 'true'; // ie, query param `/bulkstatus/{clientId}?ses=true`
  if (submissionStatus.finalError) {
    if (separateExportStatus) {
      res.status(200);
      res.set('X-Export-Status', '500');
    } else {
      res.status(500);
    }

    res.set('Content-Type', 'application/fhir+json');
    return submissionStatus.finalError;
  } else if (submissionStatus.finalManifest) {
    // Bulk Submit Draft IG - "the Data Recipient SHALL return an export manifest and
    // a HTTP status of 200"
    res.status(200);
    if (separateExportStatus) {
      res.set('X-Export-Status', '200');
    }
    return submissionStatus.finalManifest;
  }

  // if no finalManifest or finalError exists, we're still in progress. clients shouldn't cache in-progress results
  res.set('Cache-Control', 'no-store');

  // With separate-export-status, the HTTP code describes the poll and the header describes the job.
  // https://hl7.org/fhir/uv/bulkdata/4.0.0-202609-ballot/en/submit.html#response---in-progress-status
  if (separateExportStatus) {
    res.status(200);
    res.set('X-Export-Status', '202');
  } else {
    res.status(202);
  }

  if (bulkStatuses.length === 0 || bulkStatuses.some(bs => bs.status === 'In Progress' && !bs.importManifest)) {
    res.set('Retry-After', '1');
    res.set('X-Progress', 'Waiting to retrieve submission manifest');
    return;
  }

  // TODO: consider other actions for certain statuses here.
  // If completed, possibly call maybeFinalizeBulkSubmission just in case an earlier process failed?

  // Bulk Submit Draft IG: "The Data Recipient MAY return a partial export manifest and a
  // HTTP status of 202 while the submission is incomplete or being processed"
  // future TODO: create partial manifest
  const useFileCount = bulkStatuses.some(bs => bs.resourcesToExportCount === -1);
  let total = 0;
  let complete = 0;
  bulkStatuses.forEach(bulkStatus => {
    if (bulkStatus.status === 'In Progress') {
      logger.debug(`bulkStatus entry ${bulkStatus.id} is in progress`);
    }

    // Use file counts for percentage if export server does not record resource counts
    if (useFileCount) {
      complete += bulkStatus.totalFileCount - bulkStatus.filesToExportCount;
      total += bulkStatus.totalFileCount;
      logger.debug(
        `Percent complete for bulkStatus ${bulkStatus.id} is ${(bulkStatus.totalFileCount - bulkStatus.filesToExportCount) / bulkStatus.totalFileCount}`
      );
    } else {
      complete += bulkStatus.totalResourceCount - bulkStatus.resourcesToExportCount;
      total += bulkStatus.totalResourceCount;
      logger.debug(
        `Percent complete for bulkStatus ${bulkStatus.id} is ${(bulkStatus.totalResourceCount - bulkStatus.resourcesToExportCount) / bulkStatus.totalResourceCount}`
      );
    }
  });

  logger.debug(`Calculating submission percent complete for clientId: ${clientId}`);
  res.set('X-Progress', `${((complete / total) * 100).toFixed(2)}% Done`);
  res.set('Retry-After', 120);
}

const writeOutcomesAndPopulateManifest = async (
  statusManifest: BulkSubmitStatusManifest,
  bulkStatuses: BulkImportStatus[],
  fileBaseUrl: string
) => {
  let anyFailed = false;

  for (const bulkStatus of bulkStatuses) {
    const urlBase = `${fileBaseUrl}/${bulkStatus.id}/`;
    if (bulkStatus.status === 'Failed') {
      anyFailed = true;
      // Not sure what the response should be - adding an OperationOutcome to an errors.ndjson
      // file for now
      logger.debug(`bulkStatus ${bulkStatus.id} entry is failed`);

      const operationOutcomeOutput: fhir4.OperationOutcome[] = [
        {
          resourceType: 'OperationOutcome',
          issue: [
            {
              severity: 'fatal',
              code: 'transient',
              details: {
                text: bulkStatus.error.message ?? "Internal System Error: '$bulk-submit' request not processed."
              }
            }
          ]
        }
      ];

      await writeToFile(operationOutcomeOutput, bulkStatus.id, false);
      statusManifest.outcome ||= [];
      statusManifest.outcome.push({
        manifestUrl: bulkStatus.manifestUrl,
        url: `${urlBase}errors.ndjson`
      });
    } else if (bulkStatus.status === 'Completed') {
      logger.debug(`bulkStatus entry ${bulkStatus.id} is completed`);

      const operationOutcomesOutput: fhir4.OperationOutcome[] = [];
      // here we want to write the OperationOutcomes to an ndjson file
      for (const output of bulkStatus.importManifest?.output ?? []) {
        const ndjsonStatus = await getNdjsonFileStatus(bulkStatus.id, output.url);
        if (ndjsonStatus) {
          //Add total of successes first
          if (ndjsonStatus.successCount) {
            operationOutcomesOutput.push({
              resourceType: 'OperationOutcome',
              issue: [
                {
                  severity: 'information',
                  code: 'informational',
                  details: { text: `Successfully processed ${ndjsonStatus.successCount} rows.` }
                }
              ],
              extension: [
                {
                  url: 'http://hl7.org/fhir/StructureDefinition/artifact-relatedArtifact',
                  valueRelatedArtifact: {
                    type: 'documentation',
                    url: output.url
                  }
                }
              ]
            });
          }

          // Then add each error to an OperationOutcome and then add them to the errors
          // section of the manifest according to the Bulk Submit Draft IG

          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          ndjsonStatus.failedOutcomes.forEach((fail: any) => {
            operationOutcomesOutput.push({
              resourceType: 'OperationOutcome',
              issue: [
                {
                  severity: 'error',
                  code: 'processing',
                  details: { text: fail }
                }
              ],
              extension: [
                {
                  url: 'http://hl7.org/fhir/StructureDefinition/artifact-relatedArtifact',
                  valueRelatedArtifact: {
                    type: 'documentation',
                    url: output.url
                  }
                }
              ]
            });
          });
        }
      }

      if (bulkStatus.failedOutcomes.length > 0) {
        logger.debug('bulkStatus entry contains failed outcomes');
        anyFailed = true;
        // write array of OperationOutcomes to an ndjson file
        await writeToFile(operationOutcomesOutput, bulkStatus.id, false);

        // add an entry to the error array on the export manifest
        statusManifest.outcome ||= [];
        statusManifest.outcome.push({
          manifestUrl: bulkStatus.manifestUrl,
          url: `${urlBase}errors.ndjson`
        });
      } else if (operationOutcomesOutput.length > 0) {
        await writeToFile(operationOutcomesOutput, bulkStatus.id, true);
        // Successful OperationOutcomes belong in "outcome", not "output"
        statusManifest.outcome ||= [];
        statusManifest.outcome.push({
          manifestUrl: bulkStatus.manifestUrl,
          url: `${urlBase}output.ndjson`
        });
      }
    }
  }

  return anyFailed;
};

export const maybeFinalizeBulkSubmission = async (submissionClientId: string) => {
  try {
    const job = bulkSubmitFinalizationQueue.createJob({ submissionClientId });

    // TODO: these values copied from elsewhere. do they make sense?
    job.retries(30);
    job.backoff('fixed', 1000);

    const createdJob = await job.save();
    return createdJob.id;
  } catch (e) {
    logger.error(`maybeFinalizeBulkSubmission failed for submissionClientId: ${submissionClientId}`, e);
    // Ensure this function never throws, so that this action never causes a prior step in the sequence to fail.
    // This keeps the error handling a little simpler.
    // Just in case this was a transient error somehow, we'll also call this when the polling URL is hit if it's in an inconsistent state.
    return null;
  }
};

export async function processDataIfFinalized(submissionClientId: string) {
  const submission = await getBulkSubmissionStatusById(submissionClientId);
  if (!submission) {
    // this shouldn't be possible, so this is mostly for type-safety
    throw new Error(
      `processDataIfFinalized called with submissionClientId: ${submissionClientId} but no submission exists`
    );
  }
  if (
    submission.finalError ||
    submission.finalManifest || // already finalized somewhere else, don't do it again
    submission.status !== 'completed' // 'stopped' means cancelled so not relevant here, only allow 'completed' through
  ) {
    return;
  }

  const imports = await getBulkImportStatuses(submissionClientId);
  if (imports.length === 0 || imports.some(status => status.status === 'In Progress')) {
    return;
  }

  // claim the submission for finalization. if theoretically two concurrent workers try to finalize the same thing, this only allows one through
  if (!(await claimBulkSubmissionFinalization(submissionClientId))) {
    return;
  }
  // TODO: consider a "release claim" if an exception happens anywhere in this function

  logger.debug(`Submission ${submissionClientId} is ready for finalization`);

  // Once a manifest has been recorded, its file jobs may have started and imported data.
  if (imports.every(b => b.status === 'Failed' && !b.importManifest)) {
    const messages = imports
      .map(i => i.error?.message)
      .filter((m: string | null): m is string => m != null)
      .join('\n');

    const operationOutcomeOutput: fhir4.OperationOutcome = {
      resourceType: 'OperationOutcome',
      issue: [
        {
          severity: 'fatal',
          code: 'processing',
          details: {
            text: `All import attempts for Bulk Data submission failed. Messages: ${messages}`
          }
        }
      ]
    };
    await finalizeBulkSubmission(submissionClientId, null, operationOutcomeOutput);
    return;
  }

  // https://hl7.org/fhir/uv/bulkdata/4.0.0-202609-ballot/en/submit.html#response---output-manifest
  const finalManifest: BulkSubmitStatusManifest = {
    submissionId: submission.submissionId,
    transactionTime: new Date() as unknown as string,
    requiresAccessToken: false,
    output: []
  };

  const anyErrors = await writeOutcomesAndPopulateManifest(
    finalManifest,
    imports,
    `${process.env.BASE_URL}/${submission.fhirVersion}/file`
  );

  if (!anyErrors) {
    // TODO: if the submission meets relevant criteria, this is where additional processing might go
    logger.debug(`Bulk Submission ${submissionClientId} finalized without errors`);
  }

  await finalizeBulkSubmission(submissionClientId, finalManifest);
}

const writeToFile = async function (operationOutcomes: fhir4.OperationOutcome[], clientId: string, success: boolean) {
  const dirpath = './tmp/' + clientId;
  const filename = success ? 'output.ndjson' : 'errors.ndjson';
  const filepath = path.join(dirpath, filename);
  if (fs.existsSync(filepath)) {
    // the file already exists, so don't write it again. the content can't change at this point since the import is completed
    return;
  }
  fs.mkdirSync(dirpath, { recursive: true });
  // write to a temporary file and rename after completion to ensure readers always see a consistent file
  const temporaryDirectory = await mkdtemp(path.join(dirpath, '.outcomes-'));
  try {
    const temporaryFile = path.join(temporaryDirectory, filename);
    const fileContent = operationOutcomes.map(oo => JSON.stringify(oo)).join('\r\n');
    await writeFile(temporaryFile, fileContent);
    await rename(temporaryFile, filepath);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
};
