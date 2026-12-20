import db from "../db.js";
import { maskPhone } from "../utils/safeLog.js";

const GATEWAY_ONLINE_SECONDS = 90;
let tablesReady = false;
let lastReportedOnline = null;
let lastMonitorLogAt = 0;

export function formatGatewayAge(ageSeconds) {
  if (ageSeconds == null) return "لا يوجد اتصال سابق";
  if (ageSeconds < 60) return `${ageSeconds} ثانية`;
  const minutes = Math.round(ageSeconds / 60);
  return `${minutes} دقيقة`;
}

export function normalizeRecipientPhone(raw) {
  let digits = String(raw || "").replace(/\D/g, "");
  if (digits.startsWith("00967")) digits = digits.slice(2);
  if (digits.startsWith("967") && digits.length >= 12) return digits;
  if (digits.startsWith("0")) digits = digits.slice(1);
  if (digits.length === 9) return `967${digits}`;
  return digits;
}

export async function ensureSmsTables() {
  if (tablesReady) return;

  await db.query(`
    CREATE TABLE IF NOT EXISTS sms_gateway_heartbeat (
      id TINYINT PRIMARY KEY DEFAULT 1,
      last_seen_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS sms_queue (
      id INT AUTO_INCREMENT PRIMARY KEY,
      recipient_phone VARCHAR(20) NOT NULL,
      message TEXT NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'pending',
      sms_type VARCHAR(32) DEFAULT 'otp',
      error_message VARCHAR(500),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      sent_at TIMESTAMP NULL,
      INDEX idx_sms_queue_status (status)
    )
  `);

  tablesReady = true;
}

export async function touchGatewayHeartbeat() {
  await ensureSmsTables();
  await db.query(
    `INSERT INTO sms_gateway_heartbeat (id, last_seen_at) VALUES (1, NOW())
     ON DUPLICATE KEY UPDATE last_seen_at = NOW()`
  );
}

export async function getGatewayHealth() {
  const configured = Boolean(process.env.SMS_GATEWAY_TOKEN);
  if (!configured) {
    return {
      configured: false,
      online: false,
      lastSeenAt: null,
      ageSeconds: null,
      reason: "توكن بوابة SMS غير مضبوط على السيرفر",
    };
  }

  await ensureSmsTables();
  const [rows] = await db.query(
    "SELECT last_seen_at AS lastSeenAt FROM sms_gateway_heartbeat WHERE id = 1"
  );
  const lastSeenAt = rows[0]?.lastSeenAt || null;
  if (!lastSeenAt) {
    return {
      configured: true,
      online: false,
      lastSeenAt: null,
      ageSeconds: null,
      reason: "البوابة لم تتصل بالسيرفر بعد — التطبيق متوقف أو النت مفصول",
    };
  }

  const ageSeconds = Math.max(
    0,
    Math.round((Date.now() - new Date(lastSeenAt).getTime()) / 1000)
  );
  const online = ageSeconds <= GATEWAY_ONLINE_SECONDS;
  return {
    configured: true,
    online,
    lastSeenAt,
    ageSeconds,
    reason: online
      ? "البوابة متصلة"
      : `البوابة غير متصلة منذ ${formatGatewayAge(ageSeconds)} — التطبيق متوقف أو النت مفصول عن البوابة`,
  };
}

export async function isSmsGatewayOnline() {
  const health = await getGatewayHealth();
  return health.online;
}

export async function getSmsServiceStatus() {
  const health = await getGatewayHealth();
  return {
    configured: health.configured,
    online: health.online,
    available: health.online,
  };
}

export async function getPendingOtpSummary() {
  await ensureSmsTables();
  const [rows] = await db.query(
    `SELECT
       COUNT(*) AS pending,
       MIN(created_at) AS oldestAt
     FROM sms_queue
     WHERE status = 'pending' AND sms_type = 'otp'`
  );
  const pending = Number(rows[0]?.pending) || 0;
  const oldestAt = rows[0]?.oldestAt || null;
  const oldestAgeSeconds = oldestAt
    ? Math.max(0, Math.round((Date.now() - new Date(oldestAt).getTime()) / 1000))
    : null;
  return { pending, oldestAt, oldestAgeSeconds };
}

export async function noteGatewayContact() {
  const health = await getGatewayHealth();
  if (lastReportedOnline !== true) {
    console.log(
      `[SMS] البوابة عادت للاتصال | آخر ظهور=${formatGatewayAge(health.ageSeconds)}`
    );
  }
  lastReportedOnline = true;
}

