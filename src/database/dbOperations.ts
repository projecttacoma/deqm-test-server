import { db } from './connection';
import logger from '../server/logger';
import supportedResources from '../server/supportedResources';
import { Document, Filter } from 'mongodb';
import { createManifestHash, createSubmissionHash } from '../util/baseUtils';
import { BadRequestError } from '../util/errorUtils';
import { CollectDataOutputFile } from '../operations/collectData';

export enum CollectDataRequestStatus {
  Queued = 'Queued',
  Preparing = 'Preparing',
  Collecting = 'Collecting',
  Completed = 'Completed',
  Failed = 'Failed'
}

export interface CollectDataStatus {
  id: string;
  request: string;
  status: CollectDataRequestStatus;
  transactionTime: string;
  output?: CollectDataOutputFile[];
  error?: string;
}

export interface CollectDataQuery {
  id: string;
  jobId: string;
  url: string;
  status: 'Pending' | 'Completed' | 'Failed';
  error?: string;
}

// Created from bulk export output manifest description:
// https://build.fhir.org/ig/HL7/bulk-data/export.html#response---output-manifest

export interface ExportManifest {
  transactionTime: string;
  request?: string;
  requiresAccessToken: boolean;
  outputOrganizedBy?: string;
  output: FileItem[];
  deleted?: FileItem[];
  error: FileItem[];
  link?: [{ relation: 'next'; url: string }];
  extension?: object;
}

// https://hl7.org/fhir/uv/bulkdata/4.0.0-202609-ballot/en/submit.html#response---output-manifest
export interface BulkSubmitStatusManifest {
  submissionId: string;
  manifestType?: string;
  transactionTime: string;
  requiresAccessToken: boolean;
  outputFormat?: string;
  outputOrganizedBy?: string;
  outputOrganizedByDetail?: string;
  output?: BulkSubmitStatusOutputFileItem[];
  deleted?: BulkSubmitStatusFileItem[];
  outcome?: BulkSubmitStatusOutcomeFileItem[];
  link?: [{ relation: 'next'; url: string }];
}

export interface FileItem {
  url: string;
  extension?: object;
  type?: string; // may not be present when using organizeOutputBy
  continuesInFile?: string;
  count?: number;
}

interface BulkSubmitStatusFileItem extends FileItem {
  extension?: never;
  fileSize?: number;
}

interface BulkSubmitStatusOutputFileItem extends BulkSubmitStatusFileItem {
  manifestUrl?: string;
}

interface BulkSubmitStatusOutcomeFileItem extends BulkSubmitStatusFileItem {
  manifestUrl: string;
  countSeverity?: { code: 'fatal' | 'error' | 'warning' | 'information' | 'success'; count: number }[];
}

export interface BulkImportStatus {
  id: string;
  clientId: string;
  status: 'In Progress' | 'Failed' | 'Completed';
  error: {
    code: number | null;
    message: string | null;
  };
  filesToExportCount: number;
  totalFileCount: number;
  resourcesToExportCount: number;
  totalResourceCount: number;
  failedOutcomes: string[];
  importManifest?: ExportManifest;
  manifestUrl: string;
  baseUrl: string;
  cancelled?: boolean;
  importJobIds: string[];
  ndjsonJobIds: string[];
}

export interface BulkSubmissionStatus {
  id: string;
  submissionId: string;
  fhirVersion: string; // aligns to `baseVersion` url parameter
  status: string; // the most recent state as provided by the Data Provider
  finalized: boolean; // false until Data Provider indicates complete submission, then all files loaded, then any processing complete
  finalManifest?: BulkSubmitStatusManifest;
}

// Halts all further incoming requests and signals that all requests have been received (so that status responses can finish)
export async function updateSubmissionStatus(
  submitter: fhir4.Identifier,
  submissionId: string,
  code: 'completed' | 'stopped'
) {
  const id = createSubmissionHash(submitter, submissionId);
  const status = (await getBulkSubmissionStatusById(id))?.status;
  if ((status === 'completed' || status === 'stopped') && status !== code) {
    throw new BadRequestError(`Request applies a submission update to existing ${status} submission`);
  }

  logger.debug(`Updating status to "${code}" for ${id}`);
  const collection = db.collection('bulkSubmissionStatuses');
  await collection.findOneAndUpdate(
    { id },
    {
      $set: {
        submissionId,
        status: code
      }
    },
    { upsert: true }
  );
  return id;
}

