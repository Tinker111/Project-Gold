const encoder = new TextEncoder();

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) {
    out += b.toString(16).padStart(2, '0');
  }
  return out;
}

function timingSafeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Signs `<timestamp>.<rawBody>` with HMAC-SHA256 using Web Crypto API
 * (works identically on Cloudflare Workers and Node 22).
 */
export async function signHmacSha256(
  secret: string,
  timestampSec: string,
  rawBody: string
): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign(
    'HMAC',
    key,
    encoder.encode(`${timestampSec}.${rawBody}`)
  );
  return bytesToHex(new Uint8Array(signature));
}

export async function verifyHmacRequest(params: {
  secret: string | undefined;
  timestampHeader: string | undefined;
  signatureHeader: string | undefined;
  rawBody: string;
  nowSec?: number;
  maxSkewSec?: number;
}): Promise<{ valid: boolean; reason?: string }> {
  if (!params.secret || params.secret.length < 16) {
    return { valid: false, reason: 'HMAC_SECRET_NOT_CONFIGURED' };
  }
  if (!params.timestampHeader || !params.signatureHeader) {
    return { valid: false, reason: 'MISSING_HMAC_HEADERS' };
  }

  const tsNum = Number(params.timestampHeader);
  if (!Number.isFinite(tsNum)) {
    return { valid: false, reason: 'INVALID_TIMESTAMP_HEADER' };
  }

  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
  const maxSkew = params.maxSkewSec ?? 300;
  if (Math.abs(nowSec - tsNum) > maxSkew) {
    return { valid: false, reason: 'HMAC_TIMESTAMP_EXPIRED' };
  }

  const expected = await signHmacSha256(
    params.secret,
    params.timestampHeader,
    params.rawBody
  );
  const provided = params.signatureHeader.replace(/^sha256=/i, '').toLowerCase();

  if (!timingSafeHexEqual(expected, provided)) {
    return { valid: false, reason: 'HMAC_SIGNATURE_MISMATCH' };
  }

  return { valid: true };
}
