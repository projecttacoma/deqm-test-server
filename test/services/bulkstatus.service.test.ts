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

async function getSeparateStatusPollPath(request, submissionId) {
  const kickoff = await request
    .post('/4_0_1/$bulk-submit-status')
    .set('Accept', 'application/json+fhir')
    .set('Content-Type', 'application/json+fhir')
    .set('Prefer', 'respond-async,separate-export-status')
    .send({
      resourceType: 'Parameters',
      parameter: [
        { name: 'submitter', valueIdentifier: { value: 'submitter' } },
        { name: 'submissionId', valueString: submissionId }
      ]
    })
    .expect(202)
    .expect('Preference-Applied', 'respond-async,separate-export-status');
  const pollUrl = kickoff.headers['content-location'];
  expect(pollUrl).toMatch(/\?ses=true$/);
  return pollUrl.replace(`${process.env.BASE_URL}/`, '/');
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
      await supertest(server.app)
        .get(`/4_0_1/bulkstatus/${clientIds.get('PENDING_REQUEST')}`)
        .expect(202)
        .then(response => {
          expect(response.headers['retry-after']).toEqual('120');
        });
    });

    it('returns 202 status for in progress request', async () => {
      await supertest(server.app)
        .get(`/4_0_1/bulkstatus/${clientIds.get('IN_PROGRESS')}`)
        .expect(202)
        .then(response => {
          expect(response.headers['retry-after']).toEqual('120');
        });
    });

    it('returns in-progress job status in the header on the negotiated polling URL', async () => {
      const request = supertest(server.app);
      const separatePollPath = await getSeparateStatusPollPath(request, 'PENDING_REQUEST');
      await request.get(separatePollPath).expect(200).expect('X-Export-Status', '202');
      const standardPoll = await request.get(`/4_0_1/bulkstatus/${clientIds.get('PENDING_REQUEST')}`).expect(202);
      expect(standardPoll.headers['x-export-status']).toBeUndefined();
    });

    it('returns 200 status for completed request and populated output.ndjson', async () => {
      const response = await supertest(server.app)
        .get(`/4_0_1/bulkstatus/${clientIds.get('COMPLETED_REQUEST')}`)
        .expect(200);
      expect(response.headers['content-type']).toEqual('application/json; charset=utf-8');
      expect(response.body).toBeDefined();
      expect(response.body.outcome[0].url).toBeDefined();
      const ndjsonResponse = await supertest(server.app).get('/4_0_1/file/COMPLETED_REQUEST/output.ndjson').expect(200);
      expect(ndjsonResponse.text.includes('informational')).toBeTruthy();
    });

    it('returns the same file every time the poll url is hit', async () => {
      const request = supertest(server.app);
      const statusPath = `/4_0_1/bulkstatus/${clientIds.get('COMPLETED_REQUEST')}`;
      const filePath = '/4_0_1/file/COMPLETED_REQUEST/output.ndjson';

      await request.get(statusPath).expect(200);
      const initialFile = await request.get(filePath).expect(200);
      const outcomes = initialFile.text.split('\r\n').map(line => JSON.parse(line));
      expect(outcomes).toHaveLength(2);

      for (let i = 0; i < 3; i++) {
        await request.get(statusPath).expect(200);
        const updatedFile = await request.get(filePath).expect(200);
        expect(updatedFile.text).toBe(initialFile.text);
      }
    });

    it('returns 200 status and populated errors.ndjson when $bulk-submit failed', async () => {
      const response = await supertest(server.app)
        .get(`/4_0_1/bulkstatus/${clientIds.get('ERROR_REQUEST')}`)
        .expect(200);
      expect(response.headers['content-type']).toEqual('application/json; charset=utf-8');
      expect(response.body).toBeDefined();
      expect(response.body.outcome[0].url).toBeDefined();
      const ndjsonResponse = await supertest(server.app).get('/4_0_1/file/ERROR_REQUEST/errors.ndjson').expect(200);
      expect(ndjsonResponse.text.includes('fatal')).toBeTruthy();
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

      const request = supertest(server.app);
      const pollUrl = `/4_0_1/bulkstatus/${submission.id}`;
      const failure = await request
        .get(pollUrl)
        .expect(500)
        .expect('Content-Type', /application\/fhir\+json/);
      expect(failure.body.resourceType).toBe('OperationOutcome');
      const separatePollPath = await getSeparateStatusPollPath(request, submission.submissionId);
      const separate = await request
        .get(separatePollPath)
        .expect(200)
        .expect('X-Export-Status', '500')
        .expect('Content-Type', /application\/fhir\+json/);
      expect(separate.body).toEqual(failure.body);
      expect((await getBulkSubmissionStatusById(submission.id)).finalManifest).toBe(null);
      expect(await claimBulkSubmissionFinalization(submission.id)).toBe(false);
    });

    it('returns 200 status for completed request but with one failed outcome', async () => {
      const response = await supertest(server.app)
        .get(`/4_0_1/bulkstatus/${clientIds.get('COMPLETED_REQUEST_WITH_RESOURCE_ERRORS')}`)
        .expect(200);
      expect(response.headers['content-type']).toEqual('application/json; charset=utf-8');
      expect(response.body).toBeDefined();
      expect(response.body.outcome[0].url).toBeDefined();
      const ndjsonResponse = await supertest(server.app)
        .get('/4_0_1/file/COMPLETED_REQUEST_WITH_RESOURCE_ERRORS/errors.ndjson')
        .expect(200);
      expect(ndjsonResponse.text.includes('error')).toBeTruthy();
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
