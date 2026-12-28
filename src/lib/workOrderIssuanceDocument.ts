import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

/**
 * M6 — the formal Work Order Issuance document (design doc §6). Unlike
 * quoteAcceptanceDocument.ts's two generators, this one carries no
 * signature boxes: Approval & Acceptance (and any WaslSign signature
 * workflow it required) has already completed by the time a work order
 * reaches ISSUED — this document is the one-way formal instruction handed
 * to the contractor afterwards, never itself a thing to be signed.
 */
export interface WorkOrderIssuanceDocumentInput {
  workOrderReference: string;
  jobReference: string | null;
  issuingOrganisationName: string;
  propertyName: string;
  propertyAddress: string;
  spaceName?: string | null;
  contractorName: string;
  /** e.g. "Quotation Q-1042 dated 1 Dec 2026 (original)" or "Contractor
   * quotation received 3 Dec 2026 (revision 2)" — see
   * WorkOrdersService.describeQuoteRevision. Never the internal quote id. */
  governingQuoteDescription: string;
  scopeOfWork: string;
  inclusions?: string | null;
  exclusions?: string | null;
  /** The governing quotation's own amount excluding GST, and its GST. */
  amountExclGst: string;
  gstAmount: string;
  /** Sum of every APPROVED variation's amount at the time this version was
   * generated — printed only when non-zero (a post-issuance variation
   * produces a new document version with this updated; design doc §6.3/§11). */
  approvedVariationsAmount?: string | null;
  /** Current authorised total = original amount + approved variations. */
  totalAmount: string;
  currencyCode: string;
  siteContactName?: string | null;
  siteAccessInstructions?: string | null;
  commencementDate?: string | null;
  completionDate?: string | null;
  warrantyInfo?: string | null;
  /** Configured per-property default conditions text
   * (FinancialConfiguration.defaultWorkOrderConditions) — never
   * hardcoded; printed only when the property has one configured. */
  conditions?: string | null;
  supportingDocumentNames: string[];
  issuanceDate: string;
  issuedByName: string;
}

export interface WorkOrderIssuanceDocument {
  bytes: Uint8Array;
}

const PAGE_WIDTH = 612;
const PAGE_HEIGHT = 792;

