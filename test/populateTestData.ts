//@ts-nocheck
const { db, client } = require('../src/database/connection');
const { createBulkSubmissionStatus } = require('../src/database/dbOperations');
const testSubmissionStatuses = require('./fixtures/testSubmissionStatus.json');
const testStatuses = require('./fixtures/testBulkStatus.json');
const testNdjsonStatuses = require('./fixtures/testNdjsonStatus.json');
const testOperationOutcome = require('./fixtures/fhir-resources/testOperationOutcome.json');
import { importQueue } from '../src/queue/importQueue';
import { deleteQueue } from '../src/queue/deleteQueue';
import { collectDataQueue } from '../src/queue/collectDataQueue';
const { execQueue } = require('../src/queue/execQueue');
import ndjsonQueue from '../src/queue/ndjsonProcessQueue';
import { bulkSubmitFinalizationQueue } from '../src/queue/bulkSubmitFinalizationQueue';
import { closeRedisConnection } from '../src/server/redisClient';
const fs = require('fs');

const createTestResource = async (data, resourceType) => {
  const collection = db.collection(resourceType);
  await collection.insertOne(data);
  return { id: data.id, url: data.url };
};
//clean up db after test
async function cleanUpDb() {
  await db.dropDatabase();
  await client.close();
}

async function cleanUpTest() {
  if (!!client.topology && client.topology.isConnected()) await cleanUpDb();

  const dirsToRemove = [
    './tmp/testid',
    './tmp/COMPLETED_REQUEST',
    './tmp/COMPLETED_REQUEST_WITH_RESOURCE_COUNT',
    './tmp/COMPLETED_REQUEST_WITH_RESOURCE_ERRORS',
    './tmp/INVALID_ID',
    './tmp/ERROR_REQUEST',
    './tmp/KNOWN_ERROR_REQUEST',
    './tmp/UNKNOWN_ERROR_REQUEST'
  ];
  for (const dir of dirsToRemove) {
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true });
    }
  }
  await importQueue.close();
  await ndjsonQueue.close();
  await execQueue.close();
  await deleteQueue.close();
  await collectDataQueue.close();
  await bulkSubmitFinalizationQueue.close();
  await closeRedisConnection();
}

const testSetup = async testfixtureList => {
  await client.connect();

  const result = testfixtureList.map(async x => {
    return await createTestResource(x, x.resourceType);
  });
  await Promise.all(result);
};
const bulkStatusSetup = async () => {
  await client.connect();
  const submitter = { value: 'submitter' };
  const submissions = await Promise.all(
    testSubmissionStatuses.map(({ submissionId, status }) =>
      createBulkSubmissionStatus(submitter, submissionId, { code: status }, '4_0_1')
    )
  );
  const clientIds = new Map(submissions.map(({ submissionId, id }) => [submissionId, id]));
  const promises = testStatuses.map(async status => {
    // Each fixture uses the submission ID as its manifest ID so file fixtures can use a stable path.
    await createTestResource({ ...status, clientId: clientIds.get(status.id) }, 'bulkImportStatuses');
  });
  const ndjsonStatus = testNdjsonStatuses.map(async ndjsonStatus => {
    await createTestResource(ndjsonStatus, 'ndjsonStatuses');
  });
  await Promise.all(promises);
  await Promise.all(ndjsonStatus);
  return clientIds;
};

const clientFileSetup = async () => {
  fs.mkdirSync('./tmp/testid', { recursive: true });
  try {
    fs.writeFileSync('./tmp/testid/OperationOutcome.ndjson', JSON.stringify(testOperationOutcome));
  } catch (err) {
    console.error(err);
  }
};
module.exports = { testSetup, cleanUpDb, cleanUpTest, bulkStatusSetup, createTestResource, clientFileSetup };
