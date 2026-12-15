/**
 * admin-batch3.test.js — 批次3 P2 后端：A04/A05/A07(后端状态机)/A08(后端导出)/A09/A10/A11/A12/A22/A23。
 * 前端 A07/A08 部分（作废按钮只对 unused、导出透传 status）本轮不改 pages.js，见交付报告。
 */

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import {
  api,
  createTestApp,
  loginAs,
  seedAdmin,
  seedDevice,
  seedFamilyService,
  seedOrder,
  seedParent,
} from './helpers/harness.js';

let h;
let root;
let operator;

before(async () => {
  h = await createTestApp();
  await seedAdmin(h.db, { username: 'root', password: 'RootPass123', role: 'superadmin' });
  await seedAdmin(h.db, { username: 'oper', password: 'OperPass123', role: 'operator' });
  for (const familyId of ['u04a', 'u04b', 'u05a', 'u07a', 'u07b', 'u09a', 'u11a']) {
    await seedParent(h.db, familyId);
  }
  await seedOrder(h.db, { orderNo: 'XY-B3-NICK', kind: 'hardware', buyerNick: '昵称张三', familyId: 'u04a', status: 'activated' });
  await seedOrder(h.db, { orderNo: 'XY-B3-OTHER', kind: 'hardware', buyerNick: '李四', familyId: 'u04b', status: 'activated' });
  await seedFamilyService(h.db, { familyId: 'u05a', expiresInDays: 30 });
  await seedOrder(h.db, { orderNo: 'XY-B3-SVC', kind: 'service_fee', buyerNick: '续费买家', familyId: 'u05a', status: 'pending' });
  await seedDevice(h.db, { deviceId: 'KIDS-B3-C1', ownerUserId: null });
  await seedDevice(h.db, { deviceId: 'KIDS-B3-C2', ownerUserId: null });
  await seedDevice(h.db, { deviceId: 'KIDS-B3-EX', ownerUserId: 'u09a' });
  root = await loginAs(h.app, 'root', 'RootPass123');
  operator = await loginAs(h.app, 'oper', 'OperPass123');
});

after(async () => {
  await h.app.close();
});

function as(session, method, url, body) {
  return api(h.app, method, url, { cookie: session.cookie, csrf: session.csrf, body });
}

describe('A04/A05 家庭搜索与续费订单号', () => {
  test('A04：q 搜索订单买家昵称（也支持账号）', async () => {
    const byNick = await as(root, 'GET', `/api/admin/families?q=${encodeURIComponent('张三')}`);
    assert.equal(byNick.statusCode, 200, byNick.body);
    assert.deepEqual(byNick.json().items.map((row) => row.user_id), ['u04a']);

    const byUser = await as(root, 'GET', '/api/admin/families?q=u04b');
    assert.deepEqual(byUser.json().items.map((row) => row.user_id), ['u04b']);

    const none = await as(root, 'GET', `/api/admin/families?q=${encodeURIComponent('不存在昵称')}`);
    assert.equal(none.json().total, 0);
  });

  test('A05：家庭详情续费记录返回 order_no（关联订单列不再永远 —）', async () => {
    const renewed = await as(root, 'POST', '/api/admin/families/u05a/renew', { years: 1, order_no: 'XY-B3-SVC' });
    assert.equal(renewed.statusCode, 200, renewed.body);
    const detail = await as(root, 'GET', '/api/admin/families/u05a');
    assert.equal(detail.statusCode, 200);
    const renewal = detail.json().renewals[0];
    assert.equal(renewal.order_no, 'XY-B3-SVC');
    assert.ok(renewal.order_id > 0);
    assert.equal(renewal.operator_name, 'root');

    // 无关联订单的续费：order_no 为 null（Left Join）
    const manual = await as(root, 'POST', '/api/admin/families/u05a/renew', { years: 1 });
    assert.equal(manual.statusCode, 200);
    const detail2 = await as(root, 'GET', '/api/admin/families/u05a');
    assert.equal(detail2.json().renewals[0].order_no, null);
  });
});

