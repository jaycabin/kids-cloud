/**
 * certs.mjs — 本地联调台 TLS 测试证书（逐次运行临时生成，不入库）。
 *
 * 用本机 openssl（OpenSSL 3.x）生成：
 *   - 测试 CA（自签，basicConstraints=CA:TRUE）           → 服务器证书签发者 / 客户端 ca 信任锚
 *   - 另一张无关 CA（自签）                                → "错误 CA" 用例的对照信任锚
 *   - 服务器证书（CN=localhost，SAN=IP:127.0.0.1,DNS:localhost，serverAuth）→ aedes TLS broker
 *
 * 私钥/证书只写进 os.tmpdir() 下的一次性临时目录，teardown() 时递归删除；仓库内不落任何证书/私钥。
 * 仅用于本地测试，禁止用于生产。
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function opensslFor(dir) {
  return (args) =>
    execFileSync('openssl', args, {
      cwd: dir,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30000,
    });
}

/** 生成一张自签 CA；返回 { keyFile, certFile }。 */
function createCa(openssl, dir, name, commonName) {
  const keyFile = path.join(dir, `${name}.key`);
  const certFile = path.join(dir, `${name}.crt`);
  openssl([
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-sha256',
    '-nodes',
    '-days',
    '2',
    '-keyout',
    keyFile,
    '-out',
    certFile,
    '-subj',
    `/CN=${commonName}`,
    '-addext',
    'basicConstraints=critical,CA:TRUE',
    '-addext',
    'keyUsage=critical,keyCertSign,cRLSign',
  ]);
  return { keyFile, certFile };
}

/** 用指定 CA 签发服务器证书（SAN 由 extFile 指定）。 */
function createServerCert(openssl, dir, name, subjectAltName, ca) {
  const keyFile = path.join(dir, `${name}.key`);
  const csrFile = path.join(dir, `${name}.csr`);
  const certFile = path.join(dir, `${name}.crt`);
  const extFile = path.join(dir, `${name}.ext.cnf`);
  writeFileSync(
    extFile,
    ['subjectAltName=' + subjectAltName, 'extendedKeyUsage=serverAuth', 'keyUsage=digitalSignature,keyEncipherment', ''].join('\n'),
  );
  openssl(['req', '-newkey', 'rsa:2048', '-sha256', '-nodes', '-keyout', keyFile, '-out', csrFile, '-subj', '/CN=localhost']);
  openssl([
    'x509',
    '-req',
    '-in',
    csrFile,
    '-CA',
    ca.certFile,
    '-CAkey',
    ca.keyFile,
    '-CAcreateserial',
    '-out',
    certFile,
    '-days',
    '2',
    '-sha256',
    '-extfile',
    extFile,
  ]);
  return { keyFile, certFile };
}

/**
 * 生成 TLS 测试证书集。
 * @returns {{dir: string, caFile: string, caCert: string, wrongCaFile: string, wrongCaCert: string,
 *            serverCert: string, serverKey: string, serverCertPem: string, cleanup: () => void}}
 */
export function generateTestCertificates() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kids-e2e-tls-'));
  const openssl = opensslFor(dir);

  const ca = createCa(openssl, dir, 'test-ca', 'kids-local-e2e test CA');
  const wrongCa = createCa(openssl, dir, 'wrong-ca', 'kids-local-e2e wrong CA');
  // 主服务器证书：IP SAN 供 mqtts://127.0.0.1，DNS SAN 供 servername=localhost 对照
  const server = createServerCert(openssl, dir, 'server', 'IP:127.0.0.1,DNS:localhost', ca);

  return {
    dir,
    caFile: ca.certFile,
    caCert: readFileSync(ca.certFile, 'utf8'),
    wrongCaFile: wrongCa.certFile,
    wrongCaCert: readFileSync(wrongCa.certFile, 'utf8'),
    serverCertFile: server.certFile,
    serverCert: readFileSync(server.certFile, 'utf8'),
    serverKeyFile: server.keyFile,
    serverKey: readFileSync(server.keyFile, 'utf8'),
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** 证书 SAN 解析辅助（node:crypto X509Certificate 已在调用方使用，这里只做预检）。 */
export function opensslVersion() {
  try {
    return execFileSync('openssl', ['version'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000 }).toString().trim();
  } catch {
    return null;
  }
}
