/**
 * seed.js — 商家后台种子数据逻辑（scripts/seed.mjs、scripts/dev.mjs、index.js ADMIN_SEED=1 共用）。
 *
 * 幂等：所有 INSERT 均 ON CONFLICT 去重/更新，可重复执行。
 * 安全：admin 密码只存 argon2id hash；默认密码 123456 仅本地开发（调用方负责警告），生产必须 ADMIN_SEED_PASSWORD。
 */

import { createHash } from 'node:crypto';

import { hashPassword } from './security/hash.js';

export const SEED_ADMIN_USERNAME = 'admin';
export const LOCAL_DEFAULT_PASSWORD = '123456';
export const SEED_FAMILIES = Object.freeze([
  { userId: 'u10001', serviceDays: 300 },
  { userId: 'u10002', serviceDays: 10 }, // 将到期
]);
export const SEED_DEVICES = Object.freeze([
  { deviceId: 'KIDS-SEED01', owner: 'u10001', model: 'KIDS-R1', fw: '1.0.0', online: true },
  { deviceId: 'KIDS-SEED02', owner: 'u10001', model: 'KIDS-R1', fw: '1.0.0', online: false },
  { deviceId: 'KIDS-SEED03', owner: 'u10002', model: 'KIDS-R2', fw: '1.0.1', online: true },
  { deviceId: 'KIDS-SEED04', owner: null, model: 'KIDS-R1', fw: null, online: false },
]);
export const SEED_CODES = Object.freeze([
  { code: 'SEEDCODEAAAA2222', deviceId: null, status: 'unused', model: 'KIDS-R1' },
  { code: 'SEEDCODEBBBB3333', deviceId: null, status: 'unused', model: 'KIDS-R1' },
  { code: 'SEEDCODECCCC4444', deviceId: 'KIDS-SEED01', status: 'bound', model: 'KIDS-R1', boundFamily: 'u10001' },
  { code: 'SEEDCODEDDDD5555', deviceId: null, status: 'revoked', model: 'KIDS-R2' },
]);

function daysFromNow(days) {
  return new Date(Date.now() + days * 86_400_000);
}

/**
 * 写入种子数据（表须已存在；不执行 schema）。
 * @param {{db: {query: Function, exec?: Function}, logger?: object, adminPassword?: string}} options
 */
