/**
 * antibiotic-rule-fleet · 设备证书到期监控器（Task #19 · M2）
 *
 * 设计要点：
 *  - 扫描注册表中所有设备证书
 *  - 计算 not_after - now；阈值 ≤7 天 → 写入告警表（in-memory alerts[]；可落库）
 *  - 已过期证书自动标记 state=expired
 *  - 告警去重：同一证书同一告警类型同一天只产生一条（按 cert_id+alert_type+date_key 唯一键）
 *  - 提供 CLI 友好的 scan 输出（供 antibiotic-rule-fleet cert-scan 子命令调用）
 *  - 不抛错；扫描失败仅记录 warning
 *
 * 与 device-cert.ts / cert-validator.ts 关系：
 *  - device-cert.ts → 内存注册表 → cert-monitor.ts → 告警 → 上层 dashboard / 工单
 */

import {
  getRegistry,
  type DeviceCertificate,
} from "../infra/device-cert.js";

// ---------------------------------------------------------------------------
// 错误类型 / 告警类型
// ---------------------------------------------------------------------------

export type CertAlertType =
  | "EXPIRING_SOON"   // ≤7 天
  | "EXPIRING_CRITICAL" // ≤24h
  | "ALREADY_EXPIRED";

export interface CertAlert {
  cert_id: string;
  hospital_id: string;
  alert_type: CertAlertType;
  /** 剩余天数（负数表示已过期） */
  days_remaining: number;
  /** 过期时间 */
  not_after: string;
  /** 当前时间 */
  detected_at: string;
  /** 唯一键：cert_id+alert_type+date_key */
  dedupe_key: string;
  /** 人类可读消息 */
  message: string;
}

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------

export interface CertMonitorOptions {
  /** EXPIRING_SOON 阈值（天），默认 7 */
  expiringSoonDays?: number;
  /** EXPIRING_CRITICAL 阈值（小时），默认 24 */
  expiringCriticalHours?: number;
  /** 当前时间（便于测试注入） */
  now?: () => Date;
}

export const DEFAULT_EXPIRING_SOON_DAYS = 7;
export const DEFAULT_EXPIRING_CRITICAL_HOURS = 24;

// ---------------------------------------------------------------------------
// 内存告警表
// ---------------------------------------------------------------------------

class AlertStore {
  private readonly alerts: CertAlert[] = [];
  private readonly seenKeys = new Set<string>();

  push(alert: CertAlert): boolean {
    if (this.seenKeys.has(alert.dedupe_key)) return false;
    this.seenKeys.add(alert.dedupe_key);
    this.alerts.push(alert);
    return true;
  }

  list(): CertAlert[] {
    return [...this.alerts];
  }

  listByCert(certId: string): CertAlert[] {
    return this.alerts.filter((a) => a.cert_id === certId);
  }

  listByHospital(hospitalId: string): CertAlert[] {
    return this.alerts.filter((a) => a.hospital_id === hospitalId);
  }

  clear(): void {
    this.alerts.length = 0;
    this.seenKeys.clear();
  }
}

const alertStore = new AlertStore();

/** 测试 / monitor 重置 */
export function resetAlertStoreForTest(): void {
  alertStore.clear();
}

/** 上层调用：拉取告警快照 */
export function listAlerts(): CertAlert[] {
  return alertStore.list();
}

/** 上层调用：按医院筛选 */
export function listAlertsByHospital(hospitalId: string): CertAlert[] {
  return alertStore.listByHospital(hospitalId);
}

// ---------------------------------------------------------------------------
// dedupe_key 计算
// ---------------------------------------------------------------------------

function dateKey(d: Date): string {
  return d.toISOString().slice(0, 10); // YYYY-MM-DD
}

function makeDedupeKey(certId: string, alertType: CertAlertType, d: Date): string {
  return `${certId}|${alertType}|${dateKey(d)}`;
}

// ---------------------------------------------------------------------------
// 扫描入口
// ---------------------------------------------------------------------------

export interface CertScanResult {
  scanned: number;
  expired: number;
  expiring_soon: number;
  expiring_critical: number;
  alerts_added: number;
  alerts: CertAlert[];
}

/**
 * 扫描注册表内全部设备证书：
 *  - 已过期 → state=expired + 告警 ALREADY_EXPIRED
 *  - ≤24h → 告警 EXPIRING_CRITICAL
 *  - ≤7 天 → 告警 EXPIRING_SOON
 *  - 健康证书 → 跳过
 *
 * 返回 scan 结果（scanned / 各告警计数 / 新增告警列表）。
 */
