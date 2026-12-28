import { z } from 'zod';
import {
  createContractorSupplierLinkSchema,
  endContractorSupplierLinkSchema,
  listContractorSupplierLinksQuerySchema,
} from '../../modules/financials/contractor-supplier-links.schemas.js';
import { commonErrors, jsonContent } from '../components/common.schemas.js';
import { registry, SECURITY_CUSTOMER } from '../registry.js';
import { propertyIdPathParam } from './properties.paths.js';

/**
 * M7 phase B2 — maintenance-m7-architecture-design.md §5 (client §4): the
 * explicit contractor (organisation) ↔ supplier (property) payment link.
 * Created only from staff-selected ids — never inferred from a name, email
 * or ABN. No supplier bank field is read or written here.
 */
const TAG = 'Financials — Accounts Payable';

const linkSchema = registry.register(
  'ContractorSupplierLink',
  z.object({
    id: z.string(),
    propertyId: z.string(),
    contractor: z.object({ id: z.string(), name: z.string(), companyName: z.string().nullable(), businessNumber: z.string().nullable(), status: z.string() }),
    supplier: z.object({
      id: z.string(),
      publicReference: z.string(),
      name: z.string(),
      legalIdentityType: z.string().nullable(),
      legalIdentityValue: z.string().nullable(),
      status: z.string(),
    }),
    active: z.boolean(),
    linkedAt: z.string().datetime(),
    linkedBy: z.object({ id: z.string(), firstName: z.string(), lastName: z.string() }),
    endedAt: z.string().datetime().nullable(),
    endedBy: z.object({ id: z.string(), firstName: z.string(), lastName: z.string() }).nullable(),
    endReason: z.string().nullable(),
  }),
);

const base = '/properties/{propertyId}/financials/accounts-payable/contractor-supplier-links';

registry.registerPath({
  method: 'get',
  path: base,
  operationId: 'listContractorSupplierLinks',
  tags: [TAG],
  summary: 'Lists contractor ↔ supplier links on the property (active only unless includeEnded=true).',
  description: 'Requires `financials.view`.',
  security: SECURITY_CUSTOMER,
  request: { params: propertyIdPathParam, query: listContractorSupplierLinksQuerySchema },
  responses: {
    200: jsonContent(z.object({ items: z.array(linkSchema) }), 'Links.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'post',
  path: base,
  operationId: 'createContractorSupplierLink',
  tags: [TAG],
  summary: 'Links an organisation contractor to an existing supplier of this property.',
  description:
    'Requires `financials.manage`. 404 when the contractor or supplier is not in the organisation; 409 when the contractor is ' +
    'inactive; 409 SUPPLIER_NOT_ELIGIBLE when the supplier is on another property or inactive; 409 ' +
    'CONTRACTOR_SUPPLIER_LINK_EXISTS when the contractor already has an active link on the property. To pay a new supplier, ' +
    'create it with POST …/accounts-payable/suppliers first. Activity CONTRACTOR_SUPPLIER_LINKED.',
  security: SECURITY_CUSTOMER,
  request: { params: propertyIdPathParam, body: { content: { 'application/json': { schema: createContractorSupplierLinkSchema } } } },
  responses: {
    201: jsonContent(linkSchema, 'Linked.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'post',
  path: `${base}/{linkId}/end`,
  operationId: 'endContractorSupplierLink',
  tags: [TAG],
  summary: 'Ends an active link (historical invoices keep their own supplier).',
  description:
    'Requires `financials.manage`. 409 CONTRACTOR_SUPPLIER_LINK_IN_USE while a DRAFT work order invoice for that contractor ' +
    'uses the supplier; 409 when already ended. Activity CONTRACTOR_SUPPLIER_UNLINKED.',
  security: SECURITY_CUSTOMER,
  request: {
    params: z.object({ propertyId: z.string(), linkId: z.string() }),
    body: { content: { 'application/json': { schema: endContractorSupplierLinkSchema } } },
  },
  responses: {
    200: jsonContent(linkSchema, 'Ended.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});
