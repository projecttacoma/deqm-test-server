import { constants } from '@projecttacoma/node-fhir-server-core';
import path from 'node:path';
import supportedResources from '../server/supportedResources';
const { buildServiceModule } = require('../services/base.service');

const { VERSIONS } = constants;

/**
 * Build configuration object to pass to the core FHIR server
 *
 * @returns Server configuration.
 */
const buildConfig = () => {
  const config = {
    profiles: {}
  };
  supportedResources.forEach(resourceType => {
    switch (resourceType) {
      case 'Patient':
        // @ts-expect-error
        config.profiles['Patient'] = {
          service: path.resolve(__dirname, '..', 'services', 'patient.service'),
          versions: [VERSIONS['4_0_1']],
          operation: [
            {
              name: 'patientEverything',
              route: '/$everything',
              method: 'GET',
              reference: 'https://www.hl7.org/fhir/operation-patient-everything.html'
            },
            {
              name: 'patientEverything',
              route: '/$everything',
              method: 'POST',
              reference: 'https://www.hl7.org/fhir/operation-patient-everything.html'
            },
            {
              name: 'patientEverything',
              route: '/:id/$everything',
              method: 'GET',
              reference: 'https://www.hl7.org/fhir/operation-patient-everything.html'
            },
            {
              name: 'patientEverything',
              route: '/:id/$everything',
              method: 'POST',
              reference: 'https://www.hl7.org/fhir/operation-patient-everything.html'
            }
          ]
        };
        break;
      case 'Measure':
        // @ts-expect-error
        config.profiles['Measure'] = {
          service: path.resolve(__dirname, '..', 'services', 'measure.service'),
          versions: [VERSIONS['4_0_1']],
          operation: [
            {
              name: 'submitData',
              route: '/$submit-data',
              method: 'POST',
              reference: 'http://hl7.org/fhir/OperationDefinition/Measure-submit-data'
            },
            {
              name: 'dataRequirements',
              route: '/:id/$data-requirements',
              method: 'GET',
              reference: 'http://hl7.org/fhir/OperationDefinition/Measure-data-requirements'
            },
            {
              name: 'dataRequirements',
              route: '/:id/$data-requirements',
              method: 'POST',
              reference: 'http://hl7.org/fhir/OperationDefinition/Measure-data-requirements'
            },
            {
              name: 'collectData',
              route: '/$collect-data',
              method: 'POST',
              reference: 'https://hl7.org/fhir/uv/deqm/2026May/en/OperationDefinition-collect-data.html'
            },
            {
              name: 'evaluateMeasure',
              route: '/$evaluate',
              method: 'GET',
              reference: 'http://hl7.org/fhir/uv/deqm/OperationDefinition/evaluate'
            },
            {
              name: 'evaluateMeasure',
              route: '/$evaluate',
              method: 'POST',
              reference: 'http://hl7.org/fhir/uv/deqm/OperationDefinition/evaluate'
            },
            {
              name: 'careGaps',
              route: '/$care-gaps',
              method: 'GET',
              reference: 'http://hl7.org/fhir/us/davinci-deqm/OperationDefinition/care-gaps'
            },
            {
              name: 'careGaps',
              route: '/$care-gaps',
              method: 'POST',
              reference: 'http://hl7.org/fhir/us/davinci-deqm/OperationDefinition/care-gaps'
            }
          ]
        };
        break;
      default:
        // @ts-expect-error
        config.profiles[resourceType] = {
          service: buildServiceModule(resourceType),
          versions: [VERSIONS['4_0_1']]
        };
    }
  });
  return config;
};

module.exports = { buildConfig };
