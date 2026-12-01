import { createHmac, X509Certificate } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, type Stats } from "node:fs";
import { open } from "node:fs/promises";

type RemoteConfig = { publicOrigin: string; remotePort: number; proxySecret: string };
export const remoteTlsName = "windrose-workstation.internal";
const localFileFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const localFileSizeLimit = 16_384;

function validateLocalFile(metadata: Stats, privateFile: boolean, invalid: string) {
  const owner = process.getuid?.();
  const trustedOwner = owner === undefined || metadata.uid === owner || (!privateFile && metadata.uid === 0);
  if (!metadata.isFile() || !trustedOwner || metadata.mode & (privateFile ? 0o077 : 0o022) ||
      metadata.size === 0 || metadata.size > localFileSizeLimit) {
    throw new Error(invalid);
  }
}

function readLocalFile(filename: string, privateFile: boolean, invalid: string): Buffer {
  const file = openSync(filename, localFileFlags);
  try {
    validateLocalFile(fstatSync(file), privateFile, invalid);
    return readFileSync(file);
  } finally {
    closeSync(file);
  }
}

const invalidRemoteTlsFile = "远程 TLS 文件的大小、所有者或权限无效";

export async function readPrivateLocalFile(filename: string, invalid: string): Promise<Buffer> {
  const file = await open(filename, localFileFlags);
  try {
    const metadata = await file.stat();
    validateLocalFile(metadata, true, invalid);
    // Keep the byte limit even if an editor grows the open file after stat().
    const bytes = Buffer.allocUnsafe(metadata.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (!offset || offset === bytes.length) throw new Error(invalid);
    return bytes.subarray(0, offset);
  } finally {
    await file.close();
  }
}

export function loadRemoteCertificate(filename: string, tlsName = remoteTlsName): Buffer {
  const pem = readLocalFile(filename, false, invalidRemoteTlsFile);
  const invalid = "远程 TLS 文件必须包含一张有效的 Windrose 工作机证书";
  const text = pem.toString("utf8").trim();
  if (!/^-----BEGIN CERTIFICATE-----\r?\n(?:[A-Za-z0-9+/=]+\r?\n)+-----END CERTIFICATE-----$/.test(text)) {
    throw new Error(invalid);
  }
  let certificate: X509Certificate;
  try {
    certificate = new X509Certificate(pem);
  } catch {
    throw new Error(invalid);
  }
  const now = Date.now();
  if (certificate.ca || certificate.subject !== certificate.issuer || !certificate.verify(certificate.publicKey) ||
      !certificate.keyUsage?.includes("1.3.6.1.5.5.7.3.1") ||
      certificate.subjectAltName !== `DNS:${tlsName}` ||
      !(certificate.validFromDate.getTime() <= now && now < certificate.validToDate.getTime())) {
    throw new Error(invalid);
  }
  return pem;
}

export function loadRemotePrivateKey(filename: string): Buffer {
  return readLocalFile(filename, true, invalidRemoteTlsFile);
}

export function validRemotePort(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535;
}

export function isRemoteOrigin(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const url = URL.parse(value);
  if (!url || url.origin !== value) return false;
  return url.protocol === "https:" ||
    (url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname));
}

export function remoteHealthProof(secret: string | Buffer, nonce: string): string {
  return createHmac("sha256", secret).update("windrose-remote-health-v1\n").update(nonce).digest("hex");
}

export function loadRemoteConfig(filename: string, optional = false): RemoteConfig | undefined {
  let file: number;
  try {
    file = openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const metadata = fstatSync(file);
    if (!metadata.isFile() || metadata.mode & 0o077 ||
        (process.getuid && metadata.uid !== process.getuid())) {
      throw new Error("远程配置需要由工作机用户持有，且只允许该用户读取");
    }
    if (metadata.size > 4096) throw new Error("远程配置文件过大");
    const invalid = "远程配置需要有效的 publicOrigin、remotePort 和 proxySecret";
    let content: Partial<RemoteConfig> | null;
    try {
      content = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      throw new Error(invalid);
    }
    const { publicOrigin, remotePort, proxySecret } = content ?? {};
    if (!isRemoteOrigin(publicOrigin) || !validRemotePort(remotePort) ||
        typeof proxySecret !== "string" || !/^[A-Za-z0-9_-]{32,128}$/.test(proxySecret)) {
      throw new Error(invalid);
    }
    return { publicOrigin, remotePort, proxySecret };
  } finally {
    closeSync(file);
  }
}
