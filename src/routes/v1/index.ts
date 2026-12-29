import { Router } from 'express';
import { aiRouter } from '../../modules/ai/ai.routes.js';
import { authRouter } from '../../modules/auth/auth.routes.js';
import { backofficeRouter } from '../../modules/backoffice/backoffice.routes.js';
import { committeeRouter } from '../../modules/committee/committee.routes.js';
import { committeeExternalAccessRouter } from '../../modules/committee/committee-external-access.routes.js';
import { committeePortalRouter } from '../../modules/committee/committee-portal.routes.js';
import { communicationsRouter } from '../../modules/communications/communications.routes.js';
import { contractorsRouter } from '../../modules/contractors/contractors.routes.js';
import { dashboardRouter } from '../../modules/dashboard/dashboard.routes.js';
import { invitesRouter } from '../../modules/invites/invites.routes.js';
import { maintenanceRouter } from '../../modules/maintenance/maintenance.routes.js';
import { notificationsRouter } from '../../modules/notifications/notifications.routes.js';
import { onboardingRouter } from '../../modules/onboarding/onboarding.routes.js';
import { organisationsRouter } from '../../modules/organisations/organisations.routes.js';
import { peopleRouter } from '../../modules/people/people.routes.js';
import { propertiesRouter } from '../../modules/properties/properties.routes.js';
import { propertyDocumentsRouter } from '../../modules/property-documents/property-documents.routes.js';
import { purchaseCommitmentsRouter } from '../../modules/financials/purchase-commitments.routes.js';
import { quoteRoundsRouter } from '../../modules/quotes/quote-rounds.routes.js';
import { quotesRouter } from '../../modules/quotes/quotes.routes.js';
import { rfqPublicRouter } from '../../modules/quotes/rfq-public.routes.js';
import { workOrderVariationsRouter } from '../../modules/work-orders/work-order-variations.routes.js';
import { savedAudiencesRouter } from '../../modules/saved-audiences/saved-audiences.routes.js';
import { spacesRouter } from '../../modules/spaces/spaces.routes.js';
import { workOrdersRouter } from '../../modules/work-orders/work-orders.routes.js';
import { workOrderDocumentAccessRouter } from '../../modules/work-orders/work-order-document-access.routes.js';
import { workOrderSubmissionAccessRouter } from '../../modules/work-orders/work-order-submission-access.routes.js';
import { completionPoliciesRouter } from '../../modules/completion-policies/completion-policies.routes.js';
import { publicWebsiteRouter } from '../../modules/website-enquiries/website-enquiries.routes.js';

export const apiV1Router = Router();

apiV1Router.get('/ping', (_req, res) => {
  res.json({ pong: true });
});

apiV1Router.use('/auth', authRouter);
apiV1Router.use('/organisations', organisationsRouter);
apiV1Router.use('/properties', propertiesRouter);
apiV1Router.use('/spaces', spacesRouter);
apiV1Router.use('/people', peopleRouter);
apiV1Router.use('/maintenance-requests', maintenanceRouter);
apiV1Router.use('/invites', invitesRouter);
apiV1Router.use('/work-orders', workOrdersRouter);
apiV1Router.use('/contractors', contractorsRouter);
apiV1Router.use('/quotes', quotesRouter);
apiV1Router.use('/quote-rounds', quoteRoundsRouter);
apiV1Router.use('/rfq', rfqPublicRouter);
apiV1Router.use('/work-order-variations', workOrderVariationsRouter);
apiV1Router.use('/dashboard', dashboardRouter);
apiV1Router.use('/communications', communicationsRouter);
apiV1Router.use('/saved-audiences', savedAudiencesRouter);
apiV1Router.use('/notifications', notificationsRouter);
apiV1Router.use('/backoffice', backofficeRouter);
apiV1Router.use('/ai', aiRouter);
apiV1Router.use('/property-documents', propertyDocumentsRouter);
apiV1Router.use('/onboarding-sessions', onboardingRouter);
apiV1Router.use('/purchase-commitments', purchaseCommitmentsRouter);
apiV1Router.use('/committee-approval-requests', committeeRouter);
apiV1Router.use('/committee/approval-requests', committeePortalRouter);
apiV1Router.use('/committee-approval', committeeExternalAccessRouter);
// M6 final remediation (design doc §20.8) — public contractor document link.
apiV1Router.use('/work-order-documents', workOrderDocumentAccessRouter);
// M7 (maintenance-m7 design §8.2) — public contractor submission link
// (purpose-scoped; separate from the read-only document link above).
apiV1Router.use('/work-order-submissions', workOrderSubmissionAccessRouter);
// M7 (design §6) — completion requirements configuration (OWNER/ADMIN).
apiV1Router.use('/completion-policies', completionPoliciesRouter);
// Public marketing website (docs/architecture/website-demo-enquiries.md) —
// unauthenticated demo enquiries, rate-limited per IP.
apiV1Router.use('/public', publicWebsiteRouter);
