/**
 * email.js — 邮箱验证码 + SMTP 配置读取/发信（docs/31）。
 * 验证码只存 HMAC-SHA256(secret, purpose:email:code)，常量时间比较；SMTP password AES-256-GCM 解密。
 * SMTP 配置来自 system_settings('smtp')，缓存 30s；发送 10s 超时；未配置 503 / 发信失败 502。
 */

import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

import nodemailer from 'nodemailer';

import { AppError } from './errors.js';

export const DEFAULT_FROM_NAME = '小树守护';
export const EMAIL_CODE_TTL_SECONDS = 10 * 60;
export const EMAIL_CODE_MAX_ATTEMPTS = 5;
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function normalizeEmail(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

export function isValidEmail(value) {
  const email = normalizeEmail(value);
  return email.length >= 3 && email.length <= 254 && EMAIL_RE.test(email);
}

/** 6 位数字验证码（含前导 0）。 */
export function generateEmailCode() {
  return String(randomInt(0, 1_000_000)).padStart(6, '0');
}

/** 验证码 HMAC（key 用 API_TOKEN_SECRET；不存明文码）。 */
export function hashEmailCode(secret, email, purpose, code) {
  return createHmac('sha256', secret)
    .update(`${purpose}:${normalizeEmail(email)}:${String(code).trim()}`, 'utf8')
    .digest('hex');
}

export function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/** AES-256-GCM 加密 SMTP password → {iv,tag,data}（均 base64）。 */
export function encryptSmtpPassword(password, key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new AppError(503, 'smtp_config_key_missing');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(String(password), 'utf8'), cipher.final()]);
  return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64'), alg: 'AES-256-GCM' };
}

export function decryptSmtpPassword(cipherPackage, key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new AppError(503, 'smtp_config_key_missing');
  if (!cipherPackage || typeof cipherPackage !== 'object') throw new Error('invalid_password_cipher');
  const iv = Buffer.from(cipherPackage.iv, 'base64');
  const tag = Buffer.from(cipherPackage.tag, 'base64');
  const data = Buffer.from(cipherPackage.data, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

export function parseSettingsValue(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }
  return typeof value === 'object' ? value : null;
}

/**
 * @param {{db: object, config: object, logger?: object, transportFactory?: Function|null}} deps
 */
export function createEmailService({ db, config, logger = console, transportFactory = null }) {
  const CACHE_MS = 30 * 1000;
  let cache = null;
  let cachedAt = 0;

  async function loadSettings({ force = false } = {}) {
    if (!force && cache !== null && Date.now() - cachedAt < CACHE_MS) return cache;
    const { rows } = await db.query("SELECT value, updated_at FROM system_settings WHERE key = 'smtp'");
    const row = rows[0] ?? null;
    cache = row ? { ...(parseSettingsValue(row.value) ?? {}), updated_at: row.updated_at ?? null } : null;
    cachedAt = Date.now();
    return cache;
  }

  function hasCipher(settings) {
    return Boolean(settings && settings.password_cipher && settings.password_cipher.iv && settings.password_cipher.data && settings.password_cipher.tag);
  }

  async function isConfigured() {
    const settings = await loadSettings();
    if (!settings || !settings.host || !settings.port || !settings.from_email) return false;
    if (hasCipher(settings) && !Buffer.isBuffer(config.smtpConfigKey)) return false;
    return true;
  }

  /** 发送邮件；未配置 503、配置 key 缺失 503、发送失败/超时 502。 */
  async function sendMail({ to, subject, text, html }) {
    const settings = await loadSettings();
    if (!settings || !settings.host || !settings.port || !settings.from_email) {
      throw new AppError(503, 'email_not_configured', { message: 'smtp_not_configured' });
    }
    let password;
    if (hasCipher(settings)) {
      if (!Buffer.isBuffer(config.smtpConfigKey)) {
        throw new AppError(503, 'email_not_configured', { message: 'smtp_config_key_missing' });
      }
      try {
        password = decryptSmtpPassword(settings.password_cipher, config.smtpConfigKey);
      } catch (error) {
        logger.warn({ event: 'smtp_password_decrypt_failed', err: error && error.name }, 'smtp password decrypt failed');
        throw new AppError(503, 'email_not_configured', { message: 'smtp_password_decrypt_failed' });
      }
    }

    const transport = transportFactory
      ? transportFactory(settings, password)
      : nodemailer.createTransport({
          host: settings.host,
          port: Number(settings.port),
          secure: settings.security === 'tls',
          requireTLS: settings.security === 'starttls',
          ignoreTLS: settings.security === 'none',
          auth: settings.username ? { user: settings.username, pass: password ?? '' } : undefined,
          connectionTimeout: 10_000,
          greetingTimeout: 10_000,
          socketTimeout: 10_000,
        });

    let timer = null;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('smtp_timeout')), 10_000);
    });
    try {
      await Promise.race([
        transport.sendMail({
          from: { name: settings.from_name || DEFAULT_FROM_NAME, address: settings.from_email },
          to,
          subject,
          text,
          ...(html ? { html } : {}),
        }),
        timeout,
      ]);
      return { ok: true };
    } catch (error) {
      logger.warn({ event: 'smtp_send_failed', err: error && error.message }, 'smtp send failed');
      throw new AppError(502, 'email_send_failed', { message: 'email_send_failed' });
    } finally {
      if (timer) clearTimeout(timer);
      if (typeof transport.close === 'function') {
        try {
          transport.close();
        } catch {
          /* ignore */
        }
      }
    }
  }

  return { loadSettings, isConfigured, sendMail, resetCache() { cache = null; cachedAt = 0; } };
}