export async function generateWorkOrderIssuanceDocument(
  input: WorkOrderIssuanceDocumentInput,
): Promise<WorkOrderIssuanceDocument> {
  const doc = await PDFDocument.create();
  // M6 final remediation (design doc §20.3) — the PDF is a pure function of
  // its snapshot: pdf-lib would otherwise stamp the wall-clock time into the
  // document info, so re-rendering the stored snapshot could never reproduce
  // the stored bytes (and their recorded sha256). Dated from the snapshot.
  const documentDate = new Date(`${input.issuanceDate}T00:00:00.000Z`);
  if (!Number.isNaN(documentDate.getTime())) {
    doc.setCreationDate(documentDate);
    doc.setModificationDate(documentDate);
  }
  let page = doc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);

  let y = 740;
  const left = 56;
  const lineGap = 18;
  const bottomMargin = 64;

  const ensureRoom = (needed: number) => {
    if (y - needed < bottomMargin) {
      page = doc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
      y = 740;
    }
  };

  const drawTitle = (text: string) => {
    ensureRoom(40);
    page.drawText(text, { x: left, y, size: 18, font: bold, color: rgb(0.15, 0.1, 0.2) });
    y -= 30;
  };
  const drawSectionHeading = (text: string) => {
    ensureRoom(30);
    y -= 6;
    page.drawText(text, { x: left, y, size: 12, font: bold });
    y -= 18;
  };
  const drawLabelValue = (label: string, value: string) => {
    // Values wrap within the right margin (e.g. a long property address)
    // rather than running off the page.
    const valueX = left + 190;
    const maxValueWidth = PAGE_WIDTH - left - valueX;
    const lines: string[] = [];
    let line = '';
    for (const word of value.split(' ')) {
      const candidate = line ? `${line} ${word}` : word;
      if (line && font.widthOfTextAtSize(candidate, 11) > maxValueWidth) {
        lines.push(line);
        line = word;
      } else {
        line = candidate;
      }
    }
    lines.push(line);
    ensureRoom(lineGap + (lines.length - 1) * 14);
    page.drawText(label, { x: left, y, size: 10, font: bold, color: rgb(0.3, 0.3, 0.3) });
    lines.forEach((text, index) => {
      page.drawText(text, { x: valueX, y: y - index * 14, size: 11, font, color: rgb(0, 0, 0) });
    });
    y -= lineGap + (lines.length - 1) * 14;
  };
  const drawParagraph = (text: string) => {
    const words = text.split(' ');
    let line = '';
    const maxWidth = 500;
    for (const word of words) {
      const candidate = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(candidate, 11) > maxWidth) {
        ensureRoom(16);
        page.drawText(line, { x: left, y, size: 11, font });
        y -= 16;
        line = word;
      } else {
        line = candidate;
      }
    }
    if (line) {
      ensureRoom(16);
      page.drawText(line, { x: left, y, size: 11, font });
      y -= 16;
    }
  };

  drawTitle('Formal Work Order');
  drawLabelValue('Work Order reference', input.workOrderReference);
  if (input.jobReference) drawLabelValue('Job reference', input.jobReference);
  drawLabelValue('Issuing organisation', input.issuingOrganisationName);
  drawLabelValue('Property', `${input.propertyName}, ${input.propertyAddress}`);
  if (input.spaceName) drawLabelValue('Lot / location', input.spaceName);
  drawLabelValue('Contractor', input.contractorName);
  drawLabelValue('Governing quote', input.governingQuoteDescription);
  drawLabelValue('Issuance date', input.issuanceDate);
  drawLabelValue('Authorised by', input.issuedByName);

  drawSectionHeading('Scope of work');
  drawParagraph(input.scopeOfWork);
  if (input.inclusions) {
    y -= 6;
    page.drawText('Inclusions', { x: left, y, size: 10, font: bold, color: rgb(0.3, 0.3, 0.3) });
    y -= 14;
    drawParagraph(input.inclusions);
  }
  if (input.exclusions) {
    y -= 6;
    page.drawText('Exclusions', { x: left, y, size: 10, font: bold, color: rgb(0.3, 0.3, 0.3) });
    y -= 14;
    drawParagraph(input.exclusions);
  }

  drawSectionHeading('Commercial summary');
  drawLabelValue('Quotation (excl. GST)', `${input.amountExclGst} ${input.currencyCode}`);
  drawLabelValue('Quotation GST', `${input.gstAmount} ${input.currencyCode}`);
  if (input.approvedVariationsAmount && Number(input.approvedVariationsAmount) !== 0) {
    drawLabelValue('Approved variations', `${input.approvedVariationsAmount} ${input.currencyCode}`);
  }
  drawLabelValue('Total authorised (incl. GST)', `${input.totalAmount} ${input.currencyCode}`);

  drawSectionHeading('Site and schedule');
  if (input.siteContactName) drawLabelValue('Site contact', input.siteContactName);
  if (input.siteAccessInstructions) {
    page.drawText('Site access', { x: left, y, size: 10, font: bold, color: rgb(0.3, 0.3, 0.3) });
    y -= 14;
    drawParagraph(input.siteAccessInstructions);
  }
  if (input.commencementDate) drawLabelValue('Commencement', input.commencementDate);
  if (input.completionDate) drawLabelValue('Completion', input.completionDate);

  if (input.warrantyInfo) {
    drawSectionHeading('Warranty');
    drawParagraph(input.warrantyInfo);
  }

  if (input.conditions) {
    drawSectionHeading('Conditions');
    drawParagraph(input.conditions);
  }

  if (input.supportingDocumentNames.length > 0) {
    drawSectionHeading('Supporting documents');
    for (const name of input.supportingDocumentNames) {
      ensureRoom(16);
      page.drawText(`- ${name}`, { x: left, y, size: 10, font });
      y -= 15;
    }
  }

  const bytes = await doc.save();
  return { bytes };
}
