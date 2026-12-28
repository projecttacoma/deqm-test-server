//@ts-nocheck
const supertest = require('supertest');
const { buildConfig } = require('../../src/config/profileConfig');
const { initialize } = require('../../src/server/server');
const paramOneInput = require('../fixtures/fhir-resources/parameters/paramOneInput.json');
const paramStatus = require('../fixtures/fhir-resources/parameters/paramStatus.json');
const paramNoInput = require('../fixtures/fhir-resources/parameters/paramNoInput.json');
const paramPastComplete = require('../fixtures/fhir-resources/parameters/paramPastComplete.json');
const paramReplace = require('../fixtures/fhir-resources/parameters/paramReplace.json');
const { SINGLE_AGENT_PROVENANCE } = require('../fixtures/provenanceFixtures');
const { client, db } = require('../../src/database/connection');
const dbOperations = require('../../src/database/dbOperations');
const {
  addNdjsonSuccessfulResource,
  addPendingBulkImportRequest,
  createNdjsonStatus,
  getBulkSubmissionStatus,
  initializeBulkFileCount,
  updateResource
} = dbOperations;
const { cleanUpDb, cleanUpTest } = require('../populateTestData');

jest.mock('../../src/queue/importQueue', () => ({
  importQueue: {
    createJob: jest.fn(),
    close: jest.fn().mockResolvedValue(undefined)
  }
}));

const { importQueue } = require('../../src/queue/importQueue');

let server;
let job;

function getSubmittedStatus({ parameter }) {
  const { valueIdentifier } = parameter.find(p => p.name === 'submitter');
  const { valueString } = parameter.find(p => p.name === 'submissionId');
  return getBulkSubmissionStatus(valueIdentifier, valueString);
}

