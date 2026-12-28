import type { Request, Response } from 'express';
import { UnauthorizedError } from '../../errors/AppError.js';
import { getPrismaClient } from '../../lib/prisma.js';
import { WorkOrdersService } from './work-orders.service.js';
import {
  acknowledgeWorkOrderSchema,
  assignContractorSchema,
  cancelWorkOrderSchema,
  createWorkOrderSchema,
  issueWorkOrderSchema,
  revokeDocumentAccessSchema,
  updateCostSchema,
  updateStatusSchema,
  workOrderQuerySchema,
} from './work-orders.schemas.js';

const workOrdersService = new WorkOrdersService(getPrismaClient());

function requireAuth(req: Request) {
  if (!req.auth) throw new UnauthorizedError();
  return req.auth;
}

export async function createWorkOrder(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = createWorkOrderSchema.parse(req.body);
  const workOrder = await workOrdersService.create(auth.organisationId, auth.userId, input);
  res.status(201).json(workOrder);
}

export async function listWorkOrders(req: Request, res: Response) {
  const auth = requireAuth(req);
  const query = workOrderQuerySchema.parse(req.query);
  const result = await workOrdersService.list(auth.organisationId, auth, query);
  res.json(result);
}

export async function getWorkOrder(req: Request, res: Response) {
  const auth = requireAuth(req);
  const workOrder = await workOrdersService.getById(auth.organisationId, auth, req.params.id as string);
  res.json(workOrder);
}

export async function getWorkOrderByMaintenanceRequest(req: Request, res: Response) {
  const auth = requireAuth(req);
  const workOrder = await workOrdersService.findByMaintenanceRequestId(
    auth.organisationId,
    auth,
    req.params.maintenanceRequestId as string,
  );
  res.json(workOrder);
}

export async function updateWorkOrderStatus(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = updateStatusSchema.parse(req.body);
  const workOrder = await workOrdersService.updateStatus(
    auth.organisationId,
    auth.userId,
    req.params.id as string,
    input,
  );
  res.json(workOrder);
}

export async function assignWorkOrderContractor(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = assignContractorSchema.parse(req.body);
  const workOrder = await workOrdersService.assignContractor(
    auth.organisationId,
    auth.userId,
    req.params.id as string,
    input,
  );
  res.json(workOrder);
}

export async function getWorkOrderContractorEligibility(req: Request, res: Response) {
  const auth = requireAuth(req);
  const result = await workOrdersService.listContractorEligibility(
    auth.organisationId,
    req.params.id as string,
  );
  res.json(result);
}

export async function updateWorkOrderCost(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = updateCostSchema.parse(req.body);
  const workOrder = await workOrdersService.updateCost(
    auth.organisationId,
    req.params.id as string,
    input,
  );
  res.json(workOrder);
}

export async function previewWorkOrderIssuance(req: Request, res: Response) {
  const auth = requireAuth(req);
  const result = await workOrdersService.previewIssuance(auth.organisationId, auth, req.params.id as string);
  res.json(result);
}

export async function issueWorkOrder(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = issueWorkOrderSchema.parse(req.body);
  const workOrder = await workOrdersService.issueWorkOrder(auth.organisationId, auth, req.params.id as string, input);
  res.json(workOrder);
}

export async function listWorkOrderIssuanceDeliveryAttempts(req: Request, res: Response) {
  const auth = requireAuth(req);
  const attempts = await workOrdersService.listIssuanceDeliveryAttempts(auth.organisationId, req.params.id as string);
  res.json(attempts);
}

export async function resendWorkOrderIssuanceDocument(req: Request, res: Response) {
  const auth = requireAuth(req);
  const result = await workOrdersService.resendIssuanceDocument(auth.organisationId, auth.userId, req.params.id as string);
  res.json(result);
}

export async function getWorkOrderCancellationAssessment(req: Request, res: Response) {
  const auth = requireAuth(req);
  const assessment = await workOrdersService.getCancellationAssessment(auth.organisationId, req.params.id as string);
  res.json(assessment);
}

export async function cancelWorkOrder(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = cancelWorkOrderSchema.parse(req.body);
  const workOrder = await workOrdersService.cancelWorkOrder(auth.organisationId, auth, req.params.id as string, input);
  res.json(workOrder);
}

export async function listWorkOrderIssuanceDocuments(req: Request, res: Response) {
  const auth = requireAuth(req);
  const documents = await workOrdersService.listIssuanceDocuments(auth.organisationId, req.params.id as string);
  res.json(documents);
}

export async function downloadWorkOrderIssuanceDocument(req: Request, res: Response) {
  const auth = requireAuth(req);
  const result = await workOrdersService.getIssuanceDocumentDownloadUrl(
    auth.organisationId,
    req.params.id as string,
    req.params.documentId as string,
  );
  res.json(result);
}

export async function acknowledgeWorkOrder(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = acknowledgeWorkOrderSchema.parse(req.body);
  const workOrder = await workOrdersService.recordAcknowledgement(auth.organisationId, auth, req.params.id as string, input);
  res.json(workOrder);
}

export async function retryWorkOrderIssuanceDocumentGeneration(req: Request, res: Response) {
  const auth = requireAuth(req);
  const result = await workOrdersService.retryDocumentGeneration(
    auth.organisationId,
    auth,
    req.params.id as string,
    req.params.documentId as string,
  );
  res.json(result);
}

export async function listWorkOrderDocumentAccessTokens(req: Request, res: Response) {
  const auth = requireAuth(req);
  res.json(await workOrdersService.listDocumentAccessTokens(auth.organisationId, req.params.id as string));
}

export async function revokeWorkOrderDocumentAccessTokens(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = revokeDocumentAccessSchema.parse(req.body ?? {});
  res.json(await workOrdersService.revokeDocumentAccessTokens(auth.organisationId, auth, req.params.id as string, input.tokenId));
}
