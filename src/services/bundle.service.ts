import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { resolveSchema, SchemaInstance } from '@projecttacoma/node-fhir-server-core';
import { BadRequestError } from '../util/errorUtils';
import { replaceReferences } from '../util/bundleUtils';
import { checkProvenanceHeader, populateProvenanceTarget } from '../util/provenanceUtils';
import { createResource, pushToResource, updateResource } from '../database/dbOperations';
import { createAuditEventFromProvenance } from '../util/provenanceUtils';
import { checkSupportedResource, checkContentTypeHeader } from '../util/baseUtils';
import logger from '../server/logger';
import type { Request, Response } from 'express';

/**
 * Creates transaction-response Bundle
 * @param {Array} results - an array of request result objects
 * @param {Object} res - an object containing the response
 * @param {string} baseVersion - base version of FHIR
 * @param {string} type - bundle type
 * @param {boolean} xprovenanceIncluded - X-Provenance header was included and
 * should be accounted for
 * @returns {Object} transaction-response Bundle and updated txn bundle target (may be empty)
 */
const makeTransactionResponseBundle = (
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  results: any[],
  res: { req: Request },
  baseVersion: string,
  type: string,
  xprovenanceIncluded: boolean
) => {
  logger.info('Compiling transaction response bundle');
  logger.debug(`Transaction response bundle results: ${JSON.stringify(results)}`);
  const Bundle = resolveSchema(baseVersion, 'bundle');
  const bundle = new Bundle({ type: type, id: uuidv4() });
  bundle.link = {
    url: `${res.req.protocol}://${path.join(res.req.get('host') as string, res.req.baseUrl)}`,
    relation: 'self'
  };

  const entries: SchemaInstance[] = [];
  // array of reference objects from each resource
  const bundleProvenanceTarget: fhir4.Reference[] = [];
  logger.debug(`Transaction response bundle results: ${JSON.stringify(results)}`);
  results.forEach(result => {
    logger.debug(`Processing upload result: ${JSON.stringify(result)}`);
    const entry = new Bundle({ response: { status: `${result.status} ${result.statusText}` } });
    if (result.status === 200 || result.status === 201) {
      if (xprovenanceIncluded) {
        const provTarget: fhir4.Reference = { reference: `${result.resource.resourceType}/${result.resource.id}` };
        logger.debug(`Pushing to bundle provenance target: ${JSON.stringify(provTarget)}`);
        bundleProvenanceTarget.push(provTarget);
      }

      //@ts-expect-error
      entry.response.location = `${baseVersion}/${result.resource.resourceType}/${result.resource.id}`;
    } else {
      //@ts-expect-error
      entry.response.outcome = result.data;
    }
    entries.push(entry);
  });

  bundle.entry = entries;
  logger.info('Completed transaction response bundle');
  return { bundle, bundleProvenanceTarget: bundleProvenanceTarget };
};

/**
 * Handles transaction bundles used for submit data.
 * Creates an audit event and uploads the transaction bundles.
 * @param {Array} transactionBundles - an array of transactionBundles to handle
 * @param {Object} req - an object containing the request body
 * @returns {Array} array of transaction-response bundle
 */
export async function handleSubmitDataBundles(transactionBundles: fhir4.Bundle[], req: Request) {
  logger.info('Handling submit data bundles');
  logger.debug(`Request params: ${JSON.stringify(req.params)}`);
  logger.debug(`Request headers: ${JSON.stringify(req.headers)}`);

  let auditID: string | undefined;
  const { base_version: baseVersion } = req.params;
  if (req.headers['x-provenance']) {
    checkProvenanceHeader(req.headers);
    const auditEvent = createAuditEventFromProvenance(req.headers['x-provenance'], baseVersion);
    logger.info(`Creating AuditEvent resource`);
    auditID = (await createResource(auditEvent, 'AuditEvent')).id;
  }
  const tbTemplate = resolveSchema(baseVersion, 'bundle');
  // upload transaction bundles and add resources to auditevent from those successfully uploaded
  return Promise.all(
    transactionBundles.map(async tb => {
      // Check upload succeeds
      const tbDatabaseObject = new tbTemplate(tb);
      req.body = tbDatabaseObject.toJSON();
      const bundleResponse = await uploadTransactionBundle(req, req.res as Response);

      if (auditID) {
        // save resources to the AuditEvent

        const entities = (bundleResponse.entry as SchemaInstance[])
          .filter(entry => {
            // @ts-expect-error
            return entry.response.status === '200 OK' || entry.response.status === '201 Created';
          })
          .map(entry => {
            // @ts-expect-error
            return { what: { reference: entry.response.location.replace(`${baseVersion}/`, '') } };
          });
        // use $each to push multiple
        // @ts-expect-error
        await pushToResource(auditID, { entity: { $each: entities } }, 'AuditEvent');
      }
      return bundleResponse;
    })
  );
}