describe('Testing $bulk-submit', () => {
  beforeEach(async () => {
    job = {
      retries: jest.fn(),
      backoff: jest.fn(),
      save: jest.fn().mockResolvedValue({ id: 'test-import-job' })
    };
    importQueue.createJob.mockReturnValue(job);

    const config = buildConfig();
    server = initialize(config);
    await client.connect();
  });

  it('Returns 200 and queues manifest retrieval for a valid request', async () => {
    await supertest(server.app)
      .post('/4_0_1/$bulk-submit')
      .send(paramOneInput)
      .set('Accept', 'application/json+fhir')
      .set('content-type', 'application/json+fhir')
      .set('x-provenance', JSON.stringify(SINGLE_AGENT_PROVENANCE))
      .expect(200);

    const submission = await getSubmittedStatus(paramOneInput);
    expect(importQueue.createJob).toHaveBeenCalledTimes(1);
    expect(importQueue.createJob).toHaveBeenCalledWith({
      submissionClientId: submission.id,
      manifestUrl: 'http://www.exampleFHIRServer.com/bulkstatus/5b19c9e9-06c3-4a53-a5c7-c73366173773',
      providerBaseUrl: 'http://www.exampleFHIRServer.com',
      replacesManifestUrl: undefined
    });
    expect(job.save).toHaveBeenCalledTimes(1);
  });

  it('Returns 200 and queues manifest replacement', async () => {
    await supertest(server.app)
      .post('/4_0_1/$bulk-submit')
      .send(paramReplace)
      .set('Accept', 'application/json+fhir')
      .set('content-type', 'application/json+fhir')
      .set('x-provenance', JSON.stringify(SINGLE_AGENT_PROVENANCE))
      .expect(200);
    const submission = await getSubmittedStatus(paramReplace);
    expect(importQueue.createJob).toHaveBeenCalledTimes(1);
    expect(importQueue.createJob).toHaveBeenCalledWith({
      submissionClientId: submission.id,
      manifestUrl: 'http://www.exampleFHIRServer.com/bulkstatus/updated',
      providerBaseUrl: 'http://www.exampleFHIRServer.com',
      replacesManifestUrl: 'http://www.exampleFHIRServer.com/bulkstatus/toReplace'
    });
    expect(job.save).toHaveBeenCalledTimes(1);
  });

  it('Returns 200 on submission status update', async () => {
    await supertest(server.app)
      .post('/4_0_1/$bulk-submit')
      .send(paramStatus)
      .set('Accept', 'application/json+fhir')
      .set('content-type', 'application/json+fhir')
      .set('x-provenance', JSON.stringify(SINGLE_AGENT_PROVENANCE))
      .expect(200);
  });

  it('Retries stop cleanup and discards only resources owned by the submission', async () => {
    const post = body =>
      supertest(server.app)
        .post('/4_0_1/$bulk-submit')
        .send(body)
        .set('Accept', 'application/json+fhir')
        .set('content-type', 'application/json+fhir')
        .set('x-provenance', JSON.stringify(SINGLE_AGENT_PROVENANCE));
    await post(paramOneInput).expect(200);
    const submission = await getSubmittedStatus(paramOneInput);
    const manifests = await db.collection('bulkImportStatuses').find({ clientId: submission.id }).toArray();
    const secondManifestId = await addPendingBulkImportRequest(
      submission.id,
      'http://example.com/second-manifest',
      'http://example.com'
    );
    const fileUrl = 'http://example.com/file.ndjson';
    const manifestId = manifests[0].id;
    const importManifest = {
      transactionTime: new Date().toISOString(),
      requiresAccessToken: false,
      output: [{ url: fileUrl }],
      error: []
    };
    await initializeBulkFileCount(manifestId, 1, -1, importManifest);
    await initializeBulkFileCount(secondManifestId, 1, -1, importManifest);
    await createNdjsonStatus(manifestId, fileUrl, []);
    for (const id of ['discard', 'updated']) {
      await addNdjsonSuccessfulResource(manifestId, fileUrl, 'Patient', id);
      await updateResource(id, { resourceType: 'Patient', id }, 'Patient', manifestId + fileUrl);
    }
    await updateResource(
      'unrecorded',
      { resourceType: 'Observation', id: 'unrecorded', status: 'final', code: { text: 'Test observation' } },
      'Observation',
      manifestId + fileUrl
    );
    await updateResource(
      'updated',
      { resourceType: 'Patient', id: 'updated', active: true },
      'Patient',
      'another-file'
    );
    await db.collection('Patient').insertOne({ resourceType: 'Patient', id: 'legacy' });
    await createNdjsonStatus(secondManifestId, fileUrl, []);
    await addNdjsonSuccessfulResource(secondManifestId, fileUrl, 'Patient', 'legacy');
    await addNdjsonSuccessfulResource(secondManifestId, fileUrl, 'Patient', 'discard-second');
    await updateResource(
      'discard-second',
      { resourceType: 'Patient', id: 'discard-second' },
      'Patient',
      secondManifestId + fileUrl
    );

    const stopped = { name: 'submissionStatus', valueCoding: { code: 'stopped' } };
    const stopRequest = { ...paramOneInput, parameter: [...paramOneInput.parameter, stopped] };
    const invalidStop = await post({
      ...stopRequest,
      parameter: stopRequest.parameter.filter(p => p.name !== 'fhirBaseUrl')
    }).expect(400);
    expect(invalidStop.body.issue[0].details.text).toBe('Request must include a fhirBaseUrl parameter.');
    expect((await getSubmittedStatus(paramOneInput)).status).toBe('in-progress');
    expect((await db.collection('Patient').distinct('id')).sort()).toEqual([
      'discard',
      'discard-second',
      'legacy',
      'updated'
    ]);

    const cleanup = jest
      .spyOn(dbOperations, 'deleteBulkSubmissionResources')
      .mockRejectedValueOnce(new Error('Temporary cleanup failure'));
    try {
      await post(stopRequest).expect(500);
    } finally {
      cleanup.mockRestore();
    }
    expect((await getSubmittedStatus(paramOneInput)).status).toBe('stopped');
    expect(await db.collection('Patient').countDocuments({ id: 'discard' })).toBe(1);

    await post(stopRequest).expect(200);

    expect((await getSubmittedStatus(paramOneInput)).status).toBe('stopped');
    const statusPath = `/4_0_1/bulkstatus/${submission.id}`;
    await supertest(server.app)
      .post('/4_0_1/$bulk-submit-status')
      .send({
        resourceType: 'Parameters',
        parameter: paramOneInput.parameter.filter(p => p.name === 'submitter' || p.name === 'submissionId')
      })
      .set('Content-Type', 'application/json+fhir')
      .expect(202)
      .expect('Content-Location', `${process.env.BASE_URL}${statusPath}`);
    const stoppedResponse = await supertest(server.app)
      .get(statusPath)
      .expect(410)
      .expect('Content-Type', /application\/fhir\+json/);
    expect(stoppedResponse.headers['retry-after']).toBeUndefined();
    expect(stoppedResponse.body.resourceType).toBe('OperationOutcome');
    expect(stoppedResponse.body.issue[0]).toMatchObject({
      severity: 'error',
      code: 'Deleted',
      details: { text: `Submission ${submission.submissionId} was stopped.` }
    });
    expect(importQueue.createJob).toHaveBeenCalledTimes(1);
    expect((await db.collection('Patient').distinct('id')).sort()).toEqual(['legacy', 'updated']);
    expect(await db.collection('Observation').countDocuments({ id: 'unrecorded' })).toBe(0);
    await post({
      ...paramOneInput,
      parameter: paramOneInput.parameter
        .filter(p => p.name === 'submitter' || p.name === 'submissionId')
        .concat({ name: 'submissionStatus', valueCoding: { code: 'completed' } })
    }).expect(400);
    await post(paramOneInput).expect(400);
  });

  it('Records a stop without a manifest or a queued import job', async () => {
    const parameters = paramOneInput.parameter
      .filter(p => p.name === 'submitter' || p.name === 'submissionId')
      .concat({ name: 'submissionStatus', valueCoding: { code: 'stopped' } });
    const request = { resourceType: 'Parameters', parameter: parameters };
    await supertest(server.app)
      .post('/4_0_1/$bulk-submit')
      .send(request)
      .set('Accept', 'application/json+fhir')
      .set('content-type', 'application/json+fhir')
      .expect(200);

    expect((await getSubmittedStatus(request)).status).toBe('stopped');
    expect(importQueue.createJob).not.toHaveBeenCalled();
  });

  it('Returns 400 on missing manifestUrl', async () => {
    await supertest(server.app)
      .post('/4_0_1/$bulk-submit')
      .send(paramNoInput)
      .set('Accept', 'application/json+fhir')
      .set('content-type', 'application/json+fhir')
      .set('x-provenance', JSON.stringify(SINGLE_AGENT_PROVENANCE))
      .expect(400)
      .then(response => {
        expect(response.body.resourceType).toEqual('OperationOutcome');
        expect(response.body.issue[0].details.text).toEqual(
          'Request must include a manifestUrl parameter or appropriate submission status.'
        );
      });
  });

  it('Returns 400 for updating an already complete submission', async () => {
    await supertest(server.app)
      .post('/4_0_1/$bulk-submit')
      .send(paramStatus)
      .set('Accept', 'application/json+fhir')
      .set('content-type', 'application/json+fhir')
      .set('x-provenance', JSON.stringify(SINGLE_AGENT_PROVENANCE));

    // send manifest with the same submitter/submission id on already complete status
    await supertest(server.app)
      .post('/4_0_1/$bulk-submit')
      .send(paramPastComplete)
      .set('Accept', 'application/json+fhir')
      .set('content-type', 'application/json+fhir')
      .set('x-provenance', JSON.stringify(SINGLE_AGENT_PROVENANCE))
      .expect(400)
      .then(response => {
        expect(response.body.resourceType).toEqual('OperationOutcome');
        expect(response.body.issue[0].details.text).toEqual(
          'Request applies a submission update to existing completed submission'
        );
      });
  });

  afterEach(async () => {
    jest.clearAllMocks();
    await cleanUpDb();
  });

  afterAll(async () => {
    await cleanUpTest();
  });
});