describe('A07/A08 激活码状态机与导出筛选（后端）', () => {
  test('A07 后端：仅 unused 可作废；bound 作废 400 cannot_revoke 且状态不变', async () => {
    const created = await as(operator, 'POST', '/api/admin/activation-codes/batch', {
      count: 1,
      batch: 'B3-REVOKE',
      device_ids: ['KIDS-B3-C1'],
    });
    assert.equal(created.statusCode, 201, created.body);
    const code1 = created.json().codes[0].code;

    const revoked = await as(operator, 'POST', `/api/admin/activation-codes/${code1}/revoke`, {});
    assert.equal(revoked.statusCode, 200);
    assert.equal(revoked.json().code.status, 'revoked');
    const again = await as(operator, 'POST', `/api/admin/activation-codes/${code1}/revoke`, {});
    assert.equal(again.statusCode, 400);
    assert.equal(again.json().error.code, 'cannot_revoke');

    const second = await as(operator, 'POST', '/api/admin/activation-codes/batch', {
      count: 1,
      batch: 'B3-REVOKE',
      device_ids: ['KIDS-B3-C2'],
    });
    assert.equal(second.statusCode, 201);
    const code2 = second.json().codes[0].code;
    await h.db.query("UPDATE activation_codes SET status = 'bound', bound_family_id = 'u07a', bound_at = now() WHERE code = $1", [code2]);
    const boundRevoke = await as(operator, 'POST', `/api/admin/activation-codes/${code2}/revoke`, {});
    assert.equal(boundRevoke.statusCode, 400);
    assert.equal(boundRevoke.json().error.code, 'cannot_revoke');
    const row = await h.db.query('SELECT status FROM activation_codes WHERE code = $1', [code2]);
    assert.equal(row.rows[0].status, 'bound');
  });

  test('A08 后端：导出支持 batch+status 过滤（只导出当前筛选范围）', async () => {
    const batch = 'B3-EXPORT';
    const created = await as(operator, 'POST', '/api/admin/activation-codes/batch', { count: 3, batch });
    assert.equal(created.statusCode, 201, created.body);
    const [c1, c2, c3] = created.json().codes.map((row) => row.code);
    assert.equal((await as(operator, 'POST', `/api/admin/activation-codes/${c3}/revoke`, {})).statusCode, 200);

    const unused = await api(h.app, 'GET', `/api/admin/activation-codes/export?batch=${batch}&status=unused`, { cookie: root.cookie });
    assert.equal(unused.statusCode, 200);
    const unusedLines = unused.body.trim().split('\n');
    assert.equal(unusedLines.length, 3, 'header + 2 unused');
    assert.ok(unused.body.includes(c1) && unused.body.includes(c2));
    assert.equal(unused.body.includes(c3), false, '不作废码不得出现在 unused 导出');
    assert.ok(unusedLines.slice(1).every((line) => line.includes(',unused,')), '仅 unused 行（不含表头）');

    const revoked = await api(h.app, 'GET', `/api/admin/activation-codes/export?batch=${batch}&status=revoked`, { cookie: root.cookie });
    assert.equal(revoked.statusCode, 200);
    const revokedLines = revoked.body.trim().split('\n');
    assert.equal(revokedLines.length, 2, 'header + 1 revoked');
    assert.ok(revoked.body.includes(c3));
    assert.equal(revoked.body.includes(c1), false);

    const all = await api(h.app, 'GET', `/api/admin/activation-codes/export?batch=${batch}`, { cookie: root.cookie });
    assert.equal(all.body.trim().split('\n').length, 4, '不传 status 时导出全批次');
  });
});