// Gets existing submission status
export async function getBulkSubmissionStatus(
  submitter: fhir4.Identifier,
  submissionId: string
): Promise<BulkSubmissionStatus | undefined> {
  const id = createSubmissionHash(submitter, submissionId);
  logger.debug(`Searching database for bulkSubmissionStatus ${id}`);
  return getBulkSubmissionStatusById(id);
}

// Create new bulk submission status
export async function createBulkSubmissionStatus(
  submitter: fhir4.Identifier,
  submissionId: string,
  submissionStatus: fhir4.Coding | undefined,
  fhirVersion: string
): Promise<BulkSubmissionStatus> {
  const data: BulkSubmissionStatus = {
    id: createSubmissionHash(submitter, submissionId),
    submissionId,
    status: submissionStatus?.code ?? 'in-progress',
    finalized: false,
    fhirVersion
  };

  const collection = db.collection('bulkSubmissionStatuses');

  logger.debug(`Inserting bulkSubmissionStatus ${data.id} into database`);

  await collection.insertOne(data as Document);

  return data;
}

export async function claimBulkSubmissionFinalization(id: string) {
  // this is intended to be an "atomic" update so even if two workers theoretically try to claim it,
  // the database will only allow one to complete
  const result = await db.collection('bulkSubmissionStatuses').updateOne(
    {
      id,
      status: { $in: ['completed', 'stopped'] },
      finalized: { $ne: true },
      finalManifest: { $exists: false },
      finalizing: { $ne: true }
    },
    { $set: { finalizing: true } }
  );

  return result.modifiedCount === 1;
}

export async function finalizeBulkSubmission(id: string, finalManifest: BulkSubmitStatusManifest) {
  const collection = db.collection('bulkSubmissionStatuses');
  await collection.findOneAndUpdate(
    { id, finalizing: true },
    {
      $set: {
        finalized: true,
        finalManifest
      },
      $unset: { finalizing: '' }
    }
  );
}

type StoredFhirResource = fhir4.FhirResource & { bulkImportFileId?: string };

const bulkImportFileIdExclusion = { bulkImportFileId: 0 };

/**
 * creates a new document in the specified collection
 * @param {Object} data the data of the document to be created
 * @param {string} resourceType type of desired resource, signifies collection resource is stored in
 * @returns {Object} an object with the id of the created document
 */
export async function createResource(data: StoredFhirResource, resourceType: string) {
  const collection = db.collection<StoredFhirResource>(resourceType);
  logger.debug(`Inserting ${resourceType}/${data.id} into database`);
  await collection.insertOne(data);
  return { id: data.id };
}

/**
 * searches the database for the desired resource and returns the data
 * @param {string} id id of desired resource
 * @param {string} resourceType type of desired resource, signifies collection resource is stored in
 * @returns {Object} the data of the found document
 */
export async function findResourceById(id: string, resourceType: string) {
  const collection = db.collection(resourceType);
  logger.debug(`Searching database for ${resourceType}/${id}`);
  return collection.findOne({ id }, { projection: bulkImportFileIdExclusion });
}

/**
 * searches the database for the one resource based on a mongo query and returns the data
 * @param {Object} query the mongo query to use
 * @param {string} resourceType type of desired resource, signifies collection resource is stored in
 * @returns {Object} the data of the found document
 */
export async function findOneResourceWithQuery(
  query: Filter<Document>,
  resourceType: string
): Promise<fhir4.FhirResource | null> {
  const collection = db.collection(resourceType);
  logger.debug(`Searching database for one ${resourceType} which matches query: ${JSON.stringify(query)}`);
  return collection.findOne<fhir4.FhirResource>(query, { projection: bulkImportFileIdExclusion });
}

/**
 * searches the database for all resources based on the mongo query and returns the data
 * @param {Object} query the mongo query to use
 * @param {string} resourceType type of desired resource, signifies collection resource is stored in
 * @returns {Promise<Array>} an array of found objects which match the input query
 */