export async function seedDatabase({ db, logger = console, adminPassword = LOCAL_DEFAULT_PASSWORD } = {}) {
  if (!db || typeof db.query !== 'function') throw new TypeError('seedDatabase requires db.query');
  const log = typeof logger.info === 'function' ? logger : { info: () => {}, warn: () => {} };

  // 1) 超管
  const adminHash = await hashPassword(adminPassword);
  const adminResult = await db.query(
    `INSERT INTO admins (username, password_hash, display_name, role, status)
     VALUES ($1, $2, '超管', 'superadmin', 'active')
     ON CONFLICT (username) DO UPDATE SET password_hash = EXCLUDED.password_hash, role = 'superadmin', status = 'active'
     RETURNING id`,
    [SEED_ADMIN_USERNAME, adminHash],
  );
  const adminId = Number(adminResult.rows[0].id);
  log.info({ username: SEED_ADMIN_USERNAME, role: 'superadmin' }, 'seed: admin upserted');

  // 2) 家庭
  for (const family of SEED_FAMILIES) {
    const parentPassword = await hashPassword(`family-local-${family.userId}-${Date.now()}`);
    await db.query(
      `INSERT INTO parents (user_id, password_hash, status) VALUES ($1, $2, 'active')
       ON CONFLICT (user_id) DO NOTHING`,
      [family.userId, parentPassword],
    );
  }

  // 3) 设备 + 管理元信息
  for (const device of SEED_DEVICES) {
    const [secretHash, bindCodeHash] = await Promise.all([hashPassword(`seed-secret-${device.deviceId}`), hashPassword('123456')]);
    await db.query(
      `INSERT INTO devices (device_id, secret_hash, bind_code_hash, owner_user, bound_at, status, model, fw_version)
       VALUES ($1, $2, $3, $4, $5, 'active', $6, $7)
       ON CONFLICT (device_id) DO NOTHING`,
      [device.deviceId, secretHash, bindCodeHash, device.owner, device.owner ? new Date() : null, device.model, device.fw],
    );
    await db.query(
      `INSERT INTO devices_admin_meta (device_id, last_seen_at, online, activated_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (device_id) DO UPDATE SET online = EXCLUDED.online, last_seen_at = EXCLUDED.last_seen_at`,
      [device.deviceId, device.online ? new Date() : daysFromNow(-3), device.online, device.owner ? new Date() : null],
    );
  }

  // 4) 家庭服务期（1 个将到期）+ 1 条续费记录
  for (const family of SEED_FAMILIES) {
    await db.query(
      `INSERT INTO families_service (family_id, service_start_at, service_expires_at, renewal_count, status)
       VALUES ($1, $2, $3, 1, 'active')
       ON CONFLICT (family_id) DO UPDATE SET service_expires_at = EXCLUDED.service_expires_at, status = EXCLUDED.status`,
      [family.userId, daysFromNow(-65), daysFromNow(family.serviceDays)],
    );
  }
  await db.query(
    `INSERT INTO renewals (family_id, amount_cents, period_start, period_end, operator_id, note)
     SELECT 'u10001', 2000, $1, $2, $3, '种子样例：闲鱼续费'
      WHERE NOT EXISTS (SELECT 1 FROM renewals WHERE family_id = 'u10001')`,
    [daysFromNow(-65), daysFromNow(300), adminId],
  );

  // 5) 订单
  const orders = [
    { orderNo: 'XY20261213000001', kind: 'hardware', buyerNick: '闲鱼买家A', model: 'KIDS-R1', amount: 29900, status: 'activated', familyId: 'u10001' },
    { orderNo: 'XY20261213000002', kind: 'service_fee', buyerNick: '闲鱼买家B', model: null, amount: 2000, status: 'paid', familyId: 'u10002' },
  ];
  for (const order of orders) {
    await db.query(
      `INSERT INTO orders (order_no, kind, buyer_nick, phone_tail, model, amount_cents, status, channel, family_id, created_by)
       VALUES ($1, $2, $3, '8888', $4, $5, $6, 'xianyu', $7, $8)
       ON CONFLICT (order_no) DO NOTHING`,
      [order.orderNo, order.kind, order.buyerNick, order.model, order.amount, order.status, order.familyId, adminId],
    );
  }

  // 6) 激活码
  for (const item of SEED_CODES) {
    await db.query(
      `INSERT INTO activation_codes (code, device_id, batch, model, status, bound_family_id, bound_at, created_by)
       VALUES ($1, $2, 'SEED-2026-12', $3, $4, $5, $6, $7)
       ON CONFLICT (code) DO NOTHING`,
      [item.code, item.deviceId, item.model, item.status, item.boundFamily ?? null, item.boundFamily ? new Date() : null, adminId],
    );
  }

  // 7) 告警（未确认离线）
  await db.query(
    `INSERT INTO alerts (type, level, device_id, family_id, payload, status)
     SELECT 'offline', 'warning', 'KIDS-SEED02', 'u10001', $1::jsonb, 'open'
      WHERE NOT EXISTS (SELECT 1 FROM alerts WHERE type = 'offline' AND device_id = 'KIDS-SEED02')`,
    [JSON.stringify({ reason: 'seed: no heartbeat', last_seen_at: daysFromNow(-3).toISOString() })],
  );

  // 8) 审计样例
  await db.query(
    `INSERT INTO admin_audit (operator_id, operator_name, action, target_type, target_id, detail, ip, result)
     VALUES ($1, 'admin', 'seed.init', 'system', 'seed', $2::jsonb, '127.0.0.1', 'ok')`,
    [adminId, JSON.stringify({ families: SEED_FAMILIES.length, devices: SEED_DEVICES.length, codes: SEED_CODES.length })],
  );

  // 9) V1.5 演示数据（docs/15）：1 固件 / 1 内容包 / 1 工单（含首条回复）
  const firmwareSha256 = createHash('sha256').update('kids-seed-firmware-1.0.0').digest('hex');
  await db.query(
    `INSERT INTO firmware (version, model, size_bytes, sha256, url, release_notes, status, created_by)
     VALUES ('1.0.0', 'KIDS-R1', 1048576, $1, NULL, '种子演示固件（无真实二进制，URL 留空）', 'published', $2)
     ON CONFLICT (version, model) DO NOTHING`,
    [firmwareSha256, adminId],
  );
  await db.query(
    `INSERT INTO content_banks (type, version, payload, status, created_by, published_at)
     VALUES ('quiz', 'seed-2026.12', $1::jsonb, 'draft', $2, NULL)
     ON CONFLICT (type, version) DO NOTHING`,
    [JSON.stringify({ title: '种子演示题库', questions: [{ q: '1 + 1 = ?', options: ['1', '2'], answer: 1 }] }), adminId],
  );
  const ticketSeed = await db.query(
    `INSERT INTO tickets (ticket_no, family_id, device_id, source, subject, status, created_by)
     VALUES ('TK202612130001', 'u10001', 'KIDS-SEED02', 'wechat', '种子演示工单：设备离线排查', 'open', $1)
     ON CONFLICT (ticket_no) DO NOTHING
     RETURNING id`,
    [adminId],
  );
  if (ticketSeed.rows[0]) {
    await db.query(
      `INSERT INTO ticket_replies (ticket_id, operator_id, content)
       VALUES ($1, $2, '您好，已收到设备离线反馈，我们正在排查（种子演示）。')`,
      [ticketSeed.rows[0].id, adminId],
    );
  }

  // 10) V1.8 exam 演示数据（后台题库/模板/记录页联调；答案包仅演示占位，不含真实密钥）
  const demoQuestions = [
    { stem: '演示题 1：1 + 1 = ?', options: ['1', '2', '3', '4'], answer: { correct: 1 }, kp: ['kp-A'] },
    { stem: '演示题 2：2 × 3 = ?', options: ['5', '6', '7', '8'], answer: { correct: 1 }, kp: ['kp-B'] },
    { stem: '演示题 3：10 ÷ 2 = ?', options: ['2', '5', '10', '20'], answer: { correct: 1 }, kp: ['kp-C'] },
  ];
  for (const question of demoQuestions) {
    const contentHash = createHash('sha256').update(`g5|math|${question.stem}`).digest('hex');
    await db.query(
      `INSERT INTO question_bank (grade, subject, difficulty, knowledge_points, type, stem, options, answer, explain, status, content_hash, created_by)
       VALUES ('g5', 'math', 2, $1::jsonb, 'single', $2, $3::jsonb, $4::jsonb, '演示解析（仅服务端）', 'published', $5, $6)
       ON CONFLICT (grade, subject, content_hash) DO NOTHING`,
      [
        JSON.stringify(question.kp),
        question.stem,
        JSON.stringify(question.options),
        JSON.stringify(question.answer),
        contentHash,
        adminId,
      ],
    );
  }
  const examConfig = {
    question_count: 10,
    total_score: 100,
    pass_score: 60,
    duration_sec: 1800,
    cooldown_minutes: 10,
    max_attempts_per_day: 3,
    difficulty_mix: { 1: 2, 2: 3, 3: 3, 4: 2, 5: 0 },
    knowledge_coverage: 0.8,
  };
  await db.query(
    `INSERT INTO exam_templates (name, grade, subject, config, version, status, gray_percent, published_at, created_by)
     VALUES ('g5-math-seed', 'g5', 'math', $1::jsonb, 1, 'published', 100, now(), $2)
     ON CONFLICT (name, version) DO UPDATE SET config = EXCLUDED.config, status = 'published', gray_percent = 100, published_at = COALESCE(exam_templates.published_at, now())`,
    [JSON.stringify(examConfig), adminId],
  );
  const seedTemplate = await db.query("SELECT id, version FROM exam_templates WHERE name = 'g5-math-seed' AND version = 1");
  const seedQuestions = [
    { id: 'demo-q1', score: 10, type: 'single', stem: '演示题 1：1 + 1 = ?', options: ['1', '2', '3', '4'] },
    { id: 'demo-q2', score: 10, type: 'single', stem: '演示题 2：2 × 3 = ?', options: ['5', '6', '7', '8'] },
  ];
  const demoPaper = await db.query(
    `INSERT INTO exam_papers
       (paper_uid, template_id, template_version, device_id, family_id, grade, subject, difficulty, seed,
        questions_json, answers_cipher, answers_key, total_score, pass_score, duration_sec, cooldown_minutes,
        max_attempts_per_day, status, paper_token_hash, nonce, issued_at, expires_at, submitted_at)
     VALUES ('p_0000000000000000000000aa', $1, $2, 'KIDS-SEED01', 'u10001', 'g5', 'math', 2, 'seed',
        $3::jsonb, $4::jsonb, 'seed-demo-key-not-real', 100, 60, 1800, 10, 3, 'submitted', 'seed-token-hash', 'seed-nonce', now(), now() + interval '1 hour', now())
     ON CONFLICT (paper_uid) DO NOTHING
     RETURNING id`,
    [seedTemplate.rows[0].id, seedTemplate.rows[0].version, JSON.stringify(seedQuestions), JSON.stringify({ alg: 'AES-GCM', iv: 'seed', data: 'seed' })],
  );
  if (demoPaper.rows[0]) {
    await db.query(
      `INSERT INTO exam_attempts (paper_id, device_id, family_id, score, passed, answers_hash, duration_ms, source)
       VALUES ($1, 'KIDS-SEED01', 'u10001', 100, true, 'seed-answers-hash', 600000, 'browser')
       ON CONFLICT (paper_id) DO NOTHING`,
      [demoPaper.rows[0].id],
    );
  }

  // 11) T50b 演示数据（遥测/事件/命令/APP 版本，后台页面联调用）
  await db.query(
    `INSERT INTO telemetry_daily (device_id, family_id, day, traffic_rx_bytes, traffic_tx_bytes, online_minutes, event_count, top_apps)
     VALUES ('KIDS-SEED01', 'u10001', CURRENT_DATE, 1048576, 524288, 180, 2, '{"youtube":600,"wechat":300}'::jsonb)
     ON CONFLICT (device_id, day) DO NOTHING`,
  );
  await db.query(
    `INSERT INTO telemetry_raw (device_id, family_id, kind, event_id, ts, event_type, payload)
     VALUES ('KIDS-SEED01', 'u10001', 'event', 'seed-evt-night-1', now() - interval '2 hours', 'night.connect', '{"severity":"warning","data":{"mac":"aa:bb:cc:dd:ee:ff"}}'::jsonb)
     ON CONFLICT (device_id, event_id) WHERE kind = 'event' DO NOTHING`,
  );
  await db.query(
    `INSERT INTO command_jobs (id, caller_type, caller_id, device_id, action, params, status, attempts, expires_at)
     VALUES ('deed0001', 'admin', '1', 'KIDS-SEED01', 'net.block', '{}'::jsonb, 'failed', 3, now() + interval '1 hour')
     ON CONFLICT (id) DO NOTHING`,
  );
  await db.query(
    `INSERT INTO app_versions (platform, channel, version_code, version_name, min_version_code, url, sha256, size_bytes, changelog, status, gray_percent, force, published_at)
     VALUES ('android', 'release', 105, '1.0.5', 100, 'https://cdn.example/kids-cloud-1.0.5.apk', repeat('a',64), 12345678, '演示版本', 'published', 100, false, now())
     ON CONFLICT (platform, channel, version_code) DO NOTHING`,
  );

  log.info(
    {
      admin: SEED_ADMIN_USERNAME,
      families: SEED_FAMILIES.map((family) => family.userId),
      devices: SEED_DEVICES.map((device) => device.deviceId),
      codes: SEED_CODES.map((item) => `${item.code}:${item.status}`),
      v15: { firmware: '1.0.0/KIDS-R1', content: 'quiz/seed-2026.12', ticket: 'TK202612130001' },
    },
    'seed: done',
  );
  return { adminId, families: SEED_FAMILIES.length, devices: SEED_DEVICES.length, codes: SEED_CODES.length };
}
