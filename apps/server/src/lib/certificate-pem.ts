import { X509Certificate, createPrivateKey, type KeyObject } from 'node:crypto';
import { ApiError } from './errors';

/**
 * Checks a certificate and its private key before they are sent to Cloudflare, so the person uploading learns
 * what is wrong next to the field at fault instead of from a generic upstream error. Nothing here is stored or
 * logged; the key is only parsed to compare it with the certificate.
 *
 * Each refusal carries a `code` (and the `field` it concerns) that the UI turns into a message in its language.
 */

export interface InspectedCertificate {
  /** DNS names of the leaf certificate (Subject Alternative Name, or the common name when there is none). */
  hosts: string[];
  expiresOn: string;
  issuer: string;
}

function refuse(code: string, field: 'certificate' | 'privateKey', message: string, extra: Record<string, unknown> = {}): never {
  throw new ApiError(400, message, { code, field, ...extra });
}

function hostsOf(cert: X509Certificate): string[] {
  const names = (cert.subjectAltName ?? '').split(/,\s*/)
    .filter((entry) => entry.startsWith('DNS:')).map((entry) => entry.slice(4).toLowerCase());
  if (names.length) return [...new Set(names)];
  const commonName = /(?:^|\n)CN=([^\n]+)/.exec(cert.subject)?.[1];
  return commonName ? [commonName.toLowerCase()] : [];
}

/** Common name of the issuer, else the whole issuer line. */
const issuerName = (cert: X509Certificate) => /(?:^|\n)CN=([^\n]+)/.exec(cert.issuer)?.[1] ?? cert.issuer.replace(/\n/g, ', ');

export function inspectCertificatePair(certificatePem: string, privateKeyPem: string, options: { zoneName?: string; now?: Date } = {}): InspectedCertificate {
  let cert: X509Certificate;
  try {
    // A bundle is the leaf followed by its intermediates; the leaf comes first.
    cert = new X509Certificate(certificatePem);
  } catch {
    refuse('certificate_invalid', 'certificate', 'The certificate is not a PEM-encoded X.509 certificate');
  }
  let key: KeyObject;
  try {
    key = createPrivateKey(privateKeyPem);
  } catch (err) {
    const encrypted = /ENCRYPTED/.test(privateKeyPem) || /passphrase/i.test(err instanceof Error ? err.message : '');
    refuse(encrypted ? 'private_key_encrypted' : 'private_key_invalid', 'privateKey', encrypted
      ? 'The private key is protected by a passphrase; upload it unencrypted'
      : 'The private key is not a PEM-encoded private key');
  }
  if (!cert.checkPrivateKey(key)) refuse('key_mismatch', 'privateKey', 'The private key does not belong to this certificate');
  const expiresOn = cert.validToDate;
  if (expiresOn.getTime() <= (options.now ?? new Date()).getTime()) {
    refuse('certificate_expired', 'certificate', `The certificate expired on ${expiresOn.toISOString()}`, { expiresOn: expiresOn.toISOString() });
  }
  const hosts = hostsOf(cert);
  if (options.zoneName) {
    const zone = options.zoneName.toLowerCase();
    const inZone = hosts.some((host) => {
      const bare = host.replace(/^\*\./, '');
      return bare === zone || bare.endsWith(`.${zone}`);
    });
    if (!inZone) refuse('certificate_foreign', 'certificate', `The certificate covers none of the hostnames of ${zone}: ${hosts.join(', ') || 'no names'}`, { hosts });
  }
  return { hosts, expiresOn: expiresOn.toISOString(), issuer: issuerName(cert) };
}
