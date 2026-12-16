import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { der, derInteger, pem } from '../lib/csr';

/**
 * A self-signed ECDSA P-256 certificate and its key, made on the spot. The demo's self-check and the server tests
 * upload these where a real certificate is needed, so no private key ever has to be committed to the repository.
 */

const OID_COMMON_NAME = new Uint8Array([0x06, 0x03, 0x55, 0x04, 0x03]);
const OID_SUBJECT_ALT_NAME = new Uint8Array([0x06, 0x03, 0x55, 0x1d, 0x11]);
const ALG_ECDSA_SHA256 = der(0x30, new Uint8Array([0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]));
const text = (value: string) => new TextEncoder().encode(value);

/** X.509 time: UTCTime until 2049, GeneralizedTime from 2050 on (RFC 5280 §4.1.2.5). */
function time(date: Date): Uint8Array {
  const iso = date.toISOString().replace(/[-:T]/g, '').slice(0, 14) + 'Z';
  return date.getUTCFullYear() < 2050 ? der(0x17, text(iso.slice(2))) : der(0x18, text(iso));
}

export function selfSignedCertificate(hosts: string[], options: { notBefore?: Date; notAfter?: Date } = {}): { certificate: string; privateKey: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const name = der(0x30, der(0x31, der(0x30, OID_COMMON_NAME, der(0x0c, text(hosts[0]!)))));
  const notBefore = options.notBefore ?? new Date(Date.now() - 60_000);
  const notAfter = options.notAfter ?? new Date(Date.now() + 365 * 86_400_000);
  const altNames = der(0x30, ...hosts.map((host) => der(0x82, text(host))));
  const serial = randomBytes(16);
  serial[0]! &= 0x7f;
  const tbs = der(0x30,
    new Uint8Array([0xa0, 0x03, 0x02, 0x01, 0x02]), // v3
    derInteger(serial),
    ALG_ECDSA_SHA256,
    name,
    der(0x30, time(notBefore), time(notAfter)),
    name,
    new Uint8Array(publicKey.export({ type: 'spki', format: 'der' })),
    der(0xa3, der(0x30, der(0x30, OID_SUBJECT_ALT_NAME, der(0x04, altNames)))),
  );
  // Node signs EC keys in DER (SEQUENCE { r, s }), which is what X.509 carries.
  const signature = new Uint8Array(sign('sha256', tbs, privateKey));
  const certificate = der(0x30, tbs, ALG_ECDSA_SHA256, der(0x03, new Uint8Array([0]), signature));
  return { certificate: pem('CERTIFICATE', certificate), privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string };
}
