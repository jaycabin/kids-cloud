/**
 * test/v15-content-tickets.test.js — V1.5 内容中心 / 工单（docs/15 §2.2、§2.3）。
 */

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import {
  api,
  countAudit,
  createTestApp,
  lastAudit,
  loginAs,
  seedAdmin,
  seedDevice,
  seedParent,
} from './helpers/harness.js';

let h;
let rootSession;
let operatorSession;
let techSession;
let viewerSession;
let supportSession;

before(async () => {
  h = await createTestApp();
  await seedAdmin(h.db, { username: 'root', password: 'RootPass123', role: 'superadmin' });
  await seedAdmin(h.db, { username: 'oper', password: 'OperPass123', role: 'operator' });
  await seedAdmin(h.db, { username: 'tech', password: 'TechPass123', role: 'tech' });
  await seedAdmin(h.db, { username: 'view', password: 'ViewPass123', role: 'viewer' });
  await seedAdmin(h.db, { username: 'supp', password: 'SuppPass123', role: 'support' });
  await seedParent(h.db, 'u001');
  await seedDevice(h.db, { deviceId: 'KIDS-T15A', ownerUserId: 'u001' });

  rootSession = await loginAs(h.app, 'root', 'RootPass123');
  operatorSession = await loginAs(h.app, 'oper', 'OperPass123');
  techSession = await loginAs(h.app, 'tech', 'TechPass123');
  viewerSession = await loginAs(h.app, 'view', 'ViewPass123');
  supportSession = await loginAs(h.app, 'supp', 'SuppPass123');
});

after(async () => {
  await h.app.close();
});

async function createContent(body, session = operatorSession) {
  return api(h.app, 'POST', '/api/admin/content', {
    cookie: session.cookie,
    csrf: session.csrf,
    body,
  });
}

describe('内容中心', () => {
  test('创建内容：201、列表不含 payload（含 payload_size）、详情含 payload + 审计', async () => {
    const payload = { title: '题库 A', questions: [{ q: '1+1=?', a: 2 }] };
    const created = await createContent({ type: 'quiz', version: '1.0.0', payload });
    assert.equal(created.statusCode, 201);
    const id = created.json().content.id;
    assert.equal(created.json().content.status, 'draft');

    const list = await api(h.app, 'GET', '/api/admin/content?type=quiz', { cookie: viewerSession.cookie });
    assert.equal(list.statusCode, 200);
    const item = list.json().items.find((row) => row.id === id);
    assert.ok(item);
    assert.equal(Object.hasOwn(item, 'payload'), false, '列表不得返回完整 payload');
    assert.ok(item.payload_size > 0);

    const detail = await api(h.app, 'GET', `/api/admin/content/${id}`, { cookie: viewerSession.cookie });
    assert.equal(detail.statusCode, 200);
    assert.deepEqual(detail.json().content.payload, payload);

    const audit = await lastAudit(h.db, 'content.create');
    assert.equal(audit.target_type, 'content');
    assert.ok(audit.detail.payload_size > 0);
  });

  test('payload ≤64KB：超限 400；非法 type/version 400；type+version 重复 409', async () => {
    const huge = { blob: 'x'.repeat(70 * 1024) };
    const tooLarge = await createContent({ type: 'quiz', version: 'huge-1', payload: huge });
    assert.equal(tooLarge.statusCode, 400);
    assert.equal(tooLarge.json().error.code, 'payload_too_large');

    for (const body of [
      { type: 'unknown', version: 'x', payload: {} },
      { type: 'quiz', version: '版本!', payload: {} },
    ]) {
      const response = await createContent(body);
      assert.equal(response.statusCode, 400, JSON.stringify(body));
    }
    const duplicate = await createContent({ type: 'quiz', version: '1.0.0', payload: {} });
    assert.equal(duplicate.statusCode, 409);
    assert.equal(duplicate.json().error.code, 'conflict');
  });

  test('发布互斥：同 type 新 published 自动归档旧 published；published_at 写入', async () => {
    const first = await createContent({ type: 'template', version: 't-1', payload: { v: 1 }, status: 'published' });
    assert.equal(first.statusCode, 201);
    assert.ok(first.json().content.published_at);

    const second = await createContent({ type: 'template', version: 't-2', payload: { v: 2 }, status: 'published' });
    assert.equal(second.statusCode, 201);
    assert.ok(second.json().content.published_at);

    const rows = await h.db.query("SELECT version, status FROM content_banks WHERE type = 'template' ORDER BY version");
    const byVersion = Object.fromEntries(rows.rows.map((row) => [row.version, row.status]));
    assert.equal(byVersion['t-1'], 'archived');
    assert.equal(byVersion['t-2'], 'published');

    // 其他 type 不受影响
    await createContent({ type: 'app_catalog', version: 'a-1', payload: { v: 1 }, status: 'published' });
    const catalog = await h.db.query("SELECT status FROM content_banks WHERE type = 'app_catalog' AND version = 'a-1'");
    assert.equal(catalog.rows[0].status, 'published');
  });

  test('PATCH：draft→published 归档其他、payload 更新；未知 404；非法状态 400；审计', async () => {
    const a = await createContent({ type: 'quiz', version: 'p-1', payload: { v: 1 }, status: 'published' });
    const b = await createContent({ type: 'quiz', version: 'p-2', payload: { v: 2 }, status: 'draft' });
    const bId = b.json().content.id;

    const published = await api(h.app, 'PATCH', `/api/admin/content/${bId}`, {
      cookie: operatorSession.cookie,
      csrf: operatorSession.csrf,
      body: { status: 'published', payload: { v: 3 } },
    });
    assert.equal(published.statusCode, 200);
    assert.equal(published.json().content.status, 'published');
    assert.deepEqual(published.json().content.payload, { v: 3 });
    assert.ok(published.json().content.published_at);
    assert.equal(published.json().archived_siblings, 1);

    const rows = await h.db.query("SELECT status FROM content_banks WHERE id = $1", [a.json().content.id]);
    assert.equal(rows.rows[0].status, 'archived');
    assert.ok((await countAudit(h.db, 'content.update')) >= 1);

    assert.equal((await api(h.app, 'PATCH', '/api/admin/content/999999', {
      cookie: operatorSession.cookie,
      csrf: operatorSession.csrf,
      body: { status: 'published' },
    })).statusCode, 404);
    assert.equal((await api(h.app, 'PATCH', `/api/admin/content/${bId}`, {
      cookie: operatorSession.cookie,
      csrf: operatorSession.csrf,
      body: { status: 'unknown' },
    })).statusCode, 400);
  });

  test('RBAC：tech/support/viewer 不可写内容；viewer 可读；operator/superadmin 可写', async () => {
    assert.equal((await createContent({ type: 'quiz', version: 'rbac-tech', payload: {} }, techSession)).statusCode, 403);
    assert.equal((await createContent({ type: 'quiz', version: 'rbac-supp', payload: {} }, supportSession)).statusCode, 403);
    assert.equal((await createContent({ type: 'quiz', version: 'rbac-view', payload: {} }, viewerSession)).statusCode, 403);
    assert.equal((await createContent({ type: 'quiz', version: 'rbac-oper', payload: {} }, operatorSession)).statusCode, 201);
    assert.equal((await createContent({ type: 'quiz', version: 'rbac-root', payload: {} }, rootSession)).statusCode, 201);
    assert.equal((await api(h.app, 'GET', '/api/admin/content', { cookie: viewerSession.cookie })).statusCode, 200);
  });
});

