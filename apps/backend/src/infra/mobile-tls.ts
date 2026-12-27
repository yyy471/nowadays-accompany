import "reflect-metadata";
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, timingSafeEqual, verify } from "node:crypto";
import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import type { MobileAddress } from "../domain/mobile-link.js";

export function mobileAddresses(): MobileAddress[] {
  return Object.entries(networkInterfaces()).flatMap(([name, entries]) =>
    (entries ?? []).filter(n => n.family === "IPv4" && !n.internal && isHomeIP(n.address) && n.cidr && n.netmask !== "0.0.0.0")
      .map(n => ({ address: n.address, mask: n.netmask, name })));
}

function isHomeIP(ip: string) {
  return isIPv4(ip) && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2[0-9]|3[01])\.)/.test(ip);
}

// 只以实际 socket 地址为准。回环地址只能由离线测试的接口清单提供。
export function sameMobileNetwork(local: MobileAddress, peer: string | undefined) {
  if (!peer || !isIPv4(peer) || !isIPv4(local.mask)) return false;
  if (local.address === "127.0.0.1") return peer === local.address;
  if (!isHomeIP(peer) || !isHomeIP(local.address)) return false;
  const bytes = local.address.split(".").map(Number);
  const mask = local.mask.split(".").map(Number);
  return peer.split(".").every((s, i) => ((Number(s) ^ bytes[i]!) & mask[i]!) === 0);
}

export function hashMobile(value: string | Buffer) {
  return createHash("sha256").update(value).digest("base64url");
}

export function sameSecret(a: string, b: string) {
  const left = Buffer.from(a), right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function signInValid(spki: string, signature: string, fields: string[]) {
  if (!/^[A-Za-z0-9_-]{100,160}$/.test(spki) || !/^[A-Za-z0-9_-]{80,110}$/.test(signature)) return false;
  try {
    const key = createPublicKey({ key: Buffer.from(spki, "base64url"), format: "der", type: "spki" });
    if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1" ||
      key.export({ format: "der", type: "spki" }).toString("base64url") !== spki) return false;
    return verify("sha256", Buffer.from(fields.join("\n")), key, Buffer.from(signature, "base64url"));
  } catch { return false; }
}

export function newHostIdentity() {
  return generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
}

export function mobilePin(key: string) {
  return hashMobile(createPublicKey(key).export({ format: "der", type: "spki" }));
}

export async function mobileCertificate(key: string, address: string) {
  const x509 = await import("@peculiar/x509");
  const privateKey = createPrivateKey(key);
  const publicKey = createPublicKey(privateKey);
  const algorithm = { name: "ECDSA", namedCurve: "P-256" };
  const cert = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: "01" + randomBytes(15).toString("hex"),
    name: "CN=Nowadays Companion",
    notBefore: new Date(Date.now() - 24 * 60 * 60_000),
    notAfter: new Date(Date.now() + 364 * 24 * 60 * 60_000),
    keys: {
      privateKey: privateKey.toCryptoKey(algorithm, false, ["sign"]),
      publicKey: publicKey.toCryptoKey(algorithm, true, ["verify"]),
    },
    signingAlgorithm: { name: "ECDSA", hash: "SHA-256" },
    extensions: [
      new x509.BasicConstraintsExtension(false, undefined, true),
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
      new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth]),
      new x509.SubjectAlternativeNameExtension([{ type: "ip", value: address }]),
    ],
  });
  return { key, cert: cert.toString("pem") };
}
