/**
 * settings-email.test.js — 系统 → 邮件发送（SMTP 配置，docs/31）。
 * fake transport 捕获邮件（无 SMTP 不真发）；验证权限/CSRF/密码不回显/加密存储/审计。
 */

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { decryptSmtpPassword } from '../src/services/smtp.js';
import { api, countAudit, createTestApp, loginAs, seedAdmin } from './helpers/harness.js';

let h;
let root;
let operator;
let transportState;

function createFakeTransportFactory(state) {
  return (settings, password) => {
    state.calls.push({ settings, password });
    return {
      async sendMail(message) {
        if (state.fail) throw new Error('smtp_failed');
        state.sent.push(message);
        return { accepted: [message.to] };
      },
      close() {},
    };
  };
}

before(async () => {
  transportState = { calls: [], sent: [], fail: false };
  h = await createTestApp({ smtpTransportFactory: createFakeTransportFactory(transportState) });
  await seedAdmin(h.db, { username: 'root', password: 'RootPass123', role: 'superadmin' });
  await seedAdmin(h.db, { username: 'oper', password: 'OperPass123', role: 'operator' });
  root = await loginAs(h.app, 'root', 'RootPass123');
  operator = await loginAs(h.app, 'oper', 'OperPass123');
});

after(async () => {
  await h.app.close();
});

function as(session, method, url, body) {
  return api(h.app, method, url, { cookie: session.cookie, csrf: session.csrf, body });
}

describe('GET/PUT /api/admin/settings/email', () => {
  test('GET：默认未配置；仅 superadmin 可读（operator 403）', async () => {
    const response = await as(root, 'GET', '/api/admin/settings/email');
    assert.equal(response.statusCode, 200, response.body);
    const body = response.json();
    assert.equal(body.ok, true);
    assert.equal(body.email.password_set, false);
    assert.equal(body.email.from_name, '小树守护');
    assert.equal(body.smtp_configured, false);
    assert.equal(Object.hasOwn(body.email, 'password'), false);
    assert.equal(Object.hasOwn(body.email, 'password_cipher'), false);

    const forbidden = await as(operator, 'GET', '/api/admin/settings/email');
    assert.equal(forbidden.statusCode, 403);
  });

  test('PUT：superadmin+CSRF；保存基础字段；password 空=不修改；密码加密且不回显；审计', async () => {
    const noCsrf = await api(h.app, 'PUT', '/api/admin/settings/email', {
      cookie: root.cookie,
      body: { host: 'smtp.example.com', port: 587, security: 'starttls', from_email: 'noreply@example.com' },
    });
    assert.equal(noCsrf.statusCode, 403);

    assert.equal((await as(operator, 'PUT', '/api/admin/settings/email', {
      host: 'smtp.example.com', port: 587, security: 'starttls', from_email: 'noreply@example.com',
    })).statusCode, 403);

    for (const badBody of [
      { host: 'smtp.example.com', port: 0, security: 'starttls', from_email: 'a@b.com' },
      { host: 'smtp.example.com', port: 587, security: 'ssl', from_email: 'a@b.com' },
      { host: 'smtp.example.com', port: 587, security: 'starttls', from_email: 'bad-email' },
    ]) {
      assert.equal((await as(root, 'PUT', '/api/admin/settings/email', badBody)).statusCode, 400, JSON.stringify(badBody));
    }

    const saved = await as(root, 'PUT', '/api/admin/settings/email', {
      host: 'smtp.example.com',
      port: 465,
      security: 'tls',
      username: 'mailer@example.com',
      from_email: 'noreply@example.com',
      from_name: '小树守护',
    });
    assert.equal(saved.statusCode, 200, saved.body);
    assert.equal(saved.json().email.password_set, false, '未传 password 不应设置密码');
    assert.equal(saved.json().email.host, 'smtp.example.com');
    assert.equal(saved.json().email.port, 465);
    assert.equal(saved.json().email.security, 'tls');
    assert.equal(saved.json().smtp_configured, undefined); // PUT 返回 email/audit_id
    assert.ok(saved.json().audit_id);

    const plainPassword = 'SmtpSecretPass!123';
    const withPassword = await as(root, 'PUT', '/api/admin/settings/email', {
      host: 'smtp.example.com',
      port: 465,
      security: 'tls',
      username: 'mailer@example.com',
      from_email: 'noreply@example.com',
      from_name: '小树守护',
      password: plainPassword,
    });
    assert.equal(withPassword.statusCode, 200, withPassword.body);
    assert.equal(withPassword.json().email.password_set, true);
    assert.equal(JSON.stringify(withPassword.json()).includes(plainPassword), false, '响应不得包含明文密码');

    const raw = await h.db.query("SELECT value FROM system_settings WHERE key = 'smtp'");
    const value = raw.rows[0].value;
    assert.ok(value.password_cipher && value.password_cipher.iv && value.password_cipher.tag && value.password_cipher.data);
    assert.equal(JSON.stringify(value).includes(plainPassword), false, 'DB 不得存明文密码');
    assert.equal(decryptSmtpPassword(value.password_cipher, h.config.smtpConfigKey), plainPassword);

    const get = await as(root, 'GET', '/api/admin/settings/email');
    assert.equal(get.json().email.password_set, true);
    assert.equal(JSON.stringify(get.json()).includes(plainPassword), false);
    assert.equal(JSON.stringify(get.body).includes('password_cipher'), false);
    assert.ok((await countAudit(h.db, 'settings.email.update')) >= 2);
  });
});