export async function findResourcesWithQuery(
  query: Filter<Document>,
  resourceType: string
): Promise<fhir4.FhirResource[]> {
  const collection = db.collection(resourceType);
  logger.debug(`Searching database for all ${resourceType}s which match query: ${JSON.stringify(query)}`);
  return await collection.find<fhir4.FhirResource>(query, { projection: bulkImportFileIdExclusion }).toArray();
}

/**
 * searches the database for all resources based on the mongo query and returns just the list of ids
 * @param {Object} query the mongo query to use
 * @param {string} resourceType type of desired resource, signifies collection resource is stored in
 * @returns {Promise<Array<string>>} an array of found resource ids which match the input query
 */
export async function findResourceIdsWithQuery(query: Filter<Document>, resourceType: string) {
  const collection = db.collection(resourceType);
  logger.debug(`Searching database for all ${resourceType}s which match query: ${JSON.stringify(query)}`);
  return (await collection.find(query, { projection: { id: 1 } })).map(r => r.id).toArray();
}

/**
 * searches for a document and updates it if found, creates it if not
 * @param {string} id id of resource to be updated
 * @param {Object} data the updated data to add to/edit in the document
 * @param {string} resourceType the collection the document is in
 * @param {string} bulkImportFileId the NDJSON file that owns the imported resource, if supplied
 * @returns {string} the id of the updated/created document
 */
export async function updateResource(
  id: string,
  data: fhir4.FhirResource,
  resourceType: string,
  bulkImportFileId?: string
) {
  const collection = db.collection(resourceType);
  logger.debug(`Finding and updating ${resourceType}/${data.id} in database`);

  const replacement: StoredFhirResource = bulkImportFileId ? { ...data, bulkImportFileId } : data;
  const results = await collection.replaceOne({ id }, replacement, { upsert: true });

  // If the document cannot be created with the passed id, Mongo will throw an error
  // before here, so should be ok to just return the passed id
  // upsertedCount indicates that we have created a brand new document
  if (results.upsertedCount === 1) {
    return { id, created: true };
  }

  // value being present indicates an update, so set created flag to false
  return { id, created: false };
}

/**
 * searches for a document and updates it by pushing to existing
 * should not be called for document that doesn't exist or for data that doesn't already exist
 * @param {string} id id of resource to be updated
 * @param {Object} data the new data to push in the document
 * @param {string} resourceType the collection the document is in
 * @returns {string} the id of the updated/created document
 */
export async function pushToResource(id: string, data: fhir4.FhirResource, resourceType: string) {
  const collection = db.collection(resourceType);
  logger.debug(`Pushing data to ${resourceType}/${id} in database`);
  await collection.findOneAndUpdate({ id: id }, { $push: data as Document });
}

/**
 * searches the database for the desired resource and removes it from the db
 * @param {string} id id of resource to be removed
 * @param {string} resourceType type of desired resource, signifies collection resource is stored in
 * @returns {Object} an object containing deletedCount: the number of documents deleted
 */
export async function removeResource(id: string, resourceType: string) {
  const collection = db.collection(resourceType);
  logger.debug(`Removing ${resourceType}/${id} from database`);
  return collection.deleteOne({ id: id });
}

/**
 * Run an aggregation query on the database.
 * @param {Array} query Mongo aggregation pipeline array.
 * @param {string} resourceType The resource type (collection) to aggregate on.
 * @returns A promise that resolves to an array of aggregation results.
 */
export async function findResourcesWithAggregation(query: Document[], resourceType: string) {
  const collection = db.collection(resourceType);
  logger.debug(`Running aggregation query on ${resourceType}s with query: ${JSON.stringify(query)}`);
  return await collection
    .aggregate<Document & { data: fhir4.FhirResource[] }>([...query, { $project: { data: bulkImportFileIdExclusion } }])
    .toArray();
}

/**
 * Creates a status record before queueing an asynchronous collect-data request.
 */
export async function addPendingCollectDataRequest(id: string, request: string) {
  await db.collection<CollectDataStatus>('collectDataStatuses').insertOne({
    id,
    request,
    status: CollectDataRequestStatus.Queued,
    transactionTime: new Date().toISOString()
  });
  return id;
}

export async function getCollectDataStatus(id: string): Promise<CollectDataStatus | null> {
  return db.collection<CollectDataStatus>('collectDataStatuses').findOne({ id });
}

