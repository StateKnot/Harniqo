import { execFile } from 'node:child_process';
import { createPrivateKey, randomBytes, X509Certificate } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

const extensions = fileURLToPath(new URL('./certificate-extensions.cnf', import.meta.url));
const runnerId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const csrPattern = /^-----BEGIN CERTIFICATE REQUEST-----\r?\n[A-Za-z0-9+/=\r\n]+\r?\n-----END CERTIFICATE REQUEST-----\r?\n?$/u;

export async function readServiceFile(path: string, secret: boolean) {
  if (!isAbsolute(path) || await realpath(path) !== path) throw new Error('invalid_service_file');
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size === 0 || stat.size > 65536 || (stat.mode & (secret ? 0o077 : 0o022))
      || (secret && (stat.uid !== process.getuid?.() || stat.nlink !== 1))) throw new Error('invalid_service_file');
    return await handle.readFile();
  } finally { await handle.close(); }
}

export class InvalidRunnerCsr extends Error { }
export async function loadRunnerAuthority(openssl: string, caPath: string, keyPath: string) {
  if (!isAbsolute(openssl)) throw new Error('absolute_openssl_path_required');
  const [ca, key] = await Promise.all([readServiceFile(caPath, false), readServiceFile(keyPath, true)]);
  const issuer = new X509Certificate(ca);
  if (!issuer.ca || !issuer.checkPrivateKey(createPrivateKey(key))) throw new Error('invalid_runner_issuer');
  return {
    ca,
    async issue(id: string, csr: string) {
      if (!runnerId.test(id) || csr.length > 8192 || !csrPattern.test(csr)) throw new InvalidRunnerCsr();
      const now = Date.now();
      if (issuer.validFromDate.getTime() > now || issuer.validToDate.getTime() <= now + 86401_000) {
        throw new Error('runner_issuer_needs_rotation');
      }
      // x509 -req verifies the PKCS#10 signature. Override the subject and issue only our client profile.
      // A random positive <= 20-octet serial avoids a shared CA serial file across processes.
      const args = ['x509', '-req', '-CA', caPath, '-CAkey', keyPath, '-set_serial', '0x01' + randomBytes(18).toString('hex'),
        '-days', '1', '-sha256', '-subj', '/CN=' + id, '-copy_extensions', 'none', '-extfile', extensions, '-extensions', 'runner'];
      const certificatePem = await new Promise<string>((resolve, reject) => {
        const child = execFile(openssl, args, { timeout: 4000, maxBuffer: 16384, encoding: 'utf8' }, (error, result, stderr) => {
          if (!error) return resolve(result);
          if (/self.signature|request signature|certificate request|public key from|asn1 encoding/iu.test(stderr)) return reject(new InvalidRunnerCsr());
          reject(new Error('runner_signer_unavailable'));
        });
        child.stdin?.on('error', () => { });
        child.stdin?.end(csr);
      });
      const leaf = new X509Certificate(certificatePem);
      if (leaf.publicKey.asymmetricKeyType !== 'ec' || leaf.publicKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new InvalidRunnerCsr();
      if (leaf.subject !== 'CN=' + id || leaf.ca || !leaf.verify(issuer.publicKey) || leaf.keyUsage?.join() !== '1.3.6.1.5.5.7.3.2'
        || leaf.validToDate > issuer.validToDate || leaf.validToDate.getTime() > Date.now() + 86401_000) throw new Error('invalid_issued_certificate');
      return { certificatePem, fingerprint: leaf.fingerprint256.replaceAll(':', '').toLowerCase(), expiresAt: leaf.validToDate };
    },
  };
}