describe('工单', () => {
  test('创建工单：编号 TKyyyymmddXXXX、open、首条 reply、审计', async () => {
    const response = await api(h.app, 'POST', '/api/admin/tickets', {
      cookie: operatorSession.cookie,
      csrf: operatorSession.csrf,
      body: {
        family_id: 'u001',
        device_id: 'KIDS-T15A',
        source: 'wechat',
        subject: '设备离线求助',
        content: '您好，家长反馈设备离线，请协助排查。',
      },
    });
    assert.equal(response.statusCode, 201);
    const { ticket, first_reply: firstReply } = response.json();
    assert.match(ticket.ticket_no, /^TK\d{8}[A-Z0-9]{4}$/);
    assert.equal(ticket.status, 'open');
    assert.equal(ticket.source, 'wechat');
    assert.equal(ticket.reply_count, 1);
    assert.equal(firstReply.content, '您好，家长反馈设备离线，请协助排查。');
    assert.equal(firstReply.operator_name, 'oper');

    const audit = await lastAudit(h.db, 'ticket.create');
    assert.equal(audit.target_type, 'ticket');
    assert.equal(audit.target_id, ticket.ticket_no);
  });

  test('创建校验：subject/content 必填、source 枚举 → 400', async () => {
    for (const body of [
      { source: 'wechat', subject: '', content: 'x' },
      { source: 'wechat', subject: 's', content: '' },
      { source: 'bad-source', subject: 's', content: 'x' },
    ]) {
      const response = await api(h.app, 'POST', '/api/admin/tickets', {
        cookie: operatorSession.cookie,
        csrf: operatorSession.csrf,
        body: { ...body, content: body.content ?? 'x', subject: body.subject ?? 's' },
      });
      assert.equal(response.statusCode, 400, JSON.stringify(body));
    }
  });

  test('回复/详情：replies 最新在前、updated_at 更新、空回复 400、未知 404', async () => {
    const created = await api(h.app, 'POST', '/api/admin/tickets', {
      cookie: supportSession.cookie,
      csrf: supportSession.csrf,
      body: { source: 'xianyu', subject: '订单咨询', content: '第一条回复' },
    });
    const ticketId = created.json().ticket.id;
    const before = await h.db.query('SELECT updated_at FROM tickets WHERE id = $1', [ticketId]);

    const reply = await api(h.app, 'POST', `/api/admin/tickets/${ticketId}/replies`, {
      cookie: supportSession.cookie,
      csrf: supportSession.csrf,
      body: { content: '第二条回复（最新）' },
    });
    assert.equal(reply.statusCode, 201);
    assert.equal(reply.json().reply.operator_name, 'supp');

    const detail = await api(h.app, 'GET', `/api/admin/tickets/${ticketId}`, { cookie: viewerSession.cookie });
    assert.equal(detail.statusCode, 200);
    assert.equal(detail.json().replies.length, 2);
    assert.equal(detail.json().replies[0].content, '第二条回复（最新）', 'replies 必须最新在前');
    assert.ok(new Date(detail.json().ticket.updated_at) >= new Date(before.rows[0].updated_at));
    assert.ok((await countAudit(h.db, 'ticket.reply')) >= 1);

    // 空/纯空白回复 → 400（docs/15 §2.3；Lead 联调偏差回归）
    for (const content of ['', '   ', '\n\t ']) {
      assert.equal((await api(h.app, 'POST', `/api/admin/tickets/${ticketId}/replies`, {
        cookie: supportSession.cookie,
        csrf: supportSession.csrf,
        body: { content },
      })).statusCode, 400, JSON.stringify(content));
    }
    assert.equal((await api(h.app, 'POST', '/api/admin/tickets/999999/replies', {
      cookie: supportSession.cookie,
      csrf: supportSession.csrf,
      body: { content: 'x' },
    })).statusCode, 404);
  });

  test('修改状态/处理人；未知 404；非法状态 400；审计', async () => {
    const created = await api(h.app, 'POST', '/api/admin/tickets', {
      cookie: operatorSession.cookie,
      csrf: operatorSession.csrf,
      body: { source: 'phone', subject: '状态流转', content: '初始' },
    });
    const ticketId = created.json().ticket.id;
    const patched = await api(h.app, 'PATCH', `/api/admin/tickets/${ticketId}`, {
      cookie: operatorSession.cookie,
      csrf: operatorSession.csrf,
      body: { status: 'processing', assignee: '客服小王' },
    });
    assert.equal(patched.statusCode, 200);
    assert.equal(patched.json().ticket.status, 'processing');
    assert.equal(patched.json().ticket.assignee, '客服小王');
    assert.ok((await countAudit(h.db, 'ticket.update')) >= 1);

    assert.equal((await api(h.app, 'PATCH', `/api/admin/tickets/${ticketId}`, {
      cookie: operatorSession.cookie,
      csrf: operatorSession.csrf,
      body: { status: 'invalid' },
    })).statusCode, 400);
    assert.equal((await api(h.app, 'PATCH', '/api/admin/tickets/999999', {
      cookie: operatorSession.cookie,
      csrf: operatorSession.csrf,
      body: { status: 'closed' },
    })).statusCode, 404);
  });

  test('列表：q 匹配编号/主题、status 筛选、viewer 可读', async () => {
    const bySubject = await api(h.app, 'GET', `/api/admin/tickets?q=${encodeURIComponent('设备离线')}`, {
      cookie: viewerSession.cookie,
    });
    assert.equal(bySubject.statusCode, 200);
    assert.ok(bySubject.json().total >= 1);

    const list = await api(h.app, 'GET', '/api/admin/tickets', { cookie: viewerSession.cookie });
    const ticketNo = list.json().items[0].ticket_no;
    const byNo = await api(h.app, 'GET', `/api/admin/tickets?q=${ticketNo}`, { cookie: viewerSession.cookie });
    assert.ok(byNo.json().items.some((item) => item.ticket_no === ticketNo));

    const processing = await api(h.app, 'GET', '/api/admin/tickets?status=processing', { cookie: viewerSession.cookie });
    assert.ok(processing.json().items.every((item) => item.status === 'processing'));
  });

  test('RBAC：viewer 只读（创建/回复/修改 403）；support 可写；tech 只读', async () => {
    const created = await api(h.app, 'POST', '/api/admin/tickets', {
      cookie: supportSession.cookie,
      csrf: supportSession.csrf,
      body: { source: 'other', subject: 'RBAC 工单', content: 'x' },
    });
    assert.equal(created.statusCode, 201);
    const ticketId = created.json().ticket.id;

    assert.equal((await api(h.app, 'POST', '/api/admin/tickets', {
      cookie: viewerSession.cookie,
      csrf: viewerSession.csrf,
      body: { source: 'other', subject: 'v', content: 'x' },
    })).statusCode, 403);
    assert.equal((await api(h.app, 'POST', `/api/admin/tickets/${ticketId}/replies`, {
      cookie: viewerSession.cookie,
      csrf: viewerSession.csrf,
      body: { content: 'x' },
    })).statusCode, 403);
    assert.equal((await api(h.app, 'PATCH', `/api/admin/tickets/${ticketId}`, {
      cookie: viewerSession.cookie,
      csrf: viewerSession.csrf,
      body: { status: 'closed' },
    })).statusCode, 403);

    // tech 可读不可写
    assert.equal((await api(h.app, 'GET', '/api/admin/tickets', { cookie: techSession.cookie })).statusCode, 200);
    assert.equal((await api(h.app, 'POST', '/api/admin/tickets', {
      cookie: techSession.cookie,
      csrf: techSession.csrf,
      body: { source: 'other', subject: 'tech', content: 'x' },
    })).statusCode, 403);
  });
});
