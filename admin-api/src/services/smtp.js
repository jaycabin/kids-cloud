/**
 * services/smtp.js — SMTP 配置（system_settings('smtp')）读取/保存/测试（docs/31）。
 * password AES-256-GCM 加密（key=config.smtpConfigKey）；接口只回 password_set；
 * 缓存 30s（bind-api 读取同一行，保存后本进程即时刷新）；发送 10s 超时。
 */

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

import nodemailer from 'nodemailer';

import { AppError } from '../errors.js';

export const DEFAULT_FROM_NAME = '小树守护';
export const SMTP_SETTINGS_KEY = 'smtp';

function asObject(value) {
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

function hasCipher(settings) {
  return Boolean(settings && settings.password_cipher && settings.password_cipher.iv && settings.password_cipher.tag && settings.password_cipher.data);
}

export function encryptSmtpPassword(password, key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new AppError(503, 'smtp_config_key_missing');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(String(password), 'utf8'), cipher.final()]);
  return { alg: 'AES-256-GCM', iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
}

export function decryptSmtpPassword(cipherPackage, key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new AppError(503, 'smtp_config_key_missing');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(cipherPackage.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(cipherPackage.tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(cipherPackage.data, 'base64')), decipher.final()]).toString('utf8');
}

export function settingsView(raw) {
  const settings = asObject(raw);
  if (!settings) {
    return {
      host: '',
      port: 587,
      security: 'starttls',
      username: '',
      from_email: '',
      from_name: DEFAULT_FROM_NAME,
      password_set: false,
      updated_at: null,
      updated_by: null,
    };
  }
  return {
    host: settings.host ?? '',
    port: Number(settings.port ?? 587),
    security: settings.security ?? 'starttls',
    username: settings.username ?? '',
    from_email: settings.from_email ?? '',
    from_name: settings.from_name ?? DEFAULT_FROM_NAME,
    password_set: hasCipher(settings),
    updated_at: settings.updated_at ?? null,
    updated_by: settings.updated_by ?? null,
  };
}

export function createSmtpService({ config, db, logger = console, transportFactory = null }) {
  async function readRaw({ force = false } = {}) {
    const { rows } = await db.query(
      "SELECT value, updated_at, updated_by FROM system_settings WHERE key = 'smtp'",
    );
    const row = rows[0] ?? null;
    if (!row) return null;
    return { ...(asObject(row.value) ?? {}), updated_at: row.updated_at ?? null, updated_by: row.updated_by ?? null };
  }

  async function get() {
    return settingsView(await readRaw());
  }

  async function save({ host, port, security, username, from_email, from_name, password }, adminId) {
    const existing = (await readRaw()) ?? {};
    let cipher = existing.password_cipher ?? null;
    if (typeof password === 'string' && password.length > 0) {
      if (!Buffer.isBuffer(config.smtpConfigKey)) {
        throw new AppError(503, 'smtp_config_key_missing', { message: 'SMTP_CONFIG_KEY is required to encrypt password' });
      }
      cipher = encryptSmtpPassword(password, config.smtpConfigKey);
    }
    const value = {
      host,
      port,
      security,
      username: username || null,
      from_email,
      from_name: from_name || DEFAULT_FROM_NAME,
      password_cipher: cipher,
    };
    await db.query(
      `INSERT INTO system_settings (key, value, updated_at, updated_by)
       VALUES ('smtp', $1::jsonb, now(), $2)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = EXCLUDED.updated_by`,
      [JSON.stringify(value), adminId],
    );
    return get();
  }

  async function sendTest({ to }) {
    const settings = await readRaw();
    if (!settings || !settings.host || !settings.port || !settings.from_email) {
      throw new AppError(503, 'email_not_configured', { message: 'smtp_not_configured' });
    }
    let password;
    if (hasCipher(settings)) {
      if (!Buffer.isBuffer(config.smtpConfigKey)) {
        throw new AppError(503, 'email_not_configured', { message: 'smtp_config_key_missing' });
      }
      password = decryptSmtpPassword(settings.password_cipher, config.smtpConfigKey);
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
          subject: '【小树守护】SMTP 测试邮件',
          text: '这是一封来自小树守护商家后台的 SMTP 测试邮件。\n\n—— 小树守护',
        }),
        timeout,
      ]);
      return { ok: true, to };
    } catch (error) {
      logger.warn({ event: 'smtp_test_failed', err: error && error.message }, 'smtp test failed');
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

  return { get, save, sendTest };
}