export function scanExpiringCerts(opts: CertMonitorOptions = {}): CertScanResult {
  const now = (opts.now ?? (() => new Date()))();
  const expiringSoonDays = opts.expiringSoonDays ?? DEFAULT_EXPIRING_SOON_DAYS;
  const expiringCriticalHours = opts.expiringCriticalHours ?? DEFAULT_EXPIRING_CRITICAL_HOURS;

  const registry = getRegistry();
  const all = registry.listAll();

  let expired = 0;
  let expiringSoon = 0;
  let expiringCritical = 0;
  let alertsAdded = 0;
  const newAlerts: CertAlert[] = [];

  for (const cert of all) {
    // 已 revoked 不扫描（仅扫描 active + 已过期）
    if (cert.state === "revoked") continue;

    const notAfter = new Date(cert.not_after);
    const msRemaining = notAfter.getTime() - now.getTime();
    const daysRemaining = msRemaining / (24 * 3600 * 1000);

    if (msRemaining <= 0) {
      // 已过期
      expired++;
      // 自动 mark expired（保持 immutable 风格；返回新对象）
      if (cert.state === "active") {
        const updated: DeviceCertificate = { ...cert, state: "expired" };
        registry.register(updated);
      }
      const alert: CertAlert = {
        cert_id: cert.cert_id,
        hospital_id: cert.hospital_id,
        alert_type: "ALREADY_EXPIRED",
        days_remaining: Math.floor(daysRemaining),
        not_after: cert.not_after,
        detected_at: now.toISOString(),
        dedupe_key: makeDedupeKey(cert.cert_id, "ALREADY_EXPIRED", now),
        message: `设备证书已过期 ${Math.abs(Math.floor(daysRemaining))} 天（医院=${cert.hospital_id}）`,
      };
      if (alertStore.push(alert)) {
        alertsAdded++;
        newAlerts.push(alert);
      }
      continue;
    }

    // 即将过期 critical
    const hoursRemaining = msRemaining / (3600 * 1000);
    if (hoursRemaining <= expiringCriticalHours) {
      expiringCritical++;
      const alert: CertAlert = {
        cert_id: cert.cert_id,
        hospital_id: cert.hospital_id,
        alert_type: "EXPIRING_CRITICAL",
        days_remaining: Math.floor(daysRemaining * 100) / 100,
        not_after: cert.not_after,
        detected_at: now.toISOString(),
        dedupe_key: makeDedupeKey(cert.cert_id, "EXPIRING_CRITICAL", now),
        message: `设备证书 ${hoursRemaining.toFixed(1)} 小时内过期（医院=${cert.hospital_id}）`,
      };
      if (alertStore.push(alert)) {
        alertsAdded++;
        newAlerts.push(alert);
      }
      continue;
    }

    // 即将过期 soon
    if (daysRemaining <= expiringSoonDays) {
      expiringSoon++;
      const alert: CertAlert = {
        cert_id: cert.cert_id,
        hospital_id: cert.hospital_id,
        alert_type: "EXPIRING_SOON",
        days_remaining: Math.floor(daysRemaining * 100) / 100,
        not_after: cert.not_after,
        detected_at: now.toISOString(),
        dedupe_key: makeDedupeKey(cert.cert_id, "EXPIRING_SOON", now),
        message: `设备证书 ${daysRemaining.toFixed(1)} 天后过期（医院=${cert.hospital_id}）`,
      };
      if (alertStore.push(alert)) {
        alertsAdded++;
        newAlerts.push(alert);
      }
    }
  }

  return {
    scanned: all.length,
    expired,
    expiring_soon: expiringSoon,
    expiring_critical: expiringCritical,
    alerts_added: alertsAdded,
    alerts: newAlerts,
  };
}

// ---------------------------------------------------------------------------
// 便捷：单证书到期预测（不写入告警）
// ---------------------------------------------------------------------------

export interface CertExpiryInfo {
  cert_id: string;
  hospital_id: string;
  not_after: string;
  days_remaining: number;
  hours_remaining: number;
  status: "healthy" | "expiring_soon" | "expiring_critical" | "expired";
}

export function inspectCert(cert: DeviceCertificate, opts: CertMonitorOptions = {}): CertExpiryInfo {
  const now = (opts.now ?? (() => new Date()))();
  const expiringSoonDays = opts.expiringSoonDays ?? DEFAULT_EXPIRING_SOON_DAYS;
  const expiringCriticalHours = opts.expiringCriticalHours ?? DEFAULT_EXPIRING_CRITICAL_HOURS;

  const notAfter = new Date(cert.not_after);
  const msRemaining = notAfter.getTime() - now.getTime();
  const daysRemaining = msRemaining / (24 * 3600 * 1000);
  const hoursRemaining = msRemaining / (3600 * 1000);

  let status: CertExpiryInfo["status"];
  if (msRemaining <= 0) status = "expired";
  else if (hoursRemaining <= expiringCriticalHours) status = "expiring_critical";
  else if (daysRemaining <= expiringSoonDays) status = "expiring_soon";
  else status = "healthy";

  return {
    cert_id: cert.cert_id,
    hospital_id: cert.hospital_id,
    not_after: cert.not_after,
    days_remaining: Math.round(daysRemaining * 100) / 100,
    hours_remaining: Math.round(hoursRemaining * 100) / 100,
    status,
  };
}