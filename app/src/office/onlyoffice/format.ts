// OnlyOffice internal document format ("DOCY;v5;<len>;<base64>", XLSY, PPTY), as returned by asc_nativeGetFile().

/** Signature + version ("DOCY;v5"), or null if not an internal-format document. */
export function internalFormatOf(bin: string | Uint8Array): string | null {
  const head = typeof bin === 'string' ? bin.slice(0, 16) : Buffer.from(bin.subarray(0, 16)).toString('latin1');
  const m = /^(DOCY|XLSY|PPTY);v(\d+);/.exec(head);
  return m ? `${m[1]};v${m[2]}` : null;
}

/** Does an extracted document contain a text? (strings are stored in UTF-16LE or UTF-8 in the binary part) */
export function binContains(bin: string, text: string): boolean {
  const parts = bin.split(';');
  const buf = Buffer.from(parts.slice(3).join(';'), 'base64');
  return buf.includes(Buffer.from(text, 'utf16le')) || buf.includes(Buffer.from(text, 'utf8'));
}