export async function startCollectDataRequest(id: string) {
  await db
    .collection<CollectDataStatus>('collectDataStatuses')
    .updateOne(
      { id },
      { $set: { status: CollectDataRequestStatus.Preparing, transactionTime: new Date().toISOString() } }
    );
}

export async function saveCollectDataQueries(jobId: string, queries: CollectDataQuery[]) {
  const collection = db.collection<CollectDataQuery>('collectDataQueries');
  // Restarted requests regenerate their queries and start progress again.
  await collection.deleteMany({ jobId });
  if (queries.length) await collection.insertMany(queries);
  await db
    .collection<CollectDataStatus>('collectDataStatuses')
    .updateOne({ id: jobId }, { $set: { status: CollectDataRequestStatus.Collecting } });
}

export async function completeCollectDataQuery(id: string) {
  await db.collection<CollectDataQuery>('collectDataQueries').updateOne({ id }, { $set: { status: 'Completed' } });
}

export async function failCollectDataQuery(id: string, error: unknown) {
  await db
    .collection<CollectDataQuery>('collectDataQueries')
    .updateOne({ id }, { $set: { status: 'Failed', error: error instanceof Error ? error.message : String(error) } });
}

export async function getCollectDataQueryCounts(jobId: string) {
  const counts = await db
    .collection<CollectDataQuery>('collectDataQueries')
    .aggregate<{ _id: string; count: number }>([
      { $match: { jobId } },
      { $group: { _id: '$status', count: { $sum: 1 } } }
    ])
    .toArray();
  return {
    total: counts.reduce((total, row) => total + row.count, 0),
    completed: counts.find(row => row._id === 'Completed')?.count ?? 0
  };
}

export async function completeCollectDataRequest(id: string, output: CollectDataOutputFile[]) {
  await db
    .collection<CollectDataStatus>('collectDataStatuses')
    .updateOne({ id }, { $set: { status: CollectDataRequestStatus.Completed, output } });
}

export async function failCollectDataRequest(id: string, error: unknown) {
  await db.collection<CollectDataStatus>('collectDataStatuses').updateOne(
    { id },
    {
      $set: { status: CollectDataRequestStatus.Failed, error: error instanceof Error ? error.message : String(error) }
    }
  );
}

/**
 * Called as a result of bulkImport request. Adds a new clientId to db
 * which can be queried to get updates on the status of the bulk import
 * @returns {string} the id of the manifest-specific bulk status
 */
export async function addPendingBulkImportRequest(clientId: string, manifestUrl: string, baseUrl: string) {
  // Reproducible ID assigned for this manifest for the requesting client
  const manifestId = createManifestHash(clientId, manifestUrl);

  const collection = db.collection('bulkImportStatuses');

  const manifestMatches = (await collection.find({ id: manifestId }).toArray()).length;
  if (manifestMatches > 0) {
    throw new BadRequestError(
      `Found an existing match for the passed clientId ${clientId} and manifest url ${manifestUrl}`
    );
  }

  const bulkImportStatus: BulkImportStatus = {
    id: manifestId,
    clientId: clientId,
    status: 'In Progress',
    error: {
      code: null,
      message: null
    },
    // Counts for calculating percent of exported files/resources
    filesToExportCount: -1,
    totalFileCount: -1,
    resourcesToExportCount: -1,
    totalResourceCount: -1,
    failedOutcomes: [],
    manifestUrl: manifestUrl,
    baseUrl: baseUrl,
    importJobIds: [],
    ndjsonJobIds: []
  };
  logger.debug(`Adding a bulkImportStatus for clientId ${clientId} with manifestId: ${manifestId}`);
  await collection.insertOne(bulkImportStatus);
  return manifestId;
}

export async function removePendingBulkImportRequest(manifestId: string) {
  await db.collection('bulkImportStatuses').deleteOne({
    id: manifestId,
    status: 'In Progress',
    importManifest: { $exists: false }
  });
}

/**
 * Updates the bulk import status entry for a successful import
 * @param {string} manifestId The ID for the bulkImportStatus entry
 */
export async function completeBulkImportRequest(manifestId: string) {
  const collection = db.collection('bulkImportStatuses');
  const update = {
    status: 'Completed'
  };
  logger.debug(`Completing bulkImportStatus for manifestId: ${manifestId}`);
  await collection.findOneAndUpdate({ id: manifestId }, { $set: update });
}

