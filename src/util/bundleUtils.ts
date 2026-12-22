import { resolveSchema } from '@projecttacoma/node-fhir-server-core';
import { ResourceNotFoundError, InternalError } from './errorUtils';
import _ from 'lodash';
import url from 'url';
import { v4 as uuidv4 } from 'uuid';
import { findResourceById, findOneResourceWithQuery } from '../database/dbOperations';
import logger from '../server/logger';
import { Document, Filter } from 'mongodb';

/*
 Some connectathon bundles currently contain incorrect url references from the main library
 to its dependent libraries. This map identifies those issues and provides the correct url reference
*/
const INCORRECT_CONNECTATHON_URLS_MAP: Record<string, string> = {
  'http://hl7.org/fhir/Library/SupplementalDataElements|2.0.0':
    'http://fhir.org/guides/dbcg/connectathon/Library/SupplementalDataElements|2.0.0',
  'http://hl7.org/fhir/Library/TJCOverall|5.0.000':
    'http://fhir.org/guides/dbcg/connectathon/Library/TJCOverall|5.0.000',
  'http://hl7.org/fhir/Library/VTEICU|5.0.000': 'http://fhir.org/guides/dbcg/connectathon/Library/VTEICU|5.0.000',
  'http://hl7.org/fhir/Library/Hospice|2.0.000': 'http://fhir.org/guides/dbcg/connectathon/Library/Hospice|2.0.000',
  'http://hl7.org/fhir/Library/AdultOutpatientEncounters|2.0.000':
    'http://fhir.org/guides/dbcg/connectathon/Library/AdultOutpatientEncounters|2.0.000'
};

/**
 * Converts an array of FHIR resources to a FHIR searchset bundle
 * @param {Array} resources an array of FHIR resources
 * @param {string} base_version base version from args passed in through client request
 * @param {string} host host specified in request headers
 * @returns {Object} a FHIR searchset bundle containing the properly formatted resources
 */
export function mapArrayToSearchSetBundle(resources: fhir4.FhirResource[], base_version: string, host: string) {
  const Bundle = resolveSchema(base_version, 'bundle');

  return new Bundle({
    type: 'searchset',
    meta: { lastUpdated: new Date().toISOString() },
    total: resources.length,
    entry: resources.map(r => {
      const DataType = resolveSchema(base_version, r.resourceType);
      return {
        fullUrl: new url.URL(`${r.resourceType}/${r.id}`, `http://${host}/${base_version}/`),
        resource: new DataType(r)
      };
    })
  });
}

/**
 * Transforms array of arbitrary resources into collection bundle
 * @param {Array} resources an array of FHIR resources to map
 * @returns {Object} FHIR collection bundle of all resources
 */
export function mapResourcesToCollectionBundle(resources: fhir4.FhirResource[]): fhir4.Bundle {
  return {
    resourceType: 'Bundle',
    type: 'collection',
    entry: resources.map(r => ({
      resource: r
    }))
  };
}

/**
 * Utility function for checking if a given string is a canonical URL
 * @param {string} s the string to check
 * @returns {boolean} true if the string is a url, false otherwise
 */
