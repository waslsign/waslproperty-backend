import { declareGstRegistrationSchema } from '../../modules/financials/gst-registration.schemas.js';
import { commonErrors, jsonContent } from '../components/common.schemas.js';
import { gstRegistrationSchema } from '../components/entities.schemas.js';
import { registry, SECURITY_CUSTOMER } from '../registry.js';
import { propertyIdPathParam } from './properties.paths.js';

/**
 * M7 — ADR-035 §2: dated, insert-only scheme GST registration. The status on
 * an invoice date decides how a supplier invoice posts (RECOVERABLE /
 * NOT_RECOVERABLE / NO_GST) and the valuation basis of a work order
 * commitment created at issuance.
 */
const TAG = 'Financials — GST registration';

registry.registerPath({
  method: 'get',
  path: '/properties/{propertyId}/financials/gst-registration',
  operationId: 'getGstRegistration',
  tags: [TAG],
  summary: 'Returns the scheme’s GST registration periods and its status today.',
  description: 'Requires `financials.view`. No covering period = NOT_DECLARED.',
  security: SECURITY_CUSTOMER,
  request: { params: propertyIdPathParam },
  responses: {
    200: jsonContent(gstRegistrationSchema, 'GST registration.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
  },
});

registry.registerPath({
  method: 'post',
  path: '/properties/{propertyId}/financials/gst-registration',
  operationId: 'declareGstRegistration',
  tags: [TAG],
  summary: 'Declares the scheme’s GST registration from a date (closes the open period the day before).',
  description:
    'Requires `financials.approve`. Runs under the financial configuration lock. 409 ' +
    '`GST_REGISTRATION_BACKDATED` when `effectiveFrom` is on or before the invoice date of any approved, ' +
    'part-paid, paid or reversed supplier invoice on the property (history is never reinterpreted); 409 ' +
    '`GST_REGISTRATION_OVERLAP` when it does not start after the latest period’s start; 409 when financial ' +
    'setup has not started. Records activity GST_REGISTRATION_DECLARED.',
  security: SECURITY_CUSTOMER,
  request: {
    params: propertyIdPathParam,
    body: { content: { 'application/json': { schema: declareGstRegistrationSchema } } },
  },
  responses: {
    201: jsonContent(gstRegistrationSchema, 'Declared; the full registration view.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});
