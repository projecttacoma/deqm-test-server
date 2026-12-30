//@ts-nocheck
const supertest = require('supertest');
const { bulkStatusSetup, cleanUpTest } = require('../populateTestData');
const { buildConfig } = require('../../src/config/profileConfig');
const { initialize } = require('../../src/server/server');
const { processDataIfFinalized } = require('../../src/services/bulkstatus.service');
const {
  addPendingBulkImportRequest,
  claimBulkSubmissionFinalization,
  createBulkSubmissionStatus,
  failBulkImportRequest,
  getBulkSubmissionStatusById
} = require('../../src/database/dbOperations');

let server;
let clientIds;

function relativizeUrl(fullUrl: string) {
  return fullUrl.replace(`${process.env.BASE_URL}/`, '/');
}

function parseNdjson(body: string) {
  return body
    .trimEnd()
    .split(/\r?\n/)
    .map(line => JSON.parse(line));
}

async function invokeBulkSubmitStatus(submissionId: string, separateExportStatus: boolean) {
  return await supertest(server.app)
    .post('/4_0_1/$bulk-submit-status')
    .set('Accept', 'application/json+fhir')
    .set('Content-Type', 'application/json+fhir')
    .set('Prefer', `respond-async${separateExportStatus ? ',separate-export-status' : ''}`)
    .send({
      resourceType: 'Parameters',
      parameter: [
        { name: 'submitter', valueIdentifier: { value: 'submitter' } },
        { name: 'submissionId', valueString: submissionId }
      ]
    });
}

async function callBulkSubmitStatus(submissionId: string) {
  const bssWithoutSes = await invokeBulkSubmitStatus(submissionId, false);
  expect(bssWithoutSes.status).toBe(202);

  const plainPollUrl = bssWithoutSes.headers['content-location'];

  const bssWithSes = await invokeBulkSubmitStatus(submissionId, true);
  expect(bssWithSes.status).toBe(202);
  expect(bssWithSes.headers['preference-applied']).toBe('respond-async,separate-export-status');

  const sesPollUrl = bssWithSes.headers['content-location'];
  expect(sesPollUrl).toMatch(/\?ses=true$/);
  expect(plainPollUrl + '?ses=true').toBe(sesPollUrl);
  return { plainPollUrl: relativizeUrl(plainPollUrl), sesPollUrl: relativizeUrl(sesPollUrl) };
}

async function callBulkSubmitPollingUrls(
  { plainPollUrl, sesPollUrl }: { plainPollUrl: string; sesPollUrl: string },
  expectedJobStatus: number
) {
  const request = supertest(server.app);

  const plainPoll = await request.get(plainPollUrl).expect(expectedJobStatus);
  expect(plainPoll.headers['x-export-status']).toBeUndefined();

  const sesPoll = await request.get(sesPollUrl).expect(200).expect('X-Export-Status', String(expectedJobStatus));
  return { plainPoll, sesPoll };
}