export async function reportSmsGatewayHealth() {
  try {
    const health = await getGatewayHealth();
    const pending = await getPendingOtpSummary();
    const stats = await getGatewayStats();
    const now = Date.now();
    const becameOffline = lastReportedOnline !== false && !health.online;
    const shouldRepeat =
      (!health.online || pending.pending > 0) && now - lastMonitorLogAt >= 60 * 1000;

    if (becameOffline || shouldRepeat) {
      const stuckHint =
        pending.pending > 0 && pending.oldestAgeSeconds != null && pending.oldestAgeSeconds >= 60
          ? " | الكود صلاحته دقيقة وقد ينتهي قبل وصول الرسالة"
          : "";
      console.log(
        `[SMS] حالة البوابة | ${health.online ? "متصلة" : "غير متصلة"} | آخر ظهور=${formatGatewayAge(health.ageSeconds)} | معلّق=${pending.pending} | أُرسل=${stats.sent} | فشل=${stats.failed} | السبب=${health.reason}${stuckHint}`
      );
      lastMonitorLogAt = now;
    }

    lastReportedOnline = health.online;
  } catch (err) {
    console.error("[SMS] تعذر فحص حالة البوابة:", err?.message || err);
  }
}

export function buildOtpMessage(code) {
  return `رمز التحقق لتطبيق جو: ${code}\nصالح لمدة دقيقة واحدة`;
}

export async function queueSms({ recipientPhone, message, smsType = "otp" }) {
  await ensureSmsTables();
  const phone = normalizeRecipientPhone(recipientPhone);
  if (phone.length < 11) {
    throw new Error("رقم الهاتف غير صالح");
  }

  const [result] = await db.query(
    `INSERT INTO sms_queue (recipient_phone, message, status, sms_type)
     VALUES (?, ?, 'pending', ?)`,
    [phone, message, smsType]
  );

  const queued = {
    smsQueueId: result.insertId,
    recipientPhone: phone,
    smsStatus: "pending",
  };
  console.log(
    `[OTP] وُضع في طابور الرسائل | id=${queued.smsQueueId} | رقم=${maskPhone(phone)}`
  );
  return queued;
}

export async function getPendingSms(limit = 10) {
  await ensureSmsTables();
  const safeLimit = Math.min(Math.max(Number(limit) || 10, 1), 50);
  const [rows] = await db.query(
    `SELECT id, recipient_phone AS recipientPhone, message,
            sms_type AS smsType, created_at AS createdAt
     FROM sms_queue
     WHERE status = 'pending'
     ORDER BY id ASC
     LIMIT ${safeLimit}`
  );
  if (rows.length) {
    const ids = rows.map((row) => row.id).join(",");
    console.log(`[SMS] البوابة سحبت ${rows.length} رسالة معلّقة | ids=${ids}`);
  }
  return rows;
}

export async function markSmsSent(id) {
  await ensureSmsTables();
  await db.query(
    `UPDATE sms_queue
     SET status = 'sent', sent_at = NOW(), error_message = NULL
     WHERE id = ? AND status = 'pending'`,
    [id]
  );
  const [rows] = await db.query(
    "SELECT id, status, recipient_phone AS recipientPhone, sent_at AS sentAt FROM sms_queue WHERE id = ?",
    [id]
  );
  const row = rows[0] || null;
  if (row) {
    console.log(
      `[SMS] البوابة أكدت الإرسال | id=${row.id} | رقم=${maskPhone(row.recipientPhone)} | الحالة=${row.status}`
    );
  }
  return row;
}

export async function markSmsFailed(id, errorMessage) {
  await ensureSmsTables();
  await db.query(
    `UPDATE sms_queue
     SET status = 'failed', error_message = ?
     WHERE id = ? AND status = 'pending'`,
    [String(errorMessage || "فشل الإرسال").slice(0, 500), id]
  );
  const [rows] = await db.query(
    "SELECT id, status, recipient_phone AS recipientPhone, error_message AS errorMessage FROM sms_queue WHERE id = ?",
    [id]
  );
  const row = rows[0] || null;
  if (row) {
    console.error(
      `[SMS] فشل إرسال الرسالة من البوابة | id=${row.id} | رقم=${maskPhone(row.recipientPhone)} | السبب=${row.errorMessage || errorMessage || "غير معروف"}`
    );
  }
  return row;
}

export async function getGatewayStats() {
  await ensureSmsTables();
  const [rows] = await db.query(
    `SELECT
       SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
       SUM(CASE WHEN status = 'sent' THEN 1 ELSE 0 END) AS sent,
       SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
     FROM sms_queue`
  );
  const stats = rows[0] || {};
  return {
    pending: Number(stats.pending) || 0,
    sent: Number(stats.sent) || 0,
    failed: Number(stats.failed) || 0,
  };
}