describe('POST /api/admin/settings/email/test', () => {
  test('仅 superadmin+CSRF；使用当前配置发送测试邮件（from 名称小树守护）+ 审计', async () => {
    assert.equal((await as(operator, 'POST', '/api/admin/settings/email/test', { to: 'ops@example.com' })).statusCode, 403);
    const noCsrf = await api(h.app, 'POST', '/api/admin/settings/email/test', { cookie: root.cookie, body: { to: 'ops@example.com' } });
    assert.equal(noCsrf.statusCode, 403);
    assert.equal((await as(root, 'POST', '/api/admin/settings/email/test', { to: 'bad-email' })).statusCode, 400);

    const sentBefore = transportState.sent.length;
    const response = await as(root, 'POST', '/api/admin/settings/email/test', { to: 'ops@example.com' });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().to, 'ops@example.com');
    assert.equal(transportState.sent.length, sentBefore + 1);
    const mail = transportState.sent[transportState.sent.length - 1];
    assert.equal(mail.to, 'ops@example.com');
    assert.equal(mail.from.name, '小树守护');
    assert.equal(mail.from.address, 'noreply@example.com');
    assert.match(mail.subject, /小树守护/);
    const call = transportState.calls[transportState.calls.length - 1];
    assert.equal(call.settings.security, 'tls');
    assert.equal(call.password, 'SmtpSecretPass!123', '测试发送需解密当前密码');
    assert.ok((await countAudit(h.db, 'settings.email.test')) >= 1);
  });

  test('发送失败 → 502 email_send_failed + 审计 failed；未配置 → 503 email_not_configured', async () => {
    transportState.fail = true;
    const failed = await as(root, 'POST', '/api/admin/settings/email/test', { to: 'ops@example.com' });
    transportState.fail = false;
    assert.equal(failed.statusCode, 502);
    assert.equal(failed.json().error.code, 'email_send_failed');
    const failedAudit = await h.db.query("SELECT result FROM admin_audit WHERE action = 'settings.email.test' AND result = 'failed' ORDER BY id DESC LIMIT 1");
    assert.ok(failedAudit.rows[0]);

    await h.db.query("DELETE FROM system_settings WHERE key = 'smtp'");
    const unconfigured = await as(root, 'POST', '/api/admin/settings/email/test', { to: 'ops@example.com' });
    assert.equal(unconfigured.statusCode, 503);
    assert.equal(unconfigured.json().error.code, 'email_not_configured');
  });
});