/**
 * Updates the bulk import status entry for a successful import
 * @param {string} manifestId The ID for the bulkImportStatus entry
 */
export async function failBulkImportRequest(manifestId: string, error: Error) {
  const collection = db.collection('bulkImportStatuses');
  const update = {
    status: 'Failed',
    error: {
      code: 500,
      message: error.message
    }
  };
  logger.debug(`Failing bulkImportStatus for manifestId: ${manifestId}`);
  await collection.findOneAndUpdate({ id: manifestId }, { $set: update });
}

/**
 * Pushes an array of error messages to a bulkstatus entry to later be converted to
 * OperationOutcomes and made accessible via ndjson file to requestor
 * @param {String} manifestId The id associated with the bulkImport request
 * @param {Array} failedOutcomes An array of strings with messages detailing why the resource failed import
 */
export async function pushBulkFailedOutcomes(manifestId: string, failedOutcomes: string[]) {
  const collection = db.collection('bulkImportStatuses');
  logger.debug(`Pushing failed outcomes to bulkImportStatus with manifestId: ${manifestId}`);
  await collection.findOneAndUpdate(
    { id: manifestId },
    { $push: { failedOutcomes: { $each: failedOutcomes } } as Document }
  );
}

/**
 * Pushes import job information for future lookup
 * @param {String} manifestId The id associated with the bulkImport request
 * @param {String} resourceId The id associated with the import job
 */
export async function pushImportJob(manifestId: string, importId: string) {
  const collection = db.collection('bulkImportStatuses');
  logger.debug(`Pushing import job id ${importId} to bulkImportStatus with manifestId: ${manifestId}`);
  await collection.findOneAndUpdate({ id: manifestId }, { $push: { importJobIds: importId } as Document });
}

/**
 * Pushes ndjson job information for future lookup
 * @param {String} manifestId The id associated with the bulkImport request
 * @param {String} ndjsonId The id associated with the ndjson job
 */
export async function pushNdjsonJobs(manifestId: string, ndjsonIds: string[]) {
  const collection = db.collection('bulkImportStatuses');
  logger.debug(`Pushing ndjson job ids to bulkImportStatus with manifestId: ${manifestId}`);
  await collection.findOneAndUpdate({ id: manifestId }, { $push: { ndjsonJobIds: { $each: ndjsonIds } } as Document });
}

/**
 * Creates an initial ndjson status to track successfully added resources and failed outcomes (to later be converted to
 * OperationOutcomes and made accessible via ndjson file to requestor)
 * @param {String} manifestId The id associated with the bulkImport request
 * @param {String} fileUrl The url for the resource ndjson
 * @param {Array} failedOutcomes An array of strings with messages detailing why the resource failed import
 */
export async function createNdjsonStatus(manifestId: string, fileUrl: string, failedOutcomes: string[]) {
  const collection = db.collection('ndjsonStatuses');
  await collection.insertOne({
    id: manifestId + fileUrl,
    failedOutcomes: failedOutcomes,
    successCount: 0,
    successfulResources: []
  });

  return manifestId;
}

/**
 * Records the final success count and failed outcomes for an ndjson file
 * @param {String} manifestId The id associated with the bulkImport request
 * @param {String} fileUrl The url for the resource ndjson
 * @param {Array} failedOutcomes An array of strings with messages detailing why the resource failed import
 * @param {number} successCount The number of successfully imported rows
 */
export async function updateNdjsonOutcomes(
  manifestId: string,
  fileUrl: string,
  failedOutcomes: string[],
  successCount: number
) {
  const collection = db.collection('ndjsonStatuses');
  const update = { failedOutcomes, successCount };
  await collection.findOneAndUpdate({ id: manifestId + fileUrl }, { $set: update });

  return manifestId;
}

/**
 * Updates an initial ndjson status to add a successfully processed resource
 * @param {String} manifestId The id associated with the bulkImport request
 * @param {String} fileUrl The url for the resource ndjson
 * @param {String} resourceType Resource type inserted
 * @param {String} resourceId Resource id inserted
 */
