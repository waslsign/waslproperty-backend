import { inflateSync } from 'node:zlib';

/** Text drawn by pdf-lib (hex-string `<…> Tj` operators inside its
 * Flate-encoded content streams), decoded. Good enough to assert what a
 * generated issuance PDF does and does not print. */
export function extractPdfText(bytes: Uint8Array): string {
  const raw = Buffer.from(bytes).toString('latin1');
  const parts: string[] = [];
  const streamRe = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let match: RegExpExecArray | null;
  while ((match = streamRe.exec(raw)) !== null) {
    const body = Buffer.from(match[1]!, 'latin1');
    let content: string;
    try {
      content = inflateSync(body).toString('latin1');
    } catch {
      content = body.toString('latin1');
    }
    for (const tj of content.matchAll(/<([0-9A-Fa-f]*)>\s*Tj/g)) {
      parts.push(Buffer.from(tj[1]!, 'hex').toString('latin1'));
    }
    for (const tj of content.matchAll(/\(((?:\\.|[^\\)])*)\)\s*Tj/g)) {
      parts.push(tj[1]!);
    }
  }
  return parts.join('\n');
}
