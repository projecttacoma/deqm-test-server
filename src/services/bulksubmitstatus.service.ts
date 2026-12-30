import { getBulkSubmissionStatus } from '../database/dbOperations';
import { BadRequestError, NotFoundError } from '../util/errorUtils';
import logger from '../server/logger';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function bulkSubmitStatus(req: any, res: any) {
  const requestParams: fhir4.Parameters = req.body;

  if (!requestParams.parameter) {
    throw new BadRequestError('$bulk-submit-status endpoint requires a FHIR Parameters resource request body.');
  }

  const submissionId: string | undefined = requestParams.parameter.find(p => p.name === 'submissionId')?.valueString;
  const submitter: fhir4.Identifier | undefined = requestParams.parameter.find(
    p => p.name === 'submitter'
  )?.valueIdentifier;

  if (!submissionId) {
    throw new BadRequestError(
      '$bulk-submit-status endpoint requires a FHIR Parameters resource request body with a submissionId string parameter.'
    );
  }

  if (!submitter || !submitter.value) {
    throw new BadRequestError(
      '$bulk-submit-status endpoint requires a FHIR Parameters resource request body with a submitter Identifier parameter.'
    );
  }

  const submissionStatus = await getBulkSubmissionStatus(submitter, submissionId);
  if (!submissionStatus) {
    throw new NotFoundError(`Could not find submission request with id: ${submissionId}`);
  }
  const clientId = submissionStatus.id;
  logger.debug(
    `Retrieved the following submission status entry for client: ${clientId}. ${JSON.stringify(submissionStatus)}`
  );

  const prefer: string | null = req.header('Prefer');
  // SHOULD include "respond-async", but the data consumer MAY process the request as if it was supplied
  if (
    prefer
      ?.toLowerCase()
      .split(',')
      .map(s => s.trim())
      .includes('separate-export-status')
  ) {
    // "A Data Provider MAY also provide a second Prefer header value of separate-export-status,
    // so the combined Prefer header for the kick-off request is `Prefer: respond-async,separate-export-status`.
    // If this header is included by a Data Provider and is supported, the Data Consumer indicates this with a Preference-Applied header"

    // because there are no requirements on the polling URL, we can use query params for "state", rather than store it in the DB
    res.setHeader(
      'Content-Location',
      `${process.env.BASE_URL}/${req.params.base_version}/bulkstatus/${clientId}?ses=true`
    );

    // "the response SHALL include the header Preference-Applied with values of respond-async and separate-export-status"
    res.setHeader('Preference-Applied', `respond-async,separate-export-status`);
  } else {
    res.setHeader('Content-Location', `${process.env.BASE_URL}/${req.params.base_version}/bulkstatus/${clientId}`);
  }

  res.status(202);
  return;
}