export async function addNdjsonSuccessfulResource(
  manifestId: string,
  fileUrl: string,
  resourceType: string,
  resourceId: string
) {
  const collection = db.collection('ndjsonStatuses');
  await collection.findOneAndUpdate(
    { id: manifestId + fileUrl },
    { $push: { successfulResources: { resourceType: resourceType, resourceId: resourceId } } as Document }
  );

  return manifestId;
}

/**
 * Removes all successfully inserted resources from the database (and updates the successfulResources field to empty)**aggregate together?
 * @param {String} manifestId The id associated with the bulkImport request
 * @param {String} fileUrl The url for the resource ndjson
 */
export async function deleteAllNdjsonSuccessfulResources(manifestId: string, fileUrl: string) {
  logger.info(`Deleting all successful resources for ndjson with manifestId ${manifestId} and fileUrl: ${fileUrl}`);
  const collection = db.collection('ndjsonStatuses');
  const ndjsonStatus = await collection.findOne({ id: manifestId + fileUrl });
  const resourceList = ndjsonStatus?.successfulResources as { resourceType: string; resourceId: string }[];
  const deletePromises = resourceList.map(async r => removeResource(r.resourceId, r.resourceType));
  await Promise.all(deletePromises);
  await collection.findOneAndUpdate(
    { id: manifestId + fileUrl },
    {
      $set: {
        successfulResources: []
      }
    }
  );
}

export async function deleteStoppedNdjsonResources(fileId: string) {
  logger.info(`Deleting all imported resources for NDJSON file ${fileId}`);
  await deleteResourcesByImportFileIds([fileId]);
}

export async function deleteBulkSubmissionResources(clientId: string) {
  const manifests = await db
    .collection<BulkImportStatus>('bulkImportStatuses')
    .find({ clientId }, { projection: { id: 1, 'importManifest.output.url': 1, _id: 0 } })
    .toArray();
  const fileIds = manifests.flatMap(({ id, importManifest }) =>
    (importManifest?.output ?? []).map(({ url }) => id + url)
  );
  if (fileIds.length > 0) {
    await deleteResourcesByImportFileIds(fileIds);
  }
}

async function deleteResourcesByImportFileIds(fileIds: string[]) {
  await Promise.all(
    supportedResources.map(resourceType =>
      db.collection(resourceType).deleteMany({ bulkImportFileId: { $in: fileIds } })
    )
  );
}

export async function getBulkSubmissionStatusById(id: string): Promise<BulkSubmissionStatus | undefined> {
  return (await db.collection('bulkSubmissionStatuses').findOne({ id })) as unknown as BulkSubmissionStatus | undefined;
}

export async function isSubmissionStopped(id: string) {
  return (await getBulkSubmissionStatusById(id))?.status === 'stopped';
}

/**
 * Wrapper for the findResourceById function that only searches ndjsonStatuses db
 * @param {string} manifestId The id signifying the bulk status request
 * @param {string} fileUrl The ndjson fileUrl
 * @returns {Promise<Object | null>} The ndjson status entry for the passed in manifestId and fileUrl
 */
export async function getNdjsonFileStatus(manifestId: string, fileUrl: string) {
  const status = await findResourceById(manifestId + fileUrl, 'ndjsonStatuses');
  return status;
}

/**
 * Searches bulkImportStatuses db for all import statuses associated with this submission clientId
 * @param {string} clientId The id signifying the submitter/submissionId for the bulk submission request
 * @returns {BulkImportStatus[]} All bulkstatus entries for the passed in clientId that aren't cancelled
 */
export async function getBulkImportStatuses(clientId: string): Promise<BulkImportStatus[]> {
  logger.debug(`Retrieving all bulkImportStatuses with clientId: ${clientId}`);
  // Find all bulkImportStatuses with matching clientId
  const collection = db.collection('bulkImportStatuses');
  const allStatuses = (await collection.find({ clientId: clientId }).toArray()) as unknown as BulkImportStatus[];
  return allStatuses.filter(status => !status.cancelled);
}

/**
 * Searches bulkImportStatuses db for a single import status associated with one manifest
 * @param {string} manifestId The id identifying a specific manifest for a submitter/submissionId
 * @returns {BulkImportStatus} Single matching status (or null if not found)
 */