describe('A09/A10 考试记录导出与模板 PATCH', () => {
  test('A09：成绩导出按 grade+subject 过滤（与列表同口径）', async () => {
    const template = await h.db.query(
      `INSERT INTO exam_templates (name, grade, subject, config, version, status, gray_percent, published_at)
       VALUES ('B3-TPL', 'g5', 'math', '{"question_count":10,"total_score":100,"pass_score":60}'::jsonb, 1, 'published', 100, now())
       RETURNING id`,
    );
    const insertPaper = async (paperUid, grade, subject) => {
      const { rows } = await h.db.query(
        `INSERT INTO exam_papers
           (paper_uid, template_id, template_version, device_id, family_id, grade, subject, difficulty, seed,
            questions_json, answers_cipher, answers_key, total_score, pass_score, duration_sec, cooldown_minutes,
            max_attempts_per_day, status, paper_token_hash, nonce, issued_at, expires_at, submitted_at)
         VALUES ($1,$2,1,'KIDS-B3-EX','u09a',$3,$4,2,'seed','[]'::jsonb,'{"alg":"AES-GCM","iv":"i","data":"d"}'::jsonb,'k',100,60,1800,10,3,'submitted','h','n',now(),now()+interval '1 hour',now())
         RETURNING id`,
        [paperUid, template.rows[0].id, grade, subject],
      );
      await h.db.query(
        `INSERT INTO exam_attempts (paper_id, device_id, family_id, score, passed, answers_hash, duration_ms, source)
         VALUES ($1,'KIDS-B3-EX','u09a',100,true,'h',1000,'router')`,
        [rows[0].id],
      );
    };
    await insertPaper('p_111111111111111111111111', 'g5', 'math');
    await insertPaper('p_222222222222222222222222', 'g6', 'english');

    const csv = await api(h.app, 'GET', '/api/admin/exam-attempts/export?grade=g5&subject=math', { cookie: root.cookie });
    assert.equal(csv.statusCode, 200, csv.body);
    const lines = csv.body.trim().split('\n');
    assert.equal(lines.length, 2, '仅 g5/math 一条记录');
    assert.match(lines[0], /^paper_uid,device_id,family_id,grade,subject,score/);
    assert.ok(csv.body.includes('p_111111111111111111111111'));
    assert.equal(csv.body.includes('p_222222222222222222222222'), false);

    const noMatch = await api(h.app, 'GET', '/api/admin/exam-attempts/export?grade=g9', { cookie: root.cookie });
    assert.equal(noMatch.body.trim().split('\n').length, 1, '无匹配仅表头');
  });

  test('A10：模板 PATCH 支持 grade/subject；已发布仍不可改', async () => {
    const created = await as(operator, 'POST', '/api/admin/exam-templates', {
      name: 'B3-PATCH-TPL',
      grade: 'g5',
      subject: 'math',
      config: { question_count: 10, total_score: 100, pass_score: 60, duration_sec: 1800, cooldown_minutes: 10, max_attempts_per_day: 3, difficulty_mix: { 1: 2, 2: 3, 3: 3, 4: 2, 5: 0 }, knowledge_coverage: 0.8 },
    });
    assert.equal(created.statusCode, 201, created.body);
    const id = created.json().template.id;

    const patched = await as(operator, 'PATCH', `/api/admin/exam-templates/${id}`, { grade: 'g6', subject: 'english', name: 'B3-PATCH-TPL-2' });
    assert.equal(patched.statusCode, 200, patched.body);
    assert.equal(patched.json().template.grade, 'g6');
    assert.equal(patched.json().template.subject, 'english');
    assert.equal(patched.json().template.name, 'B3-PATCH-TPL-2');
    const fresh = await as(root, 'GET', `/api/admin/exam-templates/${id}`);
    assert.equal(fresh.json().template.grade, 'g6');
    assert.equal(fresh.json().template.subject, 'english');

    assert.equal((await as(operator, 'POST', `/api/admin/exam-templates/${id}/publish`, { gray_percent: 100 })).statusCode, 200);
    const locked = await as(operator, 'PATCH', `/api/admin/exam-templates/${id}`, { grade: 'g7' });
    assert.equal(locked.statusCode, 400);
    assert.equal(locked.json().error.code, 'template_published');
  });
});

describe('A11/A12 工单 assignee 与 OTA 固件状态', () => {
  test('A11：创建工单保留 assignee（详情/响应/审计）；空白视为未分配', async () => {
    const created = await as(operator, 'POST', '/api/admin/tickets', {
      source: 'wechat',
      subject: 'B3 工单-有处理人',
      content: '客户反馈问题',
      family_id: 'u11a',
      assignee: 'root',
    });
    assert.equal(created.statusCode, 201, created.body);
    assert.equal(created.json().ticket.assignee, 'root');
    const id = created.json().ticket.id;
    const detail = await as(root, 'GET', `/api/admin/tickets/${id}`);
    assert.equal(detail.json().ticket.assignee, 'root');
    const row = await h.db.query('SELECT assignee FROM tickets WHERE id = $1', [id]);
    assert.equal(row.rows[0].assignee, 'root');
    const audit = await h.db.query("SELECT detail FROM admin_audit WHERE action = 'ticket.create' AND target_id = $1", [created.json().ticket.ticket_no]);
    assert.equal(audit.rows[0].detail.assignee, 'root');

    const blank = await as(operator, 'POST', '/api/admin/tickets', {
      source: 'wechat',
      subject: 'B3 工单-空白处理人',
      content: '内容',
      assignee: '   ',
    });
    assert.equal(blank.statusCode, 201, blank.body);
    assert.equal(blank.json().ticket.assignee, null);
  });

  test('A12：OTA 创建仅允许 published 固件（draft/archived → 400 firmware_not_published）', async () => {
    const sha = 'a'.repeat(64);
    const makeFirmware = async (version, status) => {
      const response = await as(operator, 'POST', '/api/admin/firmware', { version, model: 'KIDS-B3', sha256: sha, url: 'https://cdn.example/fw.bin', status });
      assert.equal(response.statusCode, 201, response.body);
      return response.json().firmware.id;
    };
    const draftId = await makeFirmware('3.0.0-draft', 'draft');
    const archivedId = await makeFirmware('3.0.0-arch', 'archived');
    const publishedId = await makeFirmware('3.0.0', 'published');

    const draft = await as(operator, 'POST', '/api/admin/ota-jobs', { firmware_id: draftId, target: { type: 'all' } });
    assert.equal(draft.statusCode, 400, draft.body);
    assert.equal(draft.json().error.code, 'firmware_not_published');
    assert.match(draft.json().error.message, /firmware_status_draft_not_published/);

    const archived = await as(operator, 'POST', '/api/admin/ota-jobs', { firmware_id: archivedId, target: { type: 'all' } });
    assert.equal(archived.statusCode, 400);
    assert.equal(archived.json().error.code, 'firmware_not_published');

    const ok = await as(operator, 'POST', '/api/admin/ota-jobs', { firmware_id: publishedId, target: { type: 'all' } });
    assert.equal(ok.statusCode, 201, ok.body);
    assert.ok(['queued', 'running'].includes(ok.json().job.status), `创建后状态：${ok.json().job.status}（N19 起 OTA 创建即下发）`);
  });
});

