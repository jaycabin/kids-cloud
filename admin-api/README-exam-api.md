# admin-api · V1.8 题库/试卷/记录接口字段清单（T50a 交付，供 T51 admin-web 使用）

> 契约：`docs/02 v1.8 §6.5/§7.4`、`docs/16 §4.2/§4.6`。执行 `admin-api/sql/003_exam.sql`（幂等）后可用。
> 所有接口前缀 `/api/admin`；鉴权=admin cookie JWT + 写请求 `x-admin-csrf`；错误格式 `{ok:false,error:{code,message?},request_id}`；分页 `{items,total,page,page_size}`；写操作全部写 `admin_audit`。
> 安全：题库答案仅管理端可见；**试卷/记录接口与 CSV 导出永不返回答案**（不返回 `answers_cipher`/`answers_key`/`answer`）。

## 1. 权限（policy.js 新增）

| 权限 | superadmin | operator | support | tech | viewer |
|---|---|---|---|---|---|
| `exam:read` | ✅ | ✅ | ✅ | ✅ | ✅（只读） |
| `exam:write` | ✅ | ✅ | — | — | — |

## 2. 题库 `/api/admin/question-bank`

### GET `/question-bank?grade&subject&difficulty(1-5)&type&status&q&page&page_size`
响应 item（**列表不含 answer**）：`id, grade, subject, difficulty, knowledge_points[], type, stem, options[], explain, status, content_hash, created_by, created_at, updated_at`
> 列表刻意不返回 `answer`；详情/创建/更新返回 `answer`（管理端编辑需要）。

### GET `/question-bank/{id}`
`{ok:true, question:{ ...同上, answer }}`；404 `question_not_found`。

### POST `/question-bank`
请求：`{grade, subject, difficulty?, knowledge_points?[], type:'single'|'multi'|'judge', stem, options?[], answer, explain?, status?:'draft'|'published'|'archived'}`
响应 `201 {ok:true, question, audit_id}`；409 `conflict`（同 grade+subject+题干 content_hash 重复）；400 `invalid_request`（字段校验）。
`content_hash` 由服务端按 `sha256(grade|subject|trim(stem))` 生成，前端不需要填。

### PATCH `/question-bank/{id}`（字段任意子集，至少一个）
可改 `grade/subject/difficulty/knowledge_points/type/stem/options/answer/explain/status`；改题干/年级/学科会重算 `content_hash`。响应 `{ok:true, question, audit_id}`。

### DELETE `/question-bank/{id}`
软归档（`status='archived'`），响应 `{ok:true, archived:true, audit_id}`。

### POST `/question-bank/import`
请求二选一：
```json
{"format":"json","items":[{"grade":"g5","subject":"math","difficulty":2,"type":"single","stem":"1+1=?","options":["1","2"],"answer":{"correct":1},"knowledge_points":["kp-A"]}]}
```
```json
{"format":"csv","data":"grade,subject,difficulty,type,stem,options,answer,knowledge_points\ng5,math,2,single,\"1+1=?\",\"[\"\"1\"\",\"\"2\"\"]\",\"{\"\"correct\"\":1}\",\"[\"\"kp-A\"\"]\""}
```
CSV 表头：`grade,subject,difficulty,type,stem,options,answer,knowledge_points,explain,status`（options/answer/knowledge_points 为 JSON 字符串；≤500 行）。
响应：`{ok:true, received, imported, skipped, errors:[{row,error}], error_count}`。

## 3. 试卷模板 `/api/admin/exam-templates`

### GET `/exam-templates?grade&subject&status&page&page_size` / GET `/{id}`
item/详情字段：`id, name, grade, subject, config, version, status('draft'|'published'|'archived'), gray_percent(0-100), published_at, created_by, created_at, updated_at`。

### POST `/exam-templates`
请求：`{name, grade, subject, config}`；`config` 字段：
| 字段 | 默认 | 约束 |
|---|---|---|
| `question_count` | 10 | 1–50 |
| `total_score` | 100 | **必须 100**，且能被 question_count 整除（10 题×10 分） |
| `pass_score` | 60 | ≤total_score |
| `duration_sec` | 1800 | 60–7200 |
| `cooldown_minutes` | 10 | 0–60（未过冷却，由路由器执行） |
| `max_attempts_per_day` | 3 | 1–20（由路由器执行） |
| `difficulty_mix` | `{1:2,2:3,3:3,4:2,5:0}` | key 1–5，sum ≤ question_count |
| `knowledge_coverage` | 0.8 | 0–1（组卷覆盖目标） |
响应 `201 {ok:true, template, audit_id}`。

### PATCH `/exam-templates/{id}`
仅 `name`/`config`；已发布模板不可改（400 `template_published`）。

