/**
 * Defines the TransactionBundle class which will allow us to add resources to
 * a txn bundle in the proper format and convert the representation to JSON
 */

import { resolveSchema } from '@projecttacoma/node-fhir-server-core';
import { UnprocessableEntityError } from '../util/errorUtils';

/**
 * Create base transaction bundle class and instantiate a new transaction bundle
 * @param {string} baseVersion string representing version of FHIR to use
 * @return {Object} newly created transaction bundle
 */
export function createTransactionBundleClass(baseVersion: string) {
  const Bundle = resolveSchema(baseVersion, 'bundle');

  class TransactionBundle extends Bundle {
    constructor() {
      super();
      // @ts-expect-error
      this.type = 'transaction';
      this.entry = [];
    }
    /**
     * Adds a resource as an entry (including the request) to the bundle entry list
     * @param {Object} resource the fhir resource that should be added
     * @param {string} requestType the http request type that should be used for the transaction entry
     */
    addEntryFromResource(resource: fhir4.Resource, requestType: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'DELETE' | 'PATCH') {
      const request: fhir4.BundleEntryRequest = { method: requestType, url: '' };

      if (requestType === 'POST') {
        request.url = resource.resourceType;
      } else if (requestType === 'PUT') {
        request.url = `${resource.resourceType}/${resource.id}`;
      } else {
        throw new UnprocessableEntityError(`Invalid request type for transaction bundle entry for resource with id: ${resource.id}. 
        Request must be of type POST or PUT, received type: ${requestType}`);
      }
      const newEntry = {
        resource,
        request
      };
      // @ts-expect-error
      this.entry = [...this.entry, newEntry];
    }
  }

  return new TransactionBundle();
}