/**
 * Supports Bundle upload to the server using transaction
 * @param {Object} req - an object containing the request body
 * @param {Object} res - an object containing the response
 * @returns {Object} transaction-response bundle
 */
export async function uploadTransactionBundle(req: Request, res: Response): Promise<SchemaInstance> {
  logger.info('Base >>> transaction');
  const { resourceType, type, entry: entries } = req.body;
  const { base_version: baseVersion } = req.params;
  const { headers } = req;
  logger.debug(`Request params: ${JSON.stringify(req.params)}`);
  logger.debug(`Request body: ${JSON.stringify(req.body)}`);
  logger.debug(`Request headers: ${JSON.stringify(req.headers)}`);

  checkContentTypeHeader(headers as Record<string, string>);
  // TODO: we will need to somehow store all data that is uploaded, even if it's bad data
  if (resourceType !== 'Bundle') {
    throw new BadRequestError(`Expected 'resourceType: Bundle', but received 'resourceType: ${resourceType}'.`);
  }
  if (type.toLowerCase() !== 'transaction') {
    throw new BadRequestError(`Expected 'type: transaction'. Received 'type: ${type}'.`);
  }
  let xprovenanceIncluded = false;
  if (req.headers['x-provenance']) {
    checkProvenanceHeader(req.headers);
    xprovenanceIncluded = true;
  }
  const requestResults = await uploadResourcesFromBundle(entries, baseVersion);

  const { bundle, bundleProvenanceTarget } = makeTransactionResponseBundle(
    requestResults,
    res,
    baseVersion,
    'transaction-response',
    xprovenanceIncluded
  );
  if (xprovenanceIncluded && bundleProvenanceTarget.length > 0) {
    populateProvenanceTarget(headers, res, bundleProvenanceTarget);
  }
  logger.info('Transaction bundle successfully uploaded.');
  return bundle;
}

/**
 * Supports Bundle upload to the server using transaction
 * @param {Object} entries - an object containing the list of entries in the bundle to process
 * @param {string} baseVersion base version from args passed in through client request
 * @returns {Object} an array of results that containing the results of the mongo insertions
 */
export async function uploadResourcesFromBundle(entries: fhir4.BundleEntry[], baseVersion: string) {
  logger.info('Inserting resources from transaction bundle');
  const scrubbedEntries = replaceReferences(entries);

  logger.debug(`Attempting to upload bundle resources: ${JSON.stringify(entries)}`);
  const requestsArray = scrubbedEntries.map(async entry => {
    // TODO: Assume default PUT for now - cannot replace references until all related resources are known
    // (may be from a different searchset bundle)
    const { method } = entry.request ?? { method: 'PUT' };
    // @ts-expect-error
    return insertBundleResources(entry, method).catch(e => {
      const operationOutcome = resolveSchema(baseVersion, 'operationoutcome');
      const results = new operationOutcome();
      results.issue = e.issue;
      results.statusCode = e.statusCode;
      return {
        status: e.statusCode,
        statusCode: e.statusCode,
        statusText: e.issue[0].code,
        data: results.toJSON()
      };
    });
  });
  const requestResults = await Promise.all(requestsArray);
  return requestResults;
}

/**
 * Supports Bundle upload to the server using transaction
 * @param {Object} entry - an object from the TB to insert to the database
 * @param {string} method - The method of the request, currently on PUT or POST are supported
 * @returns {Object} an object containing the results of a mongo insertion or update for the
 * specified entry
 */
async function insertBundleResources(
  entry: fhir4.BundleEntry & { resource: fhir4.FhirResource; status?: number; statusText?: string },
  method: string
) {
  logger.debug(`Using ${method} method to insert entry: ${entry}`);
  checkSupportedResource(entry.resource.resourceType);
  if (method === 'POST') {
    entry.resource.id = uuidv4();
    const { id } = await createResource(entry.resource, entry.resource.resourceType);
    if (id != null) {
      entry.status = 201;
      entry.statusText = 'Created';
    }
  }
  if (method === 'PUT') {
    const { id, created } = await updateResource(
      entry.resource.id as string,
      entry.resource,
      entry.resource.resourceType
    );
    if (created === true) {
      entry.status = 201;
      entry.statusText = 'Created';
    } else if (id != null && created === false) {
      entry.status = 200;
      entry.statusText = 'OK';
    }
  } else {
    throw new BadRequestError(
      `Expected requests of type PUT or POST, received ${method} for ${entry.resource.resourceType}/${entry.resource.id}`
    );
  }
  return entry;
}
