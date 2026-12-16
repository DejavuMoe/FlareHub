/**
 * A key pair and a certificate signing request for it, made here so an Origin CA certificate can be issued without
 * the user running openssl. The private key leaves this function once and is never stored.
 *
 * Only what Cloudflare's Origin CA needs is encoded: PKCS#10 with a common name and no extensions (the hostnames
 * of the certificate travel next to the CSR in the API request, not inside it).
 */

export type OriginKeyType = 'rsa' | 'ecc';

/** DER: tag, definite length, content. */
export function der(tag: number, ...parts: Uint8Array[]): Uint8Array {
  const length = parts.reduce((sum, part) => sum + part.length, 0);
  const header = length < 0x80 ? [length]
    : length < 0x100 ? [0x81, length]
    : length < 0x10000 ? [0x82, length >> 8, length & 0xff]
    : [0x83, length >> 16, (length >> 8) & 0xff, length & 0xff];
  const out = new Uint8Array(new ArrayBuffer(1 + header.length + length));
  out[0] = tag;
  out.set(header, 1);
  let offset = 1 + header.length;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** A non-negative INTEGER from big-endian bytes: no superfluous leading zeros, one added when the top bit is set. */
export function derInteger(bytes: Uint8Array): Uint8Array {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) start++;
  const trimmed = bytes.subarray(start);
  return (trimmed[0]! & 0x80) ? der(0x02, new Uint8Array([0]), trimmed) : der(0x02, trimmed);
}

const OID_COMMON_NAME = new Uint8Array([0x06, 0x03, 0x55, 0x04, 0x03]);
/** ecdsa-with-SHA256 (1.2.840.10045.4.3.2); the algorithm takes no parameters. */
const ALG_ECDSA_SHA256 = der(0x30, new Uint8Array([0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]));
/** sha256WithRSAEncryption (1.2.840.113549.1.1.11) with the NULL parameters RSA requires. */
const ALG_RSA_SHA256 = der(0x30, new Uint8Array([0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b]), new Uint8Array([0x05, 0x00]));

export function pem(label: string, bytes: Uint8Array): string {
  const base64 = Buffer.from(bytes).toString('base64');
  return `-----BEGIN ${label}-----\n${base64.match(/.{1,64}/g)!.join('\n')}\n-----END ${label}-----\n`;
}

export async function generateKeyAndCsr(commonName: string, keyType: OriginKeyType): Promise<{ csr: string; privateKey: string }> {
  const ecc = keyType === 'ecc';
  const algorithm = ecc
    ? { name: 'ECDSA', namedCurve: 'P-256' }
    : { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' };
  const keys = await crypto.subtle.generateKey(algorithm, true, ['sign', 'verify']) as CryptoKeyPair;
  const publicKeyInfo = new Uint8Array(await crypto.subtle.exportKey('spki', keys.publicKey));

  const subject = der(0x30, der(0x31, der(0x30, OID_COMMON_NAME, der(0x0c, new TextEncoder().encode(commonName)))));
  const requestInfo = der(0x30,
    new Uint8Array([0x02, 0x01, 0x00]), // version 1
    subject,
    publicKeyInfo,
    new Uint8Array([0xa0, 0x00]),       // no attributes
  );

  const raw = new Uint8Array(await crypto.subtle.sign(ecc ? { name: 'ECDSA', hash: 'SHA-256' } : { name: 'RSASSA-PKCS1-v1_5' }, keys.privateKey, requestInfo as Uint8Array<ArrayBuffer>));
  // WebCrypto returns an ECDSA signature as r‖s; X.509 structures carry it as SEQUENCE { r, s }.
  const signature = ecc ? der(0x30, derInteger(raw.subarray(0, raw.length / 2)), derInteger(raw.subarray(raw.length / 2))) : raw;
  const request = der(0x30, requestInfo, ecc ? ALG_ECDSA_SHA256 : ALG_RSA_SHA256, der(0x03, new Uint8Array([0]), signature));

  const privateKey = new Uint8Array(await crypto.subtle.exportKey('pkcs8', keys.privateKey));
  return { csr: pem('CERTIFICATE REQUEST', request), privateKey: pem('PRIVATE KEY', privateKey) };
}