describe('bulkstatus.service', () => {
  beforeAll(async () => {
    const config = buildConfig();
    server = initialize(config);
    clientIds = await bulkStatusSetup();

    // generate the final manifest "live" for the ones that are completed
    for (const id of clientIds.keys()) {
      await processDataIfFinalized(clientIds.get(id));
    }
  });

  describe('checkBulkStatus logic', () => {
    it('returns 202 status for pending request', async () => {
      const pollUrls = await callBulkSubmitStatus('PENDING_REQUEST');
      const { plainPoll, sesPoll } = await callBulkSubmitPollingUrls(pollUrls, 202);
      expect(plainPoll.headers['retry-after']).toEqual('120');
      expect(plainPoll.headers['cache-control']).toEqual('no-store');
      expect(sesPoll.headers['retry-after']).toEqual('120');
      expect(sesPoll.headers['cache-control']).toEqual('no-store');
    });

    it('returns 202 status for in progress request', async () => {
      const pollUrls = await callBulkSubmitStatus('IN_PROGRESS');
      const { plainPoll, sesPoll } = await callBulkSubmitPollingUrls(pollUrls, 202);
      expect(plainPoll.headers['retry-after']).toEqual('120');
      expect(plainPoll.headers['cache-control']).toEqual('no-store');
      expect(sesPoll.headers['retry-after']).toEqual('120');
      expect(sesPoll.headers['cache-control']).toEqual('no-store');
    });

    it('returns 200 status for completed request and populated output.ndjson', async () => {
      const pollUrls = await callBulkSubmitStatus('COMPLETED_REQUEST');
      const { plainPoll, sesPoll } = await callBulkSubmitPollingUrls(pollUrls, 200);
      expect(plainPoll.headers['content-type']).toEqual('application/json; charset=utf-8');
      expect(plainPoll.body).toBeDefined();
      expect(plainPoll.body.outcome[0].url).toBeDefined();
      expect(sesPoll.body).toEqual(plainPoll.body);
      const outcomePath = relativizeUrl(plainPoll.body.outcome[0].url);
      expect(outcomePath).toEqual('/4_0_1/file/COMPLETED_REQUEST/output.ndjson');
      const ndjsonResponse = await supertest(server.app).get(outcomePath).expect(200);
      expect(parseNdjson(ndjsonResponse.text)).toContainEqual(
        expect.objectContaining({
          resourceType: 'OperationOutcome',
          issue: [
            { severity: 'information', code: 'informational', details: { text: 'Successfully processed 3 rows.' } }
          ]
        })
      );
    });

    it('returns the same file every time the poll url is hit', async () => {
      const request = supertest(server.app);
      const statusPath = `/4_0_1/bulkstatus/${clientIds.get('COMPLETED_REQUEST')}`;
      const filePath = '/4_0_1/file/COMPLETED_REQUEST/output.ndjson';

      await request.get(statusPath).expect(200);
      const initialFile = await request.get(filePath).expect(200);
      const outcomes = parseNdjson(initialFile.text);
      expect(outcomes).toHaveLength(2);

      for (let i = 0; i < 3; i++) {
        await request.get(statusPath).expect(200);
        const updatedFile = await request.get(filePath).expect(200);
        expect(updatedFile.text).toBe(initialFile.text);
      }
    });

    it('returns 200 status and populated errors.ndjson when $bulk-submit failed', async () => {
      const pollUrls = await callBulkSubmitStatus('ERROR_REQUEST');
      const { plainPoll, sesPoll } = await callBulkSubmitPollingUrls(pollUrls, 200);
      expect(plainPoll.headers['content-type']).toEqual('application/json; charset=utf-8');
      expect(plainPoll.body).toBeDefined();
      expect(plainPoll.body.outcome[0].url).toBeDefined();
      expect(sesPoll.body).toEqual(plainPoll.body);
      const outcomePath = relativizeUrl(plainPoll.body.outcome[0].url);
      expect(outcomePath).toEqual('/4_0_1/file/ERROR_REQUEST/errors.ndjson');
      const ndjsonResponse = await supertest(server.app).get(outcomePath).expect(200);
      expect(parseNdjson(ndjsonResponse.text)).toMatchObject([
        {
          resourceType: 'OperationOutcome',
          issue: [{ severity: 'fatal', code: 'transient', details: { text: 'Error Occurred!' } }]
        }
      ]);
    });

    it('stores a terminal error when the only manifest fails before retrieval', async () => {
      const submission = await createBulkSubmissionStatus(
        { value: 'submitter' },
        'MANIFEST_RETRIEVAL_FAILED',
        { code: 'completed' },
        '4_0_1'
      );
      const manifestId = await addPendingBulkImportRequest(
        submission.id,
        'http://example.com/manifest',
        'http://example.com'
      );
      await failBulkImportRequest(manifestId, new Error('Manifest unavailable'));
      await processDataIfFinalized(submission.id);

      const pollUrls = await callBulkSubmitStatus(submission.submissionId);
      const { plainPoll, sesPoll } = await callBulkSubmitPollingUrls(pollUrls, 500);
      expect(plainPoll.headers['content-type']).toEqual('application/fhir+json; charset=utf-8');
      expect(sesPoll.headers['content-type']).toEqual('application/fhir+json; charset=utf-8');
      expect(plainPoll.body).toBeDefined();
      expect(plainPoll.body.resourceType).toBe('OperationOutcome');
      expect(sesPoll.body).toEqual(plainPoll.body);
      expect((await getBulkSubmissionStatusById(submission.id)).finalManifest).toBe(null);
      expect(await claimBulkSubmissionFinalization(submission.id)).toBe(false);
    });

    it('returns 200 status for completed request but with one failed outcome', async () => {
      const pollUrls = await callBulkSubmitStatus('COMPLETED_REQUEST_WITH_RESOURCE_ERRORS');
      const { plainPoll, sesPoll } = await callBulkSubmitPollingUrls(pollUrls, 200);
      expect(plainPoll.headers['content-type']).toEqual('application/json; charset=utf-8');
      expect(plainPoll.body).toBeDefined();
      expect(plainPoll.body.outcome[0].url).toBeDefined();
      expect(sesPoll.body).toEqual(plainPoll.body);
      const outcomePath = relativizeUrl(plainPoll.body.outcome[0].url);
      expect(outcomePath).toEqual('/4_0_1/file/COMPLETED_REQUEST_WITH_RESOURCE_ERRORS/errors.ndjson');
      const ndjsonResponse = await supertest(server.app).get(outcomePath).expect(200);
      expect(parseNdjson(ndjsonResponse.text)).toContainEqual(
        expect.objectContaining({
          resourceType: 'OperationOutcome',
          issue: [{ severity: 'error', code: 'processing', details: { text: 'Test error message' } }]
        })
      );
    });

    it('returns 404 status for request with unknown ID', async () => {
      await supertest(server.app)
        .get('/4_0_1/bulkstatus/INVALID_ID')
        .expect(404)
        .then(response => {
          expect(response.body.issue[0].code).toEqual('NotFound');
          expect(response.body.issue[0].details.text).toEqual('Could not find submission with id: INVALID_ID');
        });
    });
  });

  describe('Dynamic X-Progress logic', () => {
    test('check X-Progress header calculates percent complete when only file counts are available', async () => {
      await supertest(server.app)
        .get(`/4_0_1/bulkstatus/${clientIds.get('PENDING_REQUEST_WITH_FILE_COUNT')}`)
        .expect(202)
        .then(response => {
          // request contains total file count: 100 and exported file count: 10
          expect(response.headers['x-progress']).toEqual('90.00% Done');
        });
    });

    test('check X-Progress header calculates percent complete using resource count when available', async () => {
      await supertest(server.app)
        .get(`/4_0_1/bulkstatus/${clientIds.get('PENDING_REQUEST_WITH_RESOURCE_COUNT')}`)
        .expect(202)
        .then(response => {
          // request contains total resource count: 500 and exported resource count: 200
          expect(response.headers['x-progress']).toEqual('60.00% Done');
        });
    });
  });
  afterAll(cleanUpTest);
});
