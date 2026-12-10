import { mkdtemp, rename, rm, writeFile } from 'fs/promises';
import {
  BulkSubmitStatusManifest,
  getBulkImportStatuses,
  getBulkSubmissionStatusById,
  getNdjsonFileStatus
} from '../database/dbOperations';
import logger from '../server/logger';
import { NotFoundError } from '../util/errorUtils';
const fs = require('fs');
const path = require('path');

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function checkBulkStatus(req: any, res: any) {
  const clientId: string = req.params.client_id;
  logger.debug(`Retrieving bulkStatus entry for client: ${clientId}`);

  const submissionStatus = await getBulkSubmissionStatusById(clientId);
  const bulkStatuses = await getBulkImportStatuses(clientId);

  if (bulkStatuses.length === 0 && !submissionStatus) {
    throw new NotFoundError(`Could not find any import manifests for submission with id: ${clientId}`);
  }

  if (bulkStatuses.length === 0 || bulkStatuses.some(bs => bs.status === 'In Progress' && !bs.importManifest)) {
    res.status(202);
    res.set('Retry-After', '1');
    res.set('X-Progress', 'Waiting to retrieve submission manifest');
    return;
  }

  // For submission to finish, it must be marked as completed/stopped and no outstanding in progress imports
  if (
    (submissionStatus?.status === 'completed' || submissionStatus?.status === 'stopped') &&
    !bulkStatuses.some(bs => bs.status === 'In Progress')
  ) {
    // https://hl7.org/fhir/uv/bulkdata/4.0.0-202609-ballot/en/submit.html#response---output-manifest
    const statusManifest: BulkSubmitStatusManifest = {
      submissionId: submissionStatus.submissionId,
      transactionTime: new Date() as unknown as string,
      requiresAccessToken: false,
      output: []
    };
    // Bulk Submit Draft IG - "the Data Recipient SHALL return an export manifest and
    // a HTTP status of 200"
    res.status(200);
    for (const bulkStatus of bulkStatuses) {
      const urlBase = `${process.env.BASE_URL}/${req.params.base_version}/file/${bulkStatus.id}/`;
      if (bulkStatus.status === 'Failed') {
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

    return statusManifest;
  } else {
    // Bulk Submit Draft IG: "The Data Recipient MAY return a partial export manifest and a
    // HTTP status of 202 while the submission is incomplete or being processed"
    // future TODO: create partial manifest
    res.status(202);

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
}

// IMPORTANT: writeToFile must only be called once per {clientId, success} per invocation of checkBulkStatus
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
