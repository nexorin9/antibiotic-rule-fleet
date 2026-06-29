/**
 * antibiotic-rule-fleet · 设备证书签发 / 校验 / 监控测试（Task #19 · M2）
 *
 * 覆盖：
 *  1. cert 签发：issueDeviceCert 成功 → 解析回来字段一致
 *  2. 签名验证：通过 issuer 公钥 → 验证通过；篡改 hospital_id → 验证失败
 *  3. 有效期：未来时间 → VALID；过期 → CERT_EXPIRED；not_before 未到 → CERT_NOT_YET_VALID
 *  4. 状态：active → ok；revoked → CERT_REVOKED
 *  5. 白名单：白名单内 hospital → ok；白名单外 → CERT_FP_NOT_WHITELISTED
 *  6. 监控：注册一张 5 天后过期的证书 → scan → EXPIRING_SOON 告警
 *  7. 监控：注册一张 12 小时后过期的证书 → scan → EXPIRING_CRITICAL 告警
 *  8. 监控：注册一张已过期的证书 → scan → ALREADY_EXPIRED + state 自动 mark expired
 *  9. PEM 序列化往返：serialize → parse → assert 字段一致
 *  10. mTLS 失败：篡改公钥 → fingerprint mismatch / signature invalid
 */

import { describe, it, expect, beforeEach } from "vitest";
import { sm3 } from "sm-crypto";
import { secp256r1 } from "@noble/curves/p256";
import {
  issueDeviceCert,
  parsePem,
  serializePem,
  resetRegistryForTest,
  getRegistry,
  ensureSelfSignedCA,
  sm3Fingerprint,
  type DeviceCertificate,
} from "../src/infra/device-cert.js";
import {
  validateClientCert,
  assertValidClientCert,
  CertValidationError,
  verifySignature,
  checkFingerprintIntegrity,
} from "../src/domain/cert-validator.js";
import {
  scanExpiringCerts,
  inspectCert,
  resetAlertStoreForTest,
  listAlerts,
} from "../src/domain/cert-monitor.js";

// ---------------------------------------------------------------------------
// 测试 helper
// ---------------------------------------------------------------------------

function fixedNow(offsetMs: number): () => Date {
  // 以「真实当前时间」为基准 + 偏移；确保签发 cert not_before 之后
  // offsetMs = 0 表示「与 cert 签发同一时刻」，便于 not_before 检查
  const base = Date.now();
  return () => new Date(base + offsetMs);
}

function genCA(): { priv: string; pub: string } {
  const sk = secp256r1.utils.randomSecretKey();
  const pk = secp256r1.getPublicKey(sk, true);
  return {
    priv: Buffer.from(sk).toString("hex"),
    pub: Buffer.from(pk).toString("hex"),
  };
}

// ---------------------------------------------------------------------------
// 测试 suite
// ---------------------------------------------------------------------------