describe('A22/A23 审计日期时区与内容 payload 字节', () => {
  test('A22：纯日期 from/to 按 +08:00 解析；to 当日包含且不误含次日（UTC 同日不串）', async () => {
    const insert = (ts, targetId) =>
      h.db.query(
        "INSERT INTO admin_audit (operator_name, action, target_type, target_id, result, ts) VALUES ('b3', 'b3.audit.test', 'batch3', $2, 'ok', $1::timestamptz)",
        [ts, targetId],
      );
    await insert('2026-01-15T10:00:00+08:00', 'day15-morning');
    await insert('2026-01-15T23:30:00+08:00', 'day15-late'); // UTC 仍为 15 日 15:30
    await insert('2026-01-16T00:30:00+08:00', 'day16-early'); // UTC 为 15 日 16:30，业务日为 16 日

    const day15 = await as(root, 'GET', '/api/admin/audit?action=b3.audit.test&from=2026-01-15&to=2026-01-15&page_size=100');
    assert.equal(day15.statusCode, 200, day15.body);
    const ids15 = day15.json().items.map((row) => row.target_id).sort();
    assert.deepEqual(ids15, ['day15-late', 'day15-morning'], '应只含业务日 15 日（不含 16 日 00:30）');

    const day16 = await as(root, 'GET', '/api/admin/audit?action=b3.audit.test&from=2026-01-16&to=2026-01-16');
    assert.deepEqual(day16.json().items.map((row) => row.target_id), ['day16-early']);

    const upper = await as(root, 'GET', '/api/admin/audit?action=b3.audit.test&to=2026-01-15');
    assert.deepEqual(upper.json().items.map((row) => row.target_id).sort(), ['day15-late', 'day15-morning']);
  });

  test('A23：payload 上限按 UTF-8 字节（中文超字节拒绝）；payload_size 与字节一致', async () => {
    const tooBig = await as(operator, 'POST', '/api/admin/content', {
      type: 'quiz',
      version: 'b3-bytes-big',
      payload: { text: '中'.repeat(22000) }, // 字符 22000 < 65536，但 UTF-8 约 66KB > 65536
    });
    assert.equal(tooBig.statusCode, 400, tooBig.body);
    assert.equal(tooBig.json().error.code, 'payload_too_large');

    const okPayload = { text: '中'.repeat(100) };
    const expectedBytes = Number((await h.db.query('SELECT octet_length($1::jsonb::text)::int AS size', [JSON.stringify(okPayload)])).rows[0].size);
    assert.ok(expectedBytes > 100, 'UTF-8 字节数应大于字符数');
    const created = await as(operator, 'POST', '/api/admin/content', { type: 'quiz', version: 'b3-bytes-ok', payload: okPayload });
    assert.equal(created.statusCode, 201, created.body);
    assert.equal(created.json().content.payload_size, expectedBytes, 'payload_size 与 DB octet_length 一致（UTF-8 字节）');
    const list = await as(root, 'GET', '/api/admin/content?type=quiz&page_size=100');
    const item = list.json().items.find((row) => row.version === 'b3-bytes-ok');
    assert.equal(item.payload_size, expectedBytes, '列表 payload_size 同口径');

    const ascii = await as(operator, 'POST', '/api/admin/content', { type: 'quiz', version: 'b3-bytes-ascii', payload: { text: 'a'.repeat(65000) } });
    assert.equal(ascii.statusCode, 201, ascii.body);
  });
});
