import type { Request, Response } from 'express';
import { getPrismaClient } from '../../lib/prisma.js';
import { WorkOrderDocumentAccessService } from './work-order-document-access.service.js';

const access = new WorkOrderDocumentAccessService(getPrismaClient());

export async function getPublicWorkOrderDocument(req: Request, res: Response) {
  res.json(await access.getPublicDocument(req.params.token as string));
}

export async function downloadPublicWorkOrderDocument(req: Request, res: Response) {
  res.json(await access.issueDownload(req.params.token as string, { ip: req.ip, userAgent: req.get('user-agent') }));
}