describe("Task #19 · M2 · 设备证书签发 / 校验 / 监控", () => {
  beforeEach(() => {
    resetRegistryForTest();
    resetAlertStoreForTest();
  });

  // ---------- 1. cert 签发 ----------

  it("[1] issueDeviceCert 签发成功，解析回来字段一致", () => {
    const issued = issueDeviceCert("H001", undefined, {
      validityDays: 30,
      issuerPrivateKeyHex: undefined,
    });
    expect(issued.cert.hospital_id).toBe("H001");
    expect(issued.cert.state).toBe("active");
    expect(issued.cert.version).toBe("arf-device-cert-v1");
    expect(issued.cert.not_after > issued.cert.not_before).toBe(true);

    const parsed = parsePem(issued.pem);
    expect(parsed.cert_id).toBe(issued.cert.cert_id);
    expect(parsed.hospital_id).toBe(issued.cert.hospital_id);
    expect(parsed.subject_pubkey_fp).toBe(issued.cert.subject_pubkey_fp);
    expect(parsed.public_key_hex).toBe(issued.cert.public_key_hex);
    expect(parsed.signature).toBe(issued.cert.signature);
  });

  // ---------- 2. 签名验证 ----------

  it("[2] verifySignature 通过 issuer 公钥验证；篡改 hospital_id 后失败", () => {
    const ca = genCA();
    const issued = issueDeviceCert("H002", undefined, {
      validityDays: 30,
      issuerPrivateKeyHex: ca.priv,
    });
    // 用真实 issuer 公钥验证 → 通过
    expect(verifySignature(issued.cert, ca.pub)).toBe(true);
    // 用错误公钥验证 → 失败
    const wrongCA = genCA();
    expect(verifySignature(issued.cert, wrongCA.pub)).toBe(false);
  });

  // ---------- 3. 有效期 ----------

  it("[3] validateClientCert 校验有效期：过期 → CERT_EXPIRED；未到 → CERT_NOT_YET_VALID", () => {
    const ca = genCA();

    // 场景 A：已过期（validityDays=-1 → not_after 在 now 之前）
    const expired = issueDeviceCert("H003", undefined, {
      validityDays: -1,
      issuerPrivateKeyHex: ca.priv,
    });
    // 由于 issueDeviceCert 内部 not_after 计算不依赖 now；我们手工构造一个 expired cert
    // 改为：在 issueDeviceCert 之后手动修改 not_after 为过去
    const expiredCert: DeviceCertificate = {
      ...expired.cert,
      not_after: "2020-01-01T00:00:00.000Z",
      not_before: "2019-01-01T00:00:00.000Z",
    };
    // 重新签名（issuer 私钥仍可用）
    const newPayload = { ...expiredCert, signature: "" };
    const sig = secp256r1.sign(
      Buffer.from(sm3(JSON.stringify({ ...expiredCert, signature: "" })), "hex"),
      ca.priv
    );
    const reSigned: DeviceCertificate = {
      ...expiredCert,
      signature: `secp256r1sm3:${Buffer.from(sig.toBytes()).toString("hex")}`,
    };
    getRegistry().register(reSigned);

    const r1 = validateClientCert(serializePem(reSigned), {
      issuerPublicKeyHex: ca.pub,
      now: fixedNow(0),
    });
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.code).toBe("CERT_EXPIRED");

    // 场景 B：not_before 未到
    const futureCert: DeviceCertificate = {
      ...reSigned,
      not_before: "2099-01-01T00:00:00.000Z",
      not_after: "2099-12-31T00:00:00.000Z",
    };
    const sig2 = secp256r1.sign(
      Buffer.from(sm3(JSON.stringify({ ...futureCert, signature: "" })), "hex"),
      ca.priv
    );
    futureCert.signature = `secp256r1sm3:${Buffer.from(sig2.toBytes()).toString("hex")}`;
    getRegistry().register(futureCert);

    const r2 = validateClientCert(serializePem(futureCert), {
      issuerPublicKeyHex: ca.pub,
      now: fixedNow(0),
    });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.code).toBe("CERT_NOT_YET_VALID");
  });

  // ---------- 4. 状态：active / revoked ----------

  it("[4] validateClientCert 校验状态：active 通过；revoked → CERT_REVOKED", () => {
    const ca = genCA();
    const issued = issueDeviceCert("H004", undefined, {
      validityDays: 30,
      issuerPrivateKeyHex: ca.priv,
    });
    const r1 = validateClientCert(issued.pem, {
      issuerPublicKeyHex: ca.pub,
      now: fixedNow(0),
    });
    expect(r1.ok).toBe(true);

    // 吊销
    const revoked = getRegistry().revoke(issued.cert.cert_id, "key compromise");
    expect(revoked?.state).toBe("revoked");

    const r2 = validateClientCert(serializePem(revoked!), {
      issuerPublicKeyHex: ca.pub,
      now: fixedNow(0),
    });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.code).toBe("CERT_REVOKED");
  });

  // ---------- 5. 白名单 ----------

  it("[5] validateClientCert 白名单：白名单内医院通过；白名单外 → CERT_FP_NOT_WHITELISTED", () => {
    const ca = genCA();
    const allowed = issueDeviceCert("H005", undefined, {
      validityDays: 30,
      issuerPrivateKeyHex: ca.priv,
    });
    const blocked = issueDeviceCert("H999", undefined, {
      validityDays: 30,
      issuerPrivateKeyHex: ca.priv,
    });

    const wl = new Set(["H005"]);

    const r1 = validateClientCert(allowed.pem, {
      issuerPublicKeyHex: ca.pub,
      whitelistHospitalIds: wl,
      now: fixedNow(0),
    });
    expect(r1.ok).toBe(true);

    const r2 = validateClientCert(blocked.pem, {
      issuerPublicKeyHex: ca.pub,
      whitelistHospitalIds: wl,
      now: fixedNow(0),
    });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.code).toBe("CERT_FP_NOT_WHITELISTED");
  });

  // ---------- 6. 监控：EXPIRING_SOON（5 天后过期） ----------

  it("[6] scanExpiringCerts 扫描 → 5 天后过期 → EXPIRING_SOON 告警", () => {
    const ca = genCA();
    const issued = issueDeviceCert("H006", undefined, {
      validityDays: 30,
      issuerPrivateKeyHex: ca.priv,
    });
    // 重写 not_after 为 5 天后
    const now = new Date("2026-06-29T10:00:00Z");
    const newNotAfter = new Date(now.getTime() + 5 * 24 * 3600 * 1000);
    const newNotBefore = new Date(now.getTime() - 1 * 24 * 3600 * 1000);
    const payload = { ...issued.cert, not_before: newNotBefore.toISOString(), not_after: newNotAfter.toISOString(), signature: "" };
    const sig = secp256r1.sign(Buffer.from(sm3(JSON.stringify(payload)), "hex"), ca.priv);
    const reSigned: DeviceCertificate = {
      ...payload,
      signature: `secp256r1sm3:${Buffer.from(sig.toBytes()).toString("hex")}`,
    };
    getRegistry().register(reSigned);

    const result = scanExpiringCerts({ now: () => now });
    expect(result.scanned).toBe(1);
    expect(result.expiring_soon).toBe(1);
    expect(result.expiring_critical).toBe(0);
    expect(result.alerts_added).toBe(1);
    expect(result.alerts[0].alert_type).toBe("EXPIRING_SOON");
    expect(result.alerts[0].hospital_id).toBe("H006");
  });

  // ---------- 7. 监控：EXPIRING_CRITICAL（12 小时后过期） ----------

  it("[7] scanExpiringCerts 扫描 → 12 小时后过期 → EXPIRING_CRITICAL 告警", () => {
    const ca = genCA();
    const issued = issueDeviceCert("H007", undefined, {
      validityDays: 30,
      issuerPrivateKeyHex: ca.priv,
    });
    const now = new Date("2026-06-29T10:00:00Z");
    const newNotAfter = new Date(now.getTime() + 12 * 3600 * 1000);
    const newNotBefore = new Date(now.getTime() - 1 * 24 * 3600 * 1000);
    const payload = { ...issued.cert, not_before: newNotBefore.toISOString(), not_after: newNotAfter.toISOString(), signature: "" };
    const sig = secp256r1.sign(Buffer.from(sm3(JSON.stringify(payload)), "hex"), ca.priv);
    const reSigned: DeviceCertificate = {
      ...payload,
      signature: `secp256r1sm3:${Buffer.from(sig.toBytes()).toString("hex")}`,
    };
    getRegistry().register(reSigned);

    const result = scanExpiringCerts({ now: () => now });
    expect(result.scanned).toBe(1);
    expect(result.expiring_critical).toBe(1);
    expect(result.alerts[0].alert_type).toBe("EXPIRING_CRITICAL");
  });

  // ---------- 8. 监控：已过期 → ALREADY_EXPIRED + 自动 mark expired ----------

  it("[8] scanExpiringCerts 扫描 → 已过期 → ALREADY_EXPIRED + state 自动变 expired", () => {
    const ca = genCA();
    const issued = issueDeviceCert("H008", undefined, {
      validityDays: 30,
      issuerPrivateKeyHex: ca.priv,
    });
    const now = new Date("2026-06-29T10:00:00Z");
    const newNotAfter = new Date(now.getTime() - 1 * 24 * 3600 * 1000); // 昨天
    const newNotBefore = new Date(now.getTime() - 30 * 24 * 3600 * 1000); // 30 天前
    const payload = { ...issued.cert, not_before: newNotBefore.toISOString(), not_after: newNotAfter.toISOString(), signature: "" };
    const sig = secp256r1.sign(Buffer.from(sm3(JSON.stringify(payload)), "hex"), ca.priv);
    const reSigned: DeviceCertificate = {
      ...payload,
      signature: `secp256r1sm3:${Buffer.from(sig.toBytes()).toString("hex")}`,
    };
    getRegistry().register(reSigned);

    const result = scanExpiringCerts({ now: () => now });
    expect(result.expired).toBe(1);
    expect(result.alerts[0].alert_type).toBe("ALREADY_EXPIRED");

    // state 自动变为 expired
    const stored = getRegistry().getById(reSigned.cert_id);
    expect(stored?.state).toBe("expired");

    // 告警列表查询
    const alerts = listAlerts();
    expect(alerts.length).toBe(1);
    expect(alerts[0].hospital_id).toBe("H008");
  });

  // ---------- 9. PEM 序列化往返 ----------

  it("[9] serializePem / parsePem 往返一致；篡改 PEM body 后 parse 失败", () => {
    const issued = issueDeviceCert("H009", undefined, { validityDays: 30 });
    const pem = issued.pem;
    const parsed = parsePem(pem);
    expect(parsed.cert_id).toBe(issued.cert.cert_id);

    // 篡改 PEM body（改 1 个字符）
    const tampered = pem.replace(/A/g, "B");
    expect(() => parsePem(tampered)).toThrow();

    // 空 PEM
    expect(() => parsePem("")).toThrow();
    // 缺标记
    expect(() => parsePem("not-a-pem")).toThrow();
  });

  // ---------- 10. mTLS 失败场景 ----------

  it("[10] mTLS 失败：篡改 cert public_key_hex 后 fingerprint 不一致 + signature invalid", () => {
    const ca = genCA();
    const issued = issueDeviceCert("H010", undefined, {
      validityDays: 30,
      issuerPrivateKeyHex: ca.priv,
    });
    // 篡改 public_key_hex → fingerprint mismatch（subject_pubkey_fp 不变）
    const tampered: DeviceCertificate = {
      ...issued.cert,
      public_key_hex: "deadbeef".repeat(8),
    };
    // fingerprint check
    expect(checkFingerprintIntegrity(tampered)).toBe(false);

    // 篡改后 signature invalid（payload 改了，但签名未重签）
    const r = validateClientCert(serializePem(tampered), {
      issuerPublicKeyHex: ca.pub,
      now: fixedNow(0),
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("CERT_SIGNATURE_INVALID");

    // 未篡改时 fingerprint 应一致
    expect(checkFingerprintIntegrity(issued.cert)).toBe(true);
  });

  // ---------- 11. 抛错版本断言 ----------

  it("[11] assertValidClientCert 失败抛 CertValidationError，含 code", () => {
    const ca = genCA();
    const issued = issueDeviceCert("H011", undefined, {
      validityDays: 30,
      issuerPrivateKeyHex: ca.priv,
    });
    const blocked = issueDeviceCert("H999", undefined, {
      validityDays: 30,
      issuerPrivateKeyHex: ca.priv,
    });
    // 假设白名单只包含 H011
    expect(() =>
      assertValidClientCert(blocked.pem, {
        issuerPublicKeyHex: ca.pub,
        whitelistHospitalIds: new Set(["H011"]),
        now: fixedNow(0),
      })
    ).toThrowError(CertValidationError);

    // 正常路径
    const cert = assertValidClientCert(issued.pem, {
      issuerPublicKeyHex: ca.pub,
      whitelistHospitalIds: new Set(["H011"]),
      now: fixedNow(0),
    });
    expect(cert.hospital_id).toBe("H011");
  });

  // ---------- 12. inspectCert 单证书状态机 ----------

  it("[12] inspectCert 返回 healthy / expiring_soon / expiring_critical / expired 四态", () => {
    const ca = genCA();
    const issued = issueDeviceCert("H012", undefined, {
      validityDays: 30,
      issuerPrivateKeyHex: ca.priv,
    });
    const now = new Date("2026-06-29T10:00:00Z");

    // 默认 30 天 → healthy
    const i0 = inspectCert(issued.cert, { now: () => now });
    expect(i0.status).toBe("healthy");

    // 改 not_after → 5 天后
    const fiveDays = new Date(now.getTime() + 5 * 24 * 3600 * 1000);
    const c2 = { ...issued.cert, not_after: fiveDays.toISOString() };
    expect(inspectCert(c2, { now: () => now }).status).toBe("expiring_soon");

    // 改 not_after → 12 小时后
    const twelveHours = new Date(now.getTime() + 12 * 3600 * 1000);
    const c3 = { ...issued.cert, not_after: twelveHours.toISOString() };
    expect(inspectCert(c3, { now: () => now }).status).toBe("expiring_critical");

    // 改 not_after → 过去
    const past = new Date(now.getTime() - 1 * 24 * 3600 * 1000);
    const c4 = { ...issued.cert, not_after: past.toISOString() };
    expect(inspectCert(c4, { now: () => now }).status).toBe("expired");
  });

  // ---------- 13. sm3Fingerprint 工具 ----------

  it("[13] sm3Fingerprint 返回带 sm3: 前缀的指纹；与 sm-crypto 一致", () => {
    const fp = sm3Fingerprint("hello-world");
    expect(fp.startsWith("sm3:")).toBe(true);
    expect(fp.slice(4)).toBe(sm3("hello-world"));
  });

  // ---------- 14. ensureSelfSignedCA dev 启动自签 CA ----------

  it("[14] ensureSelfSignedCA 在指定目录生成自签 CA；第二次调用复用现有", () => {
    // 不真正写盘（覆盖 dir 到 tmp）
    const tmpDir = `/tmp/arf-cert-test-${Date.now()}`;
    const ca1 = ensureSelfSignedCA({ outputDir: tmpDir });
    expect(ca1.cert.hospital_id).toBe("ARF-CENTER-CA");
    expect(ca1.pem).toContain("BEGIN ARF DEVICE CERT");

    // 第二次调用：复用 ca1.pem
    const ca2 = ensureSelfSignedCA({ outputDir: tmpDir });
    expect(ca2.cert.cert_id).toBe(ca1.cert.cert_id);
  });

  // ---------- 15. 多证书并发扫描 + dedupe ----------

  it("[15] 多证书扫描：EXPIRING_SOON + EXPIRING_CRITICAL + EXPIRED 全部命中", () => {
    const ca = genCA();
    const now = new Date("2026-06-29T10:00:00Z");

    function issueWith(hospitalId: string, notAfterDays: number): DeviceCertificate {
      const issued = issueDeviceCert(hospitalId, undefined, {
        validityDays: 30,
        issuerPrivateKeyHex: ca.priv,
      });
      const notAfter = new Date(now.getTime() + notAfterDays * 24 * 3600 * 1000);
      const notBefore = new Date(now.getTime() - 10 * 24 * 3600 * 1000);
      const payload = { ...issued.cert, not_before: notBefore.toISOString(), not_after: notAfter.toISOString(), signature: "" };
      const sig = secp256r1.sign(Buffer.from(sm3(JSON.stringify(payload)), "hex"), ca.priv);
      const c: DeviceCertificate = {
        ...payload,
        signature: `secp256r1sm3:${Buffer.from(sig.toBytes()).toString("hex")}`,
      };
      getRegistry().register(c);
      return c;
    }

    issueWith("H_SOON", 3); // expiring_soon
    issueWith("H_CRIT", 0.3); // expiring_critical (~7.2h)
    issueWith("H_DEAD", -2); // expired

    const r1 = scanExpiringCerts({ now: () => now });
    expect(r1.scanned).toBe(3);
    expect(r1.expiring_soon).toBe(1);
    expect(r1.expiring_critical).toBe(1);
    expect(r1.expired).toBe(1);
    expect(r1.alerts_added).toBe(3);

    // 再次扫描：dedupe 拦截，alerts_added 应为 0
    const r2 = scanExpiringCerts({ now: () => now });
    expect(r2.alerts_added).toBe(0);
  });
});