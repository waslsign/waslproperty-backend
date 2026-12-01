import type { AiChannel, PrismaClient } from '@prisma/client';

export interface RecordAiAuditEventInput {
  organisationId: string;
  userId: string;
  conversationId?: string;
  channel: AiChannel;
  provider: string;
  model: string;
  toolNames: string[];
  /** Deliberately a plain string pair, not the M14 conversational
   * AiResourceType union — this audit row's targetResourceType/Id columns
   * are free-text metadata (see this service's own doc comment), used by
   * any AI call site including background document-processing jobs
   * (Phase 2) that have no reason to also be a valid frontend
   * resource-link type. */
  targetResource?: { resourceType: string; resourceId: string };
  success: boolean;
  latencyMs: number;
  inputTokens?: number;
  outputTokens?: number;
  guardrailEvent?: string | null;
  errorCode?: string;
}

/**
 * Every AI turn's audit trail — deliberately metadata-only. Written here:
 * who/org/conversation/channel/provider/model, which tools ran (names
 * only, in order), which resource (if any) the turn was scoped to,
 * success/failure, latency, token usage, and which guardrail (if any)
 * fired. Never written: the user's message text, the model's answer text,
 * any tool arguments or results, or any chain-of-thought — none of that
 * belongs in an audit trail, and this service has no parameter shape that
 * would even let a caller pass it in by mistake.
 */
export class AiAuditService {
  constructor(private readonly prisma: PrismaClient) {}

  async record(input: RecordAiAuditEventInput): Promise<void> {
    await this.prisma.aiAuditEvent.create({
      data: {
        organisationId: input.organisationId,
        userId: input.userId,
        conversationId: input.conversationId,
        channel: input.channel,
        provider: input.provider,
        model: input.model,
        toolNames: input.toolNames,
        targetResourceType: input.targetResource?.resourceType,
        targetResourceId: input.targetResource?.resourceId,
        success: input.success,
        latencyMs: input.latencyMs,
        inputTokens: input.inputTokens,
        outputTokens: input.outputTokens,
        guardrailEvent: input.guardrailEvent ?? undefined,
        errorCode: input.errorCode,
      },
    });
  }
}