export async function getBulkImportStatus(manifestId: string): Promise<BulkImportStatus | null> {
  const collection = db.collection('bulkImportStatuses');
  logger.debug(`Retrieving successCount for bulkImportStatus with manifestId: ${manifestId}`);
  const bulkStatus = await collection.findOne({ id: manifestId });
  return bulkStatus as unknown as BulkImportStatus | null;
}

/**
 * Sets the total number of files returned by the export flow to be parsed by the server
 * @param {string} manifestId The id signifying the bulk status request
 * @param {number} fileCount The number of output ndjson URLs returned by the export server
 */
export async function initializeBulkFileCount(
  manifestId: string,
  fileCount: number,
  resourceCount: number,
  importManifest?: ExportManifest
) {
  const collection = db.collection('bulkImportStatuses');
  logger.debug(`Initializing bulk file count for bulkImportStatus with manifestId: ${manifestId}`);
  await collection.findOneAndUpdate(
    { id: manifestId },
    // Set initial exported file/resource counts to their respective totals
    {
      $set: {
        filesToExportCount: fileCount,
        totalFileCount: fileCount,
        resourcesToExportCount: resourceCount,
        totalResourceCount: resourceCount,
        successCount: 0,
        ...(importManifest && { importManifest })
      }
    }
  );
}

/**
 * Decrements the total number of files to process. Occurs after successful uploading of all of one ndjson file
 * @param {string} manifestId The id signifying the bulk status request
 * @param {number} resourceCount The number of resources to be subtracted from the exported resource count
 */
export async function decrementBulkFileCount(manifestId: string, resourceCount: number) {
  const collection = db.collection('bulkImportStatuses');
  let value;
  if (resourceCount !== -1) {
    // Update both the exported file count and exported resource count
    logger.debug(
      `Decrementing filesToExportCount and resourcesToExportCount for bulkImportStatus with manifestId: ${manifestId}`
    );
    value = (
      await collection.findOneAndUpdate(
        { id: manifestId },
        { $inc: { filesToExportCount: -1, resourcesToExportCount: -resourceCount } },
        { returnDocument: 'after', projection: { filesToExportCount: true, resourcesToExportCount: true, _id: 0 } }
      )
    ).value;
  } else {
    logger.debug(`Decrementing filesToExportCount for bulkImportStatus with manifestId: ${manifestId}`);

    value = (
      await collection.findOneAndUpdate(
        { id: manifestId },
        { $inc: { filesToExportCount: -1 } },
        { returnDocument: 'after', projection: { filesToExportCount: true, _id: 0 } }
      )
    ).value;
  }

  // Complete import request when file count reaches 0
  if (value?.filesToExportCount === 0) {
    logger.info(`Completed Import Request for: ${manifestId}`);
    await completeBulkImportRequest(manifestId);
  }
}

/**
 * Sets bulk import to cancelled and returns jobs
 * @param {string} manifestId The id signifying the bulk status request
 */
export async function cancelBulkImport(manifestId: string) {
  const collection = db.collection('bulkImportStatuses');
  const updatedDoc = (
    await collection.findOneAndUpdate(
      { id: manifestId },
      { $set: { cancelled: true } },
      { returnDocument: 'after', projection: { importJobIds: true, ndjsonJobIds: true, _id: 0 } }
    )
  ).value;
  return updatedDoc as unknown as { importJobIds: string[]; ndjsonJobIds: string[] };
}

/**
 * Stores the total number of files successfully processed.
 * @param {string} manifestId The id signifying the bulk status request
 * @param {number} resourceCount The number of successfully imported resources
 */
export async function updateSuccessfulImportCount(manifestId: string, count: number) {
  const collection = db.collection('bulkImportStatuses');
  logger.debug(`Incrementing successCount by ${count} for bulkImportStatus with manifestId: ${manifestId}`);
  await collection.findOneAndUpdate(
    { id: manifestId },
    { $inc: { successCount: count } },
    { returnDocument: 'after', projection: { filesToExportCount: true, resourcesToExportCount: true, _id: 0 } }
  );
}

/**
 * gets the number of documents in a specified collection
 * @param {string} resourceType specifies the name of the collection to be counted
 * @returns number that is the count of documents in the specified collection
 */
export async function getCountOfCollection(resourceType: string) {
  const collection = db.collection(resourceType);
  logger.debug('Retrieving count for specified collection');
  const count = await collection.countDocuments();
  return count;
}