### POST `/exam-templates/{id}/publish` `{gray_percent?}`（默认 100）
置 `status=published`、写 `published_at`；归档后再发布 `version+1`。响应 `{ok:true, template, audit_id}`。
### POST `/exam-templates/{id}/gray` `{gray_percent}`（0–100；仅 published）
### POST `/exam-templates/{id}/archive`
> 灰度选择：exam-api 按 `hash(device|grade|subject)%100 < gray_percent` 选择最新发布模板，否则回落旧版（并记 `template_fallback` 事件）。

## 4. 试卷 / 考试记录

### GET `/exam-papers?device_id&family_id&status&from&to&page&page_size`
item：`paper_uid, template_id, template_version, device_id, family_id, grade, subject, status('issued'|'submitted'|'expired'|'void'), total_score, pass_score, duration_sec, question_count, issued_at, expires_at, submitted_at`（无答案）。
### GET `/exam-papers/{paper_uid}`
`{ok:true, paper:{ ...item, questions:[{id, score, type, stem, options, knowledge_points}] }}` —— 仅题干/选项；**无 answers_cipher/answers_key/answer**。

### GET `/exam-attempts?device_id&family_id&passed=true|false&grade&subject&from&to&page`
item：`id, paper_uid, device_id, family_id, grade, subject, score, passed, answers_hash, duration_ms, source('browser'|'router'), submitted_at`。

### 导出 CSV（`code:read` 需 `exam:read`；均不含答案）
- `GET /exam-papers/export?device_id&family_id&status&from&to` → `attachment; filename="exam-papers.csv"`，列：`paper_uid,device_id,family_id,grade,subject,status,total_score,pass_score,duration_sec,issued_at,expires_at,submitted_at,question_ids`
- `GET /exam-attempts/export?device_id&family_id&passed&from&to` → `filename="exam-attempts.csv"`，列：`paper_uid,device_id,family_id,grade,subject,score,passed,answers_hash,duration_ms,source,submitted_at`

## 5. T51 页面路由建议（admin-web）

| 路由 | 页面 | 使用的 API |
|---|---|---|
| `#/exam/bank` | 题库管理（筛选/CRUD/导入） | question-bank CRUD + import |
| `#/exam/templates` | 试卷配置（模板/发布/灰度/归档） | exam-templates CRUD/publish/gray/archive |
| `#/exam/records` | 考试记录（papers + attempts + 导出） | exam-papers、exam-attempts、两个 export |

导航位置：设备/家庭/订单/激活码/服务之后；viewer 只读（不显示写按钮）；危险操作二次确认+reason 可选。

## 6. 设备 API / T50b 联调约定（exam-api，端口 3002 内网）

| 接口 | 鉴权 | 字段 |
|---|---|---|
| `GET /api/exam/papers/current?grade&subject` | 设备 JWT | `{v,paper_id,papers_id?...}` → `paper_id, device_id, grade, subject, total_score, pass_score, duration_sec, cooldown_minutes, max_attempts_per_day, questions[{id,score,type,stem,options,knowledge_points}], answers_cipher{alg:'AES-GCM',iv,data}, answers_key(base64), paper_token, nonce, issued_at, expires_at, knowledge_coverage{distinct,target}`；**无明文答案**；`Cache-Control: no-store` |
| `POST /api/exam/results` | 设备 JWT | 请求 `{paper_id,score(0-100),passed?,answers_hash?,duration_ms?,paper_token?,attempt_uid?}` → 幂等记录；响应 `{ok,idempotent,paper_id,score,passed,pass_score?,submitted_at}`；**云端不判分、不解锁**（路由器本地重算后上报） |
| `GET /api/exam/health` | 无（内网） | `{ok,status,db,version}` 200/503 |

**设备 JWT（T50b 由 bind-api `POST /api/device/token` 签发）**：HS256，共享 `DEVICE_JWT_SECRET`（或 `API_TOKEN_SECRET`）；claims 必须含 `sub=device_id, aud='exam-api'`（遥测/OTA 各自 aud）、`scope='device'`、`sec_ver`、`iat/exp`（30–120min）。
exam-api 校验顺序：签名 → `aud` → `scope` → `sec_ver === devices.bind_code_version`（T50b 若新增 `devices.secret_version` 请同步改此列）→ 设备 active 且 `owner_user` 非空（解绑后旧 token 失效）→ 每设备每分钟限速（429 `rate_limited`）。
> ⚠️ 安全修订：`answers_cipher`+`answers_key` 只出现在上述设备 JWT 响应中供路由器本地判分，**浏览器不下发答案**；云端不判分/不解锁；路由器 0600 缓存、交卷即删。

## 7. 本地验证

```bash
cd admin-api && npm test                      # 含 exam 新用例（PGlite 真 schema）
cd admin-api && npm run dev                   # PGlite + seed（含 g5/math 演示题库/模板/1 条记录）
cd exam-api && npm test                       # 组卷/答案包/设备JWT/幂等/A30 用例
cd exam-api && npm run dev                    # 3002 + PGlite + 演示题库（打印本地设备 JWT 便于 curl）
```