function isCanonicalUrl(s: string): boolean {
  const urlRegex = /(ftp|http|https):\/\/(\w+:{0,1}\w*@)?(\S+)(:[0-9]+)?(\/|\/([\w#!:.?+=&%@!\-/]))?/;
  return urlRegex.test(s);
}

/**
 * Utility function for checking if a library has any dependencies
 * @param {Object} lib FHIR Library resource to check dependencies of
 * @returns {boolean} true if there are any other Library/ValueSet resources that this library depends on, false otherwise
 */
function hasNoDependencies(lib: fhir4.Library): boolean {
  return !lib.relatedArtifact || (Array.isArray(lib.relatedArtifact) && lib.relatedArtifact.length === 0);
}

/**
 * Assemble a mongo query based on a reference to another resource
 * @param {string} reference either a canonical or resourceType/id reference
 * @returns {Object} mongo query to pass in to mongo controller to search for the referenced resource
 */
export function getQueryFromReference(reference: string): Filter<Document> {
  // References could be canonical or resourceType/id
  if (isCanonicalUrl(reference)) {
    if (reference.includes('|')) {
      const [urlPart, versionPart] = reference.split('|');
      return { url: urlPart, version: versionPart };
    } else {
      return { url: reference };
    }
  } else {
    const id = reference.split('/')[1];
    return { id };
  }
}

/**
 * Assemble a measure bundle with necessary FHIR Library resources
 * @param {string} measureId id of the measure to assemble bundle for
 * @returns {Object} FHIR Bundle of Measure resource and all dependent FHIR Library resources
 */
export async function getMeasureBundleFromId(measureId: string): Promise<fhir4.Bundle> {
  const measure = (await findResourceById(measureId, 'Measure')) as fhir4.Measure | null;
  if (!measure) {
    throw new ResourceNotFoundError(`Measure with id ${measureId} does not exist in the server`);
  }
  return assembleCollectionBundleFromMeasure(measure);
}

/**
 * Assemble a measure bundle with necessary FHIR Library resources
 * @param {string} measureId id of the measure to assemble bundle for
 * @returns {Object} FHIR Bundle of Measure resource and all dependent FHIR Library resources
 */
export async function getMeasureBundleFromUrl(measureUrl: string): Promise<fhir4.Bundle> {
  // TODO: Add handling for version matching (see bulk-export-server for logic)
  const measure = (await findOneResourceWithQuery({ url: measureUrl }, 'Measure')) as fhir4.Measure | null;
  if (!measure) {
    throw new ResourceNotFoundError(`Measure with url ${measureUrl} does not exist in the server`);
  }
  return assembleCollectionBundleFromMeasure(measure);
}

/**
 * Takes in a measure resource, finds all dependent library resources and bundles them
 * together with the measure in a collection bundle
 * @param {Object} measure a fhir measure resource
 * @returns {Object} FHIR Bundle of Measure resource and all dependent FHIR Library resources
 */
export async function assembleCollectionBundleFromMeasure(measure: fhir4.Measure): Promise<fhir4.Bundle> {
  logger.info(`Assembling collection bundle from Measure ${measure.id}`);
  const [mainLibraryRef] = measure.library as string[];
  const mainLibQuery = getQueryFromReference(mainLibraryRef);
  const mainLib = (await findOneResourceWithQuery(mainLibQuery, 'Library')) as fhir4.Library | null;

  if (!mainLib) {
    throw new InternalError(`Could not find Library ${mainLibraryRef} referenced by Measure ${measure.id}`);
  }

  // TODO: Could we simplify the logic to avoid the need for de-duplication?
  const allLibsNested = await getAllDependentLibraries(mainLib);
  const allLibs = _(allLibsNested).flattenDeep().uniqBy('id').value();

  return mapResourcesToCollectionBundle([measure, ...allLibs]);
}

/**
 * Go through the relatedArtifact ValueSets and query for them from the database
 * @param {Object} lib FHIR library to grab ValueSets for
 * @returns {Array} array of ValueSet resources required by the library
 */
async function getDependentValueSets(lib: fhir4.Library): Promise<fhir4.ValueSet[]> {
  if (hasNoDependencies(lib)) {
    return [];
  }

  const depValueSetUrls = lib.relatedArtifact
    ?.filter(ra => ra.type === 'depends-on' && ra.resource?.includes('ValueSet'))
    .map(ra => ra.resource as string);

  const valueSetGets = depValueSetUrls?.map(async (url: string) => {
    const vsQuery = getQueryFromReference(url);
    return findOneResourceWithQuery(vsQuery, 'ValueSet') as Promise<fhir4.ValueSet | null>;
  });

  if (valueSetGets) {
    return (await Promise.all(valueSetGets)).filter(valueSet => valueSet != null);
  } else {
    return [];
  }
}

/**
 * Iterate through relatedArtifact of library and return list of all dependent libraries used
 * @param {fhir4.Library} lib FHIR library resources to traverse dependencies from
 * @returns {fhir4.Library | fhir4.ValueSet)[]} array of all libraries and valuesets
 */
export async function getAllDependentLibraries(lib: fhir4.Library): Promise<(fhir4.Library | fhir4.ValueSet)[]> {
  logger.debug(`Retrieving all dependent libraries for library: ${lib.id}`);

  // Kick off function with current library and any ValueSets it uses
  const valueSets = await getDependentValueSets(lib);
  const results = [lib, ...valueSets];

  // If the library has no dependencies, we are done
  if (hasNoDependencies(lib)) {
    return results;
  }

  // This filter checks for the 'Library' keyword on all related artifacts
  // TODO: This filter can probably be improved, but will work in our cases for now
  const depLibUrls =
    lib.relatedArtifact
      ?.filter(
        ra =>
          ra.type === 'depends-on' &&
          ra.resource?.includes('Library') &&
          ra.resource !== 'http://fhir.org/guides/cqf/common/Library/FHIR-ModelInfo|4.0.1'
      ) // exclude modelinfo dependency
      .map(ra => ra.resource as string) || [];
  // Obtain all libraries referenced in the related artifact, and recurse on their dependencies
  const libraryGets = depLibUrls.map(async url => {
    // Quick fix for invalid connectathon url references
    if (url in INCORRECT_CONNECTATHON_URLS_MAP) {
      logger.warn(
        `Using potentially outdated reference url: ${url}. Replacing with ${INCORRECT_CONNECTATHON_URLS_MAP[url]}`
      );
      url = INCORRECT_CONNECTATHON_URLS_MAP[url];
    }
    const libQuery = getQueryFromReference(url);
    const lib = (await findOneResourceWithQuery(libQuery, 'Library')) as fhir4.Library | null;
    if (lib === null) {
      throw new InternalError(
        `Failed to find dependent library with ${
          libQuery.id ? `id: ${libQuery.id}` : `canonical url: ${libQuery.url}`
        }${libQuery.version ? ` and version: ${libQuery.version}` : ''}`
      );
    }
    return getAllDependentLibraries(lib);
  });

  const allDeps = (await Promise.all(libraryGets)).flat();

  results.push(...allDeps);

  return results;
}

/**
 * Convert a FHIR reference value into the JSON property fragment used for targeted string replacement.
 * This ensures only `reference` fields are replaced, rather than every matching string value.
 * @param {string} reference reference value to encode
 * @returns {string} JSON property fragment for the reference
 */
function referenceProperty(reference: string): string {
  return JSON.stringify({ reference }).slice(1, -1);
}

/**
 * For entries in a transaction bundle whose IDs will be auto-generated, replace all instances of an existing reference
 * to the old id with a reference to the newly generated one.
 *
 * Modify the request type to PUT after forcing the IDs. This will not affect return results, just internal representation
 *
 * @param {Array} entries array of bundle entries
 * @returns {Array} new array of entries with replaced references
 */
export function replaceReferences(
  entries: (fhir4.BundleEntry & { isPost?: boolean; oldId?: string; newId?: string })[]
): fhir4.BundleEntry[] {
  // Add metadata for old IDs and newly created ones of POST entries
  entries.forEach(e => {
    logger.debug(`Replacing resourceIds for entry: ${JSON.stringify(e)}`);
    if (e.request?.method === 'POST') {
      e.isPost = true;
      e.oldId = e.resource?.id;
      e.newId = uuidv4();
    }
  });

  let entriesStr = JSON.stringify(entries);
  const postEntries = entries.filter(e => e.isPost);

  // For each POST entry, replace existing reference across all entries
  postEntries.forEach(e => {
    if (!e.resource) {
      return;
    }
    logger.debug(`Replacing referenceIds for entry: ${JSON.stringify(e)}`);
    const newReference = `${e.resource.resourceType}/${e.newId}`;
    // Checking fullUrl and id in separate replace loops will prevent invalid ResourceType/ResourceID -> urn:uuid references
    if (e.oldId) {
      entriesStr = entriesStr.replaceAll(
        referenceProperty(`${e.resource.resourceType}/${e.oldId}`),
        referenceProperty(newReference)
      );
    }
    if (e.fullUrl) {
      entriesStr = entriesStr.replaceAll(referenceProperty(e.fullUrl), referenceProperty(newReference));
    }
  });

  // Remove metadata and modify request type/resource id
  const newEntries: fhir4.BundleEntry[] = JSON.parse(entriesStr).map(
    (e: { resource: fhir4.FhirResource; isPost: boolean; newId: string; request: fhir4.BundleEntryRequest }) => {
      if (e.isPost) {
        logger.debug(`Removing metadata and changing request type to PUT for entry: ${JSON.stringify(e)}`);
        e.resource.id = e.newId;
        e.request = {
          method: 'PUT',
          url: `${e.resource.resourceType}/${e.newId}`
        };
      }

      return { resource: e.resource, request: e.request };
    }
  );

  return newEntries;
}
