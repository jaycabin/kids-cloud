#!/usr/bin/env node
/**
 * kids-cloud · Android 端静态契约检查（本地可运行，不需要 JDK / Android SDK / Gradle）
 *
 * 为什么需要它：本仓库的开发机没有 JDK/Android SDK，无法编译 APK。本脚本把
 * “契约不变量 + 安全配置 + 资源引用完整性”固化为可回归的静态检查，替代“应该可以”。
 *
 * 用法：
 *   node tests/android/contract-check.mjs
 *
 * 退出码：0 = 全部 PASS（WARN 允许）；1 = 有 FAIL。
 *
 * 覆盖（对应 task-10 验收）：
 *   A. Gradle 工程/版本/minSdk/targetSdk/BuildConfig 注入/依赖
 *   B. Manifest 最小权限、cleartext=false、networkSecurityConfig、组件 exported
 *   C. network_security_config：base 只信系统+内置 CA、debug 允许用户 CA、禁止全信任
 *   D. 内置 CA 占位与 .gitignore 白名单
 *   E. MQTT 契约：ssl://、usr:/app:、keepalive/cleanSession、精确主题（无通配符）、QoS1/retain=false、
 *      retained status、LWT、id 配对/超时、退避重连、TLS 校验（无信任所有）
 *   E3. 控制动作/params schema 与 router-agent validate.sh 对齐（net.block 无参、net.allow 可选
 *      minutes、whitelist 用 cidr、quiz.* 无参/minutes）
 *   F. HTTP API 契约：4 个路径/方法、Bearer、400/401/403/409/429 映射与错误码
 *   G. 凭据存储（EncryptedSharedPreferences/Keystore）、字段校验、日志脱敏
 *   H. 资源引用完整性（layout/manifest 引用的 @string/@color/@drawable/@style/@xml/@raw 都存在；
 *      ViewBinding 字段 ↔ layout id 对应）
 *   I. 全局安全扫描：无明文私钥/JWT/真实域名/明文 mqtt://tcp://ws:///1883
 *   J. README 交付项（构建步骤、无 wrapper jar、CA/BKS、A20、未验证项）
 *   L. 便携 JVM 纯逻辑单测基础设施（run-jvm-tests.sh / org.json stub / JUnit runner）
 *   M. 便携 Android SDK 构建 APK（debug + staging/R8；build-apk.sh / aapt2 badging / dist 不入库）
 *   N. 演示版（demo 变体）：DEMO_MODE 仅 demo=true、演示数据无网络/密钥、跳过登录、deliverables 产物
 *   O. 正式版新 UI（v2，src/main）：5 Tab/管控中心/登录+服务器设置/真实接线/示例空态
 *   P. release 正式版构建：测试签名(.signing,gitignore)/四变体/deliverables
 *   Q. APP 1.1（T52a）：版本 API/升级弹窗/FileProvider、告警中心/通知权限/免打扰、usr 事件订阅
 *   K. XML 良构性（简易解析，无第三方依赖）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const APP = path.join(ROOT, 'android-app');
const A = (rel) => path.join(APP, rel);

const results = [];
let pass = 0;
let fail = 0;
let warn = 0;

function ok(name, detail = '') {
  pass += 1;
  results.push({ level: 'PASS', name, detail });
}
function bad(name, detail = '') {
  fail += 1;
  results.push({ level: 'FAIL', name, detail });
}
function warning(name, detail = '') {
  warn += 1;
  results.push({ level: 'WARN', name, detail });
}
function check(name, condition, detail = '') {
  if (condition) ok(name, detail);
  else bad(name, detail);
}
function must(name, content, regex, detail = '') {
  if (regex.test(content)) ok(name, detail);
  else bad(name, detail || `期望匹配 ${regex}`);
}
function mustNot(name, content, regex, detail = '') {
  if (!regex.test(content)) ok(name, detail);
  else bad(name, detail || `不应匹配 ${regex}`);
}
function read(rel) {
  return fs.readFileSync(A(rel), 'utf8');
}
function exists(rel) {
  return fs.existsSync(A(rel));
}

/** 递归列出 android-app 下的文件（跳过构建产物/IDE 目录）。 */
function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['build', '.gradle', 'captures', '.cxx', '.idea', 'node_modules', 'dist'].includes(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

const JAVA_DIR = path.join(APP, 'app/src/main/java');
const TEST_JAVA_DIR = path.join(APP, 'app/src/test/java');
const allAppFiles = walk(APP);
const allKtFiles = allAppFiles.filter((f) => f.endsWith('.kt'));
// 契约/安全「源码」检查只看 app/src/main（单元测试里会故意出现 kids/+/status 等反例）。
const ktFiles = allKtFiles.filter((f) => path.normalize(f).startsWith(path.normalize(JAVA_DIR)));
const testKtFiles = allKtFiles.filter((f) => path.normalize(f).startsWith(path.normalize(TEST_JAVA_DIR)));
const ktsFiles = allAppFiles.filter((f) => f.endsWith('.kts'));
const resXmlFiles = allAppFiles.filter(
  (f) => f.endsWith('.xml') && path.normalize(f).includes(`${path.sep}res${path.sep}`),
);
const rel = (abs) => path.relative(ROOT, abs);

/** 简易 XML 良构性检查（标签配对；忽略注释/声明/CDATA；属性值允许 > 字符）。 */
function xmlBalanced(text) {
  const stripped = text
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\?xml[\s\S]*?\?>/g, '')
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '')
    .replace(/<!DOCTYPE[\s\S]*?>/g, '');
  const stack = [];
  const re = /<(\/?)([A-Za-z_][\w:.-]*)((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)>/g;
  let match;
  while ((match = re.exec(stripped)) !== null) {
    const [, closing, tag, , selfClosing] = match;
    if (selfClosing === '/') continue;
    if (closing === '/') {
      const open = stack.pop();
      if (open !== tag) return { ok: false, reason: `</${tag}> 与 <${open}> 不匹配` };
    } else {
      stack.push(tag);
    }
  }
  return stack.length === 0
    ? { ok: true }
    : { ok: false, reason: `未闭合标签：<${stack[stack.length - 1]}>` };
}

// ---------------------------------------------------------------------------
// A. Gradle 工程骨架 / 版本 / BuildConfig / 依赖
// ---------------------------------------------------------------------------
try {
  const required = [
    'settings.gradle.kts',
    'build.gradle.kts',
    'gradle.properties',
    'gradle/wrapper/gradle-wrapper.properties',
    'app/build.gradle.kts',
    'app/proguard-rules.pro',
    'app/src/main/AndroidManifest.xml',
    'app/src/main/res/xml/network_security_config.xml',
    'app/src/main/res/raw/kids_ca.pem',
    'README.md',
  ];
  const missing = required.filter((f) => !exists(f));
  check(`工程骨架文件齐全（${required.length} 个）`, missing.length === 0, missing.join(', '));

  check(
    '未提交 gradle-wrapper.jar 二进制（由 Android Studio / gradle wrapper 生成）',
    !exists('gradle/wrapper/gradle-wrapper.jar'),
    '若存在该二进制，请删除并在 README 说明生成方式',
  );

  const settings = read('settings.gradle.kts');
  must('settings 包含 :app 模块', settings, /include\(":app"\)/);
  must('settings 声明 google() 仓库', settings, /google\(\)/);

  const rootBuild = read('build.gradle.kts');
  must('AGP 版本 8.5.x', rootBuild, /com\.android\.application"\)\s*version\s*"8\.5\.\d+"/);
  must('Kotlin 版本 2.0.x', rootBuild, /org\.jetbrains\.kotlin\.android"\)\s*version\s*"2\.0\.\d+"/);

  const wrapper = read('gradle/wrapper/gradle-wrapper.properties');
  must('Gradle wrapper 8.7', wrapper, /gradle-8\.7-bin\.zip/);

  const props = read('gradle.properties');
  must('API_HOST 默认占位 example.com', props, /^API_HOST=api\.example\.com$/m);
  must('MQTT_HOST 默认占位 example.com', props, /^MQTT_HOST=mqtt\.example\.com$/m);
  mustNot('gradle.properties 不含密钥/token 项', props, /(API_TOKEN_SECRET|INTERNAL_TOKEN|PG_PASSWORD|DB_APP_PASSWORD)/i);

  const appGradle = read('app/build.gradle.kts');
  must('build.gradle 定义 staging buildType（create("staging")）', appGradle, /create\("staging"\)/);
  must(
    'staging applicationIdSuffix=.staging + versionNameSuffix=-staging',
    appGradle,
    /create\("staging"\)[\s\S]{0,400}applicationIdSuffix = "\.staging"[\s\S]{0,200}versionNameSuffix = "-staging"/,
  );
  must(
    'staging 启用 R8（minifyEnabled + shrinkResources）',
    appGradle,
    /create\("staging"\)[\s\S]{0,700}isMinifyEnabled = true[\s\S]{0,300}isShrinkResources = true/,
  );
  must(
    'staging 复用 debug 签名（仅本地验证）',
    appGradle,
    /create\("staging"\)[\s\S]{0,1100}signingConfig = signingConfigs\.getByName\("debug"\)/,
  );
  must('staging 注释声明不可对外分发', appGradle, /不可对外分发/);
  must('compileSdk = 34', appGradle, /compileSdk\s*=\s*34/);
  must('targetSdk = 34', appGradle, /targetSdk\s*=\s*34/);
  must('minSdk = 24', appGradle, /minSdk\s*=\s*24/);
  must('Java 17 编译目标', appGradle, /sourceCompatibility\s*=\s*JavaVersion\.VERSION_17/);
  must('buildConfig = true', appGradle, /buildConfig\s*=\s*true/);
  must('viewBinding = true', appGradle, /viewBinding\s*=\s*true/);
  must(
    'API_HOST 来自 gradle.properties（providers.gradleProperty）',
    appGradle,
    /providers\.gradleProperty\("API_HOST"\)/,
  );
  must(
    'MQTT_HOST 来自 gradle.properties（providers.gradleProperty）',
    appGradle,
    /providers\.gradleProperty\("MQTT_HOST"\)/,
  );
  must('BuildConfig.API_HOST 注入', appGradle, /buildConfigField\("String",\s*"API_HOST"/);
  must('BuildConfig.MQTT_HOST 注入', appGradle, /buildConfigField\("String",\s*"MQTT_HOST"/);
  must('MQTT 端口固定 8883（契约 §9）', appGradle, /val mqttPort\s*=\s*8883/);
  must('BuildConfig.MQTT_PORT 注入', appGradle, /buildConfigField\("int",\s*"MQTT_PORT"/);
  must('broker URL = ssl://{MQTT_HOST}:{port}', appGradle, /ssl:\/\/\$mqttHost:\$mqttPort/);
  must('release 构建拒绝 example.com 占位域名（fail-closed）', appGradle, /GradleException\(message\)/);
  must('release 开启 R8/混淆', appGradle, /isMinifyEnabled\s*=\s*true/);

  const dependencies = [
    ['Paho MQTT v3 客户端', /org\.eclipse\.paho:org\.eclipse\.paho\.client\.mqttv3:1\.2\.5/],
    ['OkHttp', /com\.squareup\.okhttp3:okhttp:4\.12\.0/],
    ['kotlinx-coroutines-android', /kotlinx-coroutines-android:1\.8\.1/],
    ['androidx.security:security-crypto', /androidx\.security:security-crypto:/],
    ['lifecycle-viewmodel-ktx', /lifecycle-viewmodel-ktx:/],
    ['Material Components', /com\.google\.android\.material:material:/],
    ['RecyclerView', /androidx\.recyclerview:recyclerview:/],
  ];
  const missingDeps = dependencies.filter(([, re]) => !re.test(appGradle)).map(([n]) => n);
  check(`依赖齐全（${dependencies.length} 项）`, missingDeps.length === 0, missingDeps.join(', '));

  const proguard = read('app/proguard-rules.pro');
  must('ProGuard 保留 Paho 类（release 防反射失败）', proguard, /-keep class org\.eclipse\.paho\.client\.mqttv3\.\*\*/);
} catch (e) {
  bad('A. Gradle 工程检查', String(e.message || e));
}

// ---------------------------------------------------------------------------
// B. AndroidManifest：最小权限 / 明文禁用 / 组件 exported / 前台服务
// ---------------------------------------------------------------------------
try {
  const manifest = read('app/src/main/AndroidManifest.xml');
  const xml = xmlBalanced(manifest);
  check('AndroidManifest.xml 标签良构', xml.ok, xml.reason || '');

  must('usesCleartextTraffic=false', manifest, /android:usesCleartextTraffic="false"/);
  must(
    'networkSecurityConfig 指向 @xml/network_security_config',
    manifest,
    /android:networkSecurityConfig="@xml\/network_security_config"/,
  );
  must('allowBackup=false（凭据不被系统备份带出）', manifest, /android:allowBackup="false"/);
  mustNot('未开启 android:debuggable', manifest, /android:debuggable="true"/);
  mustNot('未设置 usesCleartextTraffic=true', manifest, /android:usesCleartextTraffic="true"/);

  const perms = [...manifest.matchAll(/<uses-permission[^>]*android:name="([^"]+)"/g)]
    .map((m) => m[1])
    .sort();
  const expectedPerms = [
    'android.permission.ACCESS_NETWORK_STATE',
    'android.permission.FOREGROUND_SERVICE',
    'android.permission.FOREGROUND_SERVICE_DATA_SYNC',
    'android.permission.INTERNET',
    'android.permission.POST_NOTIFICATIONS',
    'android.permission.REQUEST_INSTALL_PACKAGES',
  ].sort();
  check(
    '权限为最小集（INTERNET/ACCESS_NETWORK_STATE/FGS/FGS_DATA_SYNC/POST_NOTIFICATIONS/REQUEST_INSTALL_PACKAGES）',
    JSON.stringify(perms) === JSON.stringify(expectedPerms),
    perms.join(', '),
  );
  const dangerous = [
    'CAMERA',
    'RECORD_AUDIO',
    'ACCESS_FINE_LOCATION',
    'ACCESS_COARSE_LOCATION',
    'ACCESS_BACKGROUND_LOCATION',
    'READ_SMS',
    'SEND_SMS',
    'RECEIVE_SMS',
    'READ_PHONE_STATE',
    'READ_CONTACTS',
    'READ_EXTERNAL_STORAGE',
    'WRITE_EXTERNAL_STORAGE',
    'MANAGE_EXTERNAL_STORAGE',
    'QUERY_ALL_PACKAGES',
    'SYSTEM_ALERT_WINDOW',
  ];
  const dangerousFound = perms.filter((p) => dangerous.some((d) => p.endsWith(d)));
  check('未申请危险/敏感权限', dangerousFound.length === 0, dangerousFound.join(', '));

  const components = [...manifest.matchAll(/<(activity|service|receiver|provider)\b([^>]*)>/g)].map(
    (m) => ({ tag: m[1], attrs: m[2] }),
  );
  const withoutExported = components.filter((c) => !/android:exported=/.test(c.attrs));
  check(
    '所有组件显式声明 android:exported',
    components.length > 0 && withoutExported.length === 0,
    withoutExported.map((c) => c.tag).join(', '),
  );
  const exported = components.filter((c) => /android:exported="true"/.test(c.attrs));
  check(
    '唯一导出组件 = 主界面 Launcher Activity（MainActivity）',
    exported.length === 1 && /MainActivity/.test(exported[0].attrs),
    String(exported.length),
  );
  const serviceTag = components.find((c) => /MqttForegroundService/.test(c.attrs));
  check(
    'MQTT 前台服务：exported=false + foregroundServiceType=dataSync',
    !!serviceTag && /android:exported="false"/.test(serviceTag.attrs) && /foregroundServiceType="dataSync"/.test(serviceTag.attrs),
  );

  // Manifest 中 explicit activity/service 类名必须有对应源码。
  const componentNames = [...manifest.matchAll(/android:name="\.((?:ui|mqtt)\.[A-Za-z0-9_]+)"/g)].map((m) => m[1]);
  const missingClasses = componentNames.filter((name) => {
    const file = path.join(JAVA_DIR, 'com/kidscloud/app', `${name.replaceAll('.', '/')}.kt`);
    return !fs.existsSync(file);
  });
  check('Manifest 声明的 Activity/Service 均有对应 Kotlin 文件', componentNames.length > 0 && missingClasses.length === 0, missingClasses.join(', '));
} catch (e) {
  bad('B. Manifest 检查', String(e.message || e));
}

// ---------------------------------------------------------------------------
// C. network_security_config：base 只信系统+内置 CA；debug 允许用户 CA；禁止全信任
// ---------------------------------------------------------------------------
try {
  const nscRaw = read('app/src/main/res/xml/network_security_config.xml');
  const xml = xmlBalanced(nscRaw);
  check('network_security_config.xml 标签良构', xml.ok, xml.reason || '');

  // 注释里允许出现「禁止 cleartextTrafficPermitted="true"」这类说明；只检查生效配置。
  const nsc = nscRaw.replace(/<!--[\s\S]*?-->/g, '');
  mustNot('不存在 cleartextTrafficPermitted="true"（生效配置）', nsc, /cleartextTrafficPermitted="true"/);
  mustNot('不存在信任所有证书（certificates src="all"）', nsc, /certificates\s+src="all"/);

  const baseMatch = nsc.match(/<base-config[\s\S]*?<\/base-config>/);
  const base = baseMatch ? baseMatch[0] : '';
  check('存在 base-config', base.length > 0);
  must('base-config 禁止明文（cleartextTrafficPermitted=false）', base, /cleartextTrafficPermitted="false"/);
  must('base-config 信任系统 CA', base, /<certificates\s+src="system"\s*\/>/);
  must('base-config 信任内置 CA @raw/kids_ca', base, /<certificates\s+src="@raw\/kids_ca"\s*\/>/);
  mustNot('release 的 base-config 不信任用户 CA（user）', base, /src="user"/);

  const debugMatch = nsc.match(/<debug-overrides[\s\S]*?<\/debug-overrides>/);
  const debug = debugMatch ? debugMatch[0] : '';
  check('存在 debug-overrides', debug.length > 0);
  must('debug-overrides 允许用户 CA（仅 debug 抓包联调）', debug, /<certificates\s+src="user"\s*\/>/);
  must('debug-overrides 同时信任系统 CA', debug, /<certificates\s+src="system"\s*\/>/);
} catch (e) {
  bad('C. network_security_config 检查', String(e.message || e));
}

// ---------------------------------------------------------------------------
// D. 内置 CA 占位与 git 白名单
// ---------------------------------------------------------------------------
try {
  const ca = read('app/src/main/res/raw/kids_ca.pem');
  check(
    '内置 CA 是占位文件（不含 BEGIN CERTIFICATE，含 PLACEHOLDER 警示）',
    /PLACEHOLDER/.test(ca) && !/BEGIN CERTIFICATE/.test(ca),
    '构建前必须替换为 CA 链（根+中间）',
  );
  check('CA 占位说明包含 export-ca-chain.sh 替换步骤', /export-ca-chain\.sh/.test(ca));
  const appGitignore = read('.gitignore');
  check(
    'android-app/.gitignore 白名单纳入内置 CA（仓库根忽略 *.pem）',
    /!.*kids_ca\.pem/.test(appGitignore),
  );
} catch (e) {
  bad('D. 内置 CA 检查', String(e.message || e));
}

// ---------------------------------------------------------------------------
// E. MQTT 契约（MqttManager / TopicBuilder / ResultMatcher）
// ---------------------------------------------------------------------------
try {
  const topicBuilder = read('app/src/main/java/com/kidscloud/app/mqtt/TopicBuilder.kt');
  must('TopicBuilder 主题根定义 kids', topicBuilder, /ROOT: String = "kids"/);
  must('status 后缀 = status', topicBuilder, /SUFFIX_STATUS = "status"/);
  must('cmd 后缀 = cmd', topicBuilder, /SUFFIX_CMD = "cmd"/);
  must('cmd/result 后缀 = cmd/result', topicBuilder, /SUFFIX_RESULT = "cmd\/result"/);
  ['cmdTopic', 'resultTopic', 'statusTopic', 'subscribedTopics'].forEach((fn) => {
    must(`TopicBuilder 提供 ${fn}()`, topicBuilder, new RegExp(`fun ${fn}\\(`));
  });
  must('主题由 root/deviceId/suffix 唯一拼接', topicBuilder, /"\$ROOT\/\$deviceId\/\$suffix"/);
  must('device_id 严格正则（契约 §0：3–64 位）', topicBuilder, /\{3,64\}/);
  must('解析端拒绝通配符主题', topicBuilder, /indexOf\('\+'\)/);
  must('解析端拒绝通配符主题（#）', topicBuilder, /indexOf\('#'\)/);

  // kids/ 主题字面量只允许出现在 TopicBuilder（其他模块必须调用它，杜绝手写通配符）。
  const topicLiteralOutside = ktFiles
    .filter((f) => !f.endsWith('TopicBuilder.kt') && /["']kids\//.test(fs.readFileSync(f, 'utf8')))
    .map(rel);
  check('kids/ 主题字面量只出现在 TopicBuilder', topicLiteralOutside.length === 0, topicLiteralOutside.join(', '));

  const wildcardTopicStrings = ktFiles.filter((f) => /["'][^"']*kids\/[^"']*[+#]/.test(fs.readFileSync(f, 'utf8'))).map(rel);
  check('Kotlin 源码不含含 +/# 的 kids 主题字符串', wildcardTopicStrings.length === 0, wildcardTopicStrings.join(', '));

  const sharedOrSys = ktFiles.filter((f) => /["'][^"']*\$(share|SYS)/.test(fs.readFileSync(f, 'utf8'))).map(rel);
  check('Kotlin 源码不含 $share/$SYS 主题（契约 §3.1 禁止）', sharedOrSys.length === 0, sharedOrSys.join(', '));

  const mqtt = read('app/src/main/java/com/kidscloud/app/mqtt/MqttManager.kt');
  must('broker 使用 BuildConfig.MQTT_BROKER_URL（ssl://）', mqtt, /BuildConfig\.MQTT_BROKER_URL/);
  must('MQTT 端口来自 BuildConfig.MQTT_PORT（8883）', mqtt, /BuildConfig\.MQTT_PORT/);
  must('username 前缀 usr:', mqtt, /USERNAME_PREFIX = "usr:"/);
  must('clientid 前缀 app:', mqtt, /CLIENT_ID_PREFIX = "app:"/);
  must('clientid = app:{user}:{随机}', mqtt, /CLIENT_ID_PREFIX \+ user \+ ":" \+ randomClientSuffix\(\)/);
  must('keepalive = 45s（契约 §2.1：30–60s）', mqtt, /KEEP_ALIVE_SECONDS\s*=\s*45/);
  must('cleanSession = true（契约 §2.1）', mqtt, /isCleanSession\s*=\s*true/);
  must('禁用 Paho 自动重连（自建退避）', mqtt, /isAutomaticReconnect\s*=\s*false/);
  mustNot('未启用 Paho 自动重连', mqtt, /isAutomaticReconnect\s*=\s*true/);
  must('订阅精确主题（TopicBuilder.subscribedTopics）', mqtt, /TopicBuilder\.subscribedTopics/);
  mustNot('无订阅字符串字面量主题（防手写通配符）', mqtt, /\.subscribe\(\s*"/);
  must('发布 cmd 使用 TopicBuilder.cmdTopic', mqtt, /TopicBuilder\.cmdTopic/);
  must('发布 QoS1', mqtt, /qos\s*=\s*1/);
  must('发布 retain=false（契约 §3.1）', mqtt, /isRetained\s*=\s*false/);
  must('处理连接断开回调 connectionLost', mqtt, /override fun connectionLost/);
  must('retained status 解析 online 字段', mqtt, /optBoolean\("online"/);
  must('LWT/离线语义处理', mqtt, /LWT/);
  must('指数退避基数 1s 上限 60s', mqtt, /BACKOFF_BASE_MS\s*=\s*1_000L/);
  must('退避上限 60s', mqtt, /BACKOFF_MAX_MS\s*=\s*60_000L/);
  must('退避带抖动（Random）', mqtt, /Random\.nextDouble\(\)/);
  must('退避等待可被网络恢复打断（withTimeoutOrNull）', mqtt, /withTimeoutOrNull\(delayMs\)/);
  must('stop() 断开并清理连接', mqtt, /fun stop\(\)/);
  must('断开连接使用 disconnectForcibly', mqtt, /disconnectForcibly\(/);
  must('结果配对超时 = 8s（≈ttl/3）', mqtt, /COMMAND_TIMEOUT_MS = ResultMatcher\.DEFAULT_TIMEOUT_MS/);
  must('指令 payload 上限 4096 字节由 CommandBuilder 保证', mqtt, /toPayloadBytes\(\)/);

  const resultMatcher = read('app/src/main/java/com/kidscloud/app/mqtt/ResultMatcher.kt');
  must('ResultMatcher 按 id 建立 pending 表', resultMatcher, /LinkedHashMap<String, Pending>/);
  must('ResultMatcher 含超时（timeoutMs/withTimeoutOrNull）', resultMatcher, /withTimeoutOrNull\(timeoutMs\)/);
  must('ResultMatcher 默认超时 8s', resultMatcher, /DEFAULT_TIMEOUT_MS: Long = 8_000L/);
  must('ResultMatcher 按 id 配对 complete()', resultMatcher, /fun complete\(result: CommandResult\)/);
  must('ResultMatcher 校验 device_id 防跨设备误配', resultMatcher, /entry\.deviceId != result\.deviceId/);

  const commandResult = read('app/src/main/java/com/kidscloud/app/command/CommandResult.kt');
  ['CODE_OK = 0', 'CODE_INVALID_PAYLOAD = 1001', 'CODE_UNSUPPORTED_ACTION = 1002', 'CODE_EXPIRED = 1003', 'CODE_BUSY = 1004', 'CODE_INTERNAL_ERROR = 1005', 'CODE_PERMISSION_DENIED = 1006'].forEach(
    (token) => must(`回执码映射包含 ${token}`, commandResult, new RegExp(token.replace('.', '\\.'))),
  );

  const commandBuilder = read('app/src/main/java/com/kidscloud/app/command/CommandBuilder.kt');
  must('cmd payload 含 v', commandBuilder, /put\("v", CommandBuilder\.PAYLOAD_VERSION\)/);
  must('cmd payload 含 id', commandBuilder, /put\("id", id\)/);
  must('cmd payload 含 ts（Unix 秒）', commandBuilder, /put\("ts", timestampSeconds\)/);
  must('cmd payload 含 action', commandBuilder, /put\("action", action\)/);
  must('cmd payload 含 params', commandBuilder, /put\("params", params\)/);
  must('cmd payload 含 ttl', commandBuilder, /put\("ttl", ttlSeconds\)/);
  must('payload 上限 4096 字节（契约 §3.1）', commandBuilder, /MAX_PAYLOAD_BYTES: Int = 4096/);
  must('command id 16 hex 随机生成', commandBuilder, /fun newCommandId\(\)/);

  const service = read('app/src/main/java/com/kidscloud/app/mqtt/MqttForegroundService.kt');
  must('前台服务创建 notification channel（Android 8+）', service, /NotificationChannel\(/);
  must('前台服务在 onDestroy 断开 MQTT', service, /MqttManager\.stop\(\)/);
  must('前台服务不通过 Intent 传凭据（从 TokenStore 读取）', service, /TokenStore\.get\(this\)/);
  mustNot('服务 Intent 不携带 password/token extra', service, /putExtra\([^)]*(password|token)/i);
} catch (e) {
  bad('E. MQTT 契约检查', String(e.message || e));
}

// ---------------------------------------------------------------------------
// E2. TLS：内置 CA 链 + 主机名校验，禁止信任所有
// ---------------------------------------------------------------------------
try {
  const mqtt = read('app/src/main/java/com/kidscloud/app/mqtt/MqttManager.kt');
  must('TLS 使用 CertificateFactory 解析内置 CA', mqtt, /CertificateFactory\.getInstance\("X\.509"\)/);
  must('TLS 使用 KeyStore 装载 CA', mqtt, /KeyStore\.getInstance\(/);
  must('TLS 使用 TrustManagerFactory', mqtt, /TrustManagerFactory\.getInstance\(/);
  must('TLS 使用 SSLContext', mqtt, /SSLContext\.getInstance\("TLS"\)/);
  must('TLS 使用 SSLSocketFactory', mqtt, /SSLSocketFactory/);
  must('强制主机名校验 endpointIdentificationAlgorithm=HTTPS', mqtt, /endpointIdentificationAlgorithm\s*=\s*"HTTPS"/);
  must('仅允许 TLSv1.2', mqtt, /"TLSv1\.2"/);
  must('仅允许 TLSv1.3', mqtt, /"TLSv1\.3"/);
  must('CA 占位文件 fail-closed（PLACEHOLDER 拒绝连接）', mqtt, /contains\("PLACEHOLDER"\)/);
  mustNot('不存在信任所有证书的 HostnameVerifier', mqtt, /HostnameVerifier/);
  mustNot('不存在 ALLOW_ALL_HOSTNAME_VERIFIER', mqtt, /ALLOW_ALL_HOSTNAME_VERIFIER/);
  mustNot('不存在空实现的 checkServerTrusted', mqtt, /checkServerTrusted\s*\([^)]*\)\s*\{\s*\}/);
} catch (e) {
  bad('E2. TLS 检查', String(e.message || e));
}

// ---------------------------------------------------------------------------
// E3. 控制动作/参数 schema（与 router-agent validate.sh / lib.sh 对齐）
//     路由器侧为准：quiz.enable/disable 无参；quiz.unlock/extend minutes 1..240；
//     net.block 无参（断网语义）；net.allow minutes 可选（缺省=不限时）；
//     net.whitelist.set cidr（IP/CIDR，不支持域名，每次替换整条）。
// ---------------------------------------------------------------------------
try {
  const catalog = read('app/src/main/java/com/kidscloud/app/command/CommandCatalog.kt');
  must(
    'ParamKind 定义 NONE/MINUTES/OPTIONAL_MINUTES/CIDR',
    catalog,
    /enum class ParamKind\s*\{[\s\S]*?NONE[\s\S]*?MINUTES[\s\S]*?OPTIONAL_MINUTES[\s\S]*?CIDR[\s\S]*?\}/,
  );
  mustNot('已移除 DOMAIN/DOMAINS 参数类型', catalog, /DOMAIN/);
  mustNot('动作参数不再使用 domain/domains 字段', catalog, /put\("domains?"/);

  const expectedActions = [
    'quiz.enable',
    'quiz.disable',
    'quiz.unlock',
    'quiz.extend',
    'net.block',
    'net.allow',
    'net.whitelist.set',
  ];
  const missingActions = expectedActions.filter(
    (action) => !new RegExp(`ActionSpec\\(\\s*"${action.replace(/\./g, '\\.')}"`).test(catalog),
  );
  check(
    '动作清单 7 项与 router-agent KIDS_KNOWN_ACTIONS 一致',
    missingActions.length === 0,
    missingActions.join(', '),
  );

  must('quiz.unlock = MINUTES 参数', catalog, /ActionSpec\(\s*"quiz\.unlock",\s*"[^"]*",\s*ParamKind\.MINUTES/);
  must('quiz.extend = MINUTES 参数', catalog, /ActionSpec\(\s*"quiz\.extend",\s*"[^"]*",\s*ParamKind\.MINUTES/);
  must('net.block = NONE（无参数，语义=断网）', catalog, /ActionSpec\(\s*"net\.block",\s*"[^"]*",\s*ParamKind\.NONE/);
  must(
    'net.allow = OPTIONAL_MINUTES（留空=不限时）',
    catalog,
    /ActionSpec\(\s*"net\.allow",\s*"[^"]*",\s*ParamKind\.OPTIONAL_MINUTES/,
  );
  must(
    'net.whitelist.set = CIDR（nftables 不支持域名）',
    catalog,
    /ActionSpec\(\s*"net\.whitelist\.set",\s*"[^"]*",\s*ParamKind\.CIDR/,
  );
  must('whitelist 参数 key = cidr', catalog, /put\("cidr"/);
  must(
    'net.allow 留空/0 → 省略 minutes（不限时）',
    catalog,
    /OPTIONAL_MINUTES\s*->\s*\{[\s\S]*?isEmpty\(\)\s*\|\|\s*trimmed == "0"[\s\S]*?JSONObject\(\)/,
  );
  must('minutes 范围 1–240（router MAX_UNLOCK_MINUTES 默认 240）', catalog, /MIN_MINUTES = 1[\s\S]*?MAX_MINUTES = 240/);

  const validators = read('app/src/main/java/com/kidscloud/app/util/Validators.kt');
  must('Validators.isValidCidr 存在（纯函数）', validators, /fun isValidCidr\(value: String\): Boolean/);
  must(
    'CIDR 校验 IPv4 前缀 ≤32 / IPv6 ≤128（对齐 valid_cidr）',
    validators,
    /maxPrefix = if \(host\.contains\(':'\)\) 128 else 32/,
  );
  must('CIDR 长度上限 64（对齐 valid_cidr）', validators, /value\.length !in 1\.\.MAX_CIDR_LENGTH/);
  mustNot('不再提供域名校验（net.block/allow 不用域名）', validators, /isValidDomain|DOMAIN_REGEX/);

  const control = read('app/src/main/java/com/kidscloud/app/ui/ControlActivity.kt');
  must('控制页按 ParamKind 渲染参数（含 OPTIONAL_MINUTES）', control, /ParamKind\.OPTIONAL_MINUTES/);
  must('无参数动作禁用参数输入框（ParamKind.NONE）', control, /ParamKind\.NONE/);

  const readme = read('README.md');
  check(
    'README 动作清单注明与 router-agent validate.sh 对齐',
    /router-agent[\s\S]{0,200}validate\.sh|validate\.sh[\s\S]{0,200}router-agent/.test(readme),
  );
  must('README 动作表含 net.whitelist.set 的 cidr 参数', readme, /net\.whitelist\.set[\s\S]{0,200}cidr/);
  mustNot('README 不再把 net.block 描述为“域名参数/封禁域名”', readme, /net\.block[^\n]{0,20}（域名参数）|net\.block[^\n]{0,16}封禁域名/);
} catch (e) {
  bad('E3. 控制动作/参数 schema 对齐检查', String(e.message || e));
}

// ---------------------------------------------------------------------------
// F. HTTP API 契约（契约 §6.2）
// ---------------------------------------------------------------------------
try {
  const api = read('app/src/main/java/com/kidscloud/app/net/ApiClient.kt');
  must('P1 路径 /api/auth/login', api, /"\/api\/auth\/login"/);
  must('P1 方法 POST', api, /"POST",\s*"\/api\/auth\/login"/);
  must('P4 路径 /api/devices', api, /"\/api\/devices"/);
  must('P4 方法 GET', api, /"GET",\s*"\/api\/devices"/);
  must('P5 路径 /api/bind', api, /"\/api\/bind"/);
  must('P5 方法 POST', api, /"POST",\s*"\/api\/bind"/);
  must('P6 路径 /api/unbind', api, /"\/api\/unbind"/);
  must('P6 方法 POST', api, /"POST",\s*"\/api\/unbind"/);
  must('Bearer JWT 鉴权头', api, /"Authorization",\s*"Bearer \$\{requireToken\(\)\}"/);
  ['status == 400', 'status == 401', 'status == 403', 'status == 409', 'status == 429'].forEach((token) => {
    must(`错误映射包含 ${token}`, api, new RegExp(token.replace(/\s+/g, '\\s+')));
  });
  ['invalid_credentials', 'locked', 'invalid_bind_code', 'forbidden', 'already_bound'].forEach((code) => {
    must(`错误码映射包含 ${code}`, api, new RegExp(`"${code}"`));
  });
  must('429 解析 Retry-After', api, /Retry-After/);
  must('解析契约错误体 {error,message,request_id}', api, /optString\("error"\)/);
  must('区分 TLS 证书错误', api, /SSLPeerUnverifiedException/);
  must('区分超时错误', api, /SocketTimeoutException/);
  must('baseUrl 来自 BuildConfig.API_BASE_URL', api, /BuildConfig\.API_BASE_URL/);
  mustNot('未添加 OkHttp LoggingInterceptor（防 JWT 进日志）', api, /LoggingInterceptor/);
} catch (e) {
  bad('F. HTTP API 契约检查', String(e.message || e));
}

// ---------------------------------------------------------------------------
// G. 凭据存储 / 字段校验 / 日志脱敏
// ---------------------------------------------------------------------------
try {
  const tokenStore = read('app/src/main/java/com/kidscloud/app/auth/TokenStore.kt');
  must('凭据使用 EncryptedSharedPreferences', tokenStore, /EncryptedSharedPreferences\.create\(/);
  must('MasterKey 由 Android Keystore 保护', tokenStore, /MasterKey\.Builder\(/);
  must('提供 clear() 清空凭据', tokenStore, /fun clear\(\)/);
  must('保存 JWT', tokenStore, /putString\(KEY_TOKEN/);
  must('保存 MQTT 密码（契约 §9：登录密码）', tokenStore, /putString\(KEY_MQTT_PASSWORD/);
  mustNot('不使用明文 SharedPreferences（getSharedPreferences）', tokenStore, /getSharedPreferences\(/);
  mustNot('TokenStore 不直接打印日志（使用 Logx 脱敏）', tokenStore, /android\.util\.Log/);

  const validators = read('app/src/main/java/com/kidscloud/app/util/Validators.kt');
  must('user_id/device_id 正则 {3,64}', validators, /\{3,64\}/);
  must('bind_code 6 位数字正则 {6}', validators, /\{6\}/);
  must('action 正则 ≤32 且小写', validators, /\[a-z0-9\._-\]\{0,31\}/);

  const logx = read('app/src/main/java/com/kidscloud/app/util/Logx.kt');
  must('日志脱敏提供 redactSecret', logx, /fun redactSecret\(/);
  must('日志脱敏提供 maskId', logx, /fun maskId\(/);
  const leakyLogs = ktFiles
    .filter((f) => /Log\.[divew]\([^)]*(token|password|secret)/i.test(fs.readFileSync(f, 'utf8')))
    .map(rel);
  check('Kotlin 源码无直接打印 token/密码/密钥的日志', leakyLogs.length === 0, leakyLogs.join(', '));
} catch (e) {
  bad('G. 凭据/校验/脱敏检查', String(e.message || e));
}

// ---------------------------------------------------------------------------
// H. 资源引用完整性 + ViewBinding 字段 ↔ layout id、UI 流程
// ---------------------------------------------------------------------------
try {
  const layoutFiles = allAppFiles.filter((f) => path.normalize(f).includes(`${path.sep}res${path.sep}layout${path.sep}`) && f.endsWith('.xml'));
  const layoutText = layoutFiles.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
  const stringsXml = read('app/src/main/res/values/strings.xml');
  const colorsXml = read('app/src/main/res/values/colors.xml');
  const themesXml = read('app/src/main/res/values/themes.xml');
  const manifestXml = read('app/src/main/AndroidManifest.xml');
  const refSource = [layoutText, manifestXml, read('app/src/main/res/xml/network_security_config.xml')].join('\n');

  const refs = [...refSource.matchAll(/@(string|color|drawable|style|xml|raw)\/([A-Za-z0-9_.]+)/g)].map((m) => ({
    type: m[1],
    name: m[2],
  }));
  const missingRefs = refs.filter((ref) => {
    switch (ref.type) {
      case 'string':
        return !new RegExp(`<string\\s+name="${ref.name}"`).test(stringsXml);
      case 'color':
        return !new RegExp(`<color\\s+name="${ref.name}"`).test(colorsXml);
      case 'style':
        // Material/AppCompat 库内置样式（Widget.*/Theme.*/TextAppearance.*）不在本仓库定义。
        if (/^(Widget|Theme|TextAppearance)\./.test(ref.name)) return false;
        return !new RegExp(`<style\\s+name="${ref.name}"`).test(themesXml);
      case 'drawable':
        return !fs.existsSync(A(`app/src/main/res/drawable/${ref.name}.xml`));
      case 'xml':
        return !fs.existsSync(A(`app/src/main/res/xml/${ref.name}.xml`));
      case 'raw':
        return !fs.existsSync(A(`app/src/main/res/raw/${ref.name}.pem`));
      default:
        return true;
    }
  });
  check(
    `资源引用全部存在（${refs.length} 个 @string/@color/@drawable/@style/@xml/@raw）`,
    refs.length > 0 && missingRefs.length === 0,
    missingRefs.map((r) => `@${r.type}/${r.name}`).join(', '),
  );

  // 代码内 R.string/R.color/R.drawable/R.raw 引用必须存在（无编译器时最容易漏的错）。
  const rawDir = A('app/src/main/res/raw');
  const rawFiles = fs.existsSync(rawDir) ? fs.readdirSync(rawDir) : [];
  const rRefs = [];
  for (const file of ktFiles) {
    const text = fs.readFileSync(file, 'utf8');
    for (const m of text.matchAll(/\bR\.(string|color|drawable|raw|xml)\.([A-Za-z0-9_]+)/g)) {
      rRefs.push({ type: m[1], name: m[2], file: rel(file) });
    }
  }
  const missingR = rRefs.filter((ref) => {
    if (ref.type === 'string') return !new RegExp(`<string\\s+name="${ref.name}"`).test(stringsXml);
    if (ref.type === 'color') return !new RegExp(`<color\\s+name="${ref.name}"`).test(colorsXml);
    if (ref.type === 'drawable') return !fs.existsSync(A(`app/src/main/res/drawable/${ref.name}.xml`));
    if (ref.type === 'raw') return !rawFiles.some((f) => f === ref.name || f.startsWith(`${ref.name}.`));
    if (ref.type === 'xml') return !fs.existsSync(A(`app/src/main/res/xml/${ref.name}.xml`));
    return true;
  });
  check(
    `Kotlin 中 R.string/R.color/R.drawable/R.raw 引用全部存在（${rRefs.length} 个）`,
    rRefs.length > 0 && missingR.length === 0,
    missingR.map((r) => `${r.file}: R.${r.type}.${r.name}`).join(', '),
  );

  // BuildConfig 字段：代码引用的必须在 build.gradle.kts 里定义（或 AGP 内置 DEBUG）。
  const appGradleText = read('app/build.gradle.kts');
  const builtinBuildConfig = new Set(['DEBUG', 'BUILD_TYPE', 'APPLICATION_ID', 'VERSION_CODE', 'VERSION_NAME']);
  const bcRefs = new Set();
  for (const file of ktFiles) {
    const text = fs.readFileSync(file, 'utf8');
    for (const m of text.matchAll(/\bBuildConfig\.([A-Z][A-Z0-9_]+)/g)) bcRefs.add(m[1]);
  }
  const missingBc = [...bcRefs].filter(
    (field) => !builtinBuildConfig.has(field) && !new RegExp(`buildConfigField\\([^)]*"${field}"`).test(appGradleText),
  );
  check(
    `BuildConfig 字段引用均在 app/build.gradle.kts 中定义（${bcRefs.size} 个）`,
    missingBc.length === 0,
    missingBc.join(', '),
  );

  // ViewBinding 字段 ↔ layout id（camelCase -> snake_case）
  const snake = (name) => name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
  const ids = new Set([...layoutText.matchAll(/android:id="@\+id\/([A-Za-z0-9_]+)"/g)].map((m) => m[1]));
  const bindingFields = new Set();
  for (const file of ktFiles.filter((f) => path.normalize(f).includes(`${path.sep}ui${path.sep}`))) {
    const text = fs.readFileSync(file, 'utf8');
    for (const m of text.matchAll(/\bbinding\.([A-Za-z][A-Za-z0-9_]*)/g)) {
      if (m[1] === 'root') continue;
      bindingFields.add(m[1]);
    }
  }
  const unresolved = [...bindingFields].filter((field) => !ids.has(snake(field))).map((field) => `${field}→${snake(field)}`);
  check(
    `ViewBinding 字段均能在 layout 中找到 id（${bindingFields.size} 个）`,
    unresolved.length === 0,
    unresolved.join(', '),
  );

  const requiredUi = [
    'app/src/main/java/com/kidscloud/app/ui/LoginActivity.kt',
    'app/src/main/java/com/kidscloud/app/ui/DeviceListActivity.kt',
    'app/src/main/java/com/kidscloud/app/ui/ControlActivity.kt',
    'app/src/main/java/com/kidscloud/app/ui/DeviceListViewModel.kt',
    'app/src/main/java/com/kidscloud/app/ui/DeviceAdapter.kt',
  ];
  const missingUi = requiredUi.filter((f) => !exists(f));
  check('UI 组件齐全（登录/设备列表/控制/ViewModel/Adapter）', missingUi.length === 0, missingUi.join(', '));

  const login = read('app/src/main/java/com/kidscloud/app/ui/LoginActivity.kt');
  must('登录页调用 P1（repository.login）', login, /repository\.login\(/);
  const listActivity = read('app/src/main/java/com/kidscloud/app/ui/DeviceListActivity.kt');
  must('设备列表页启动 MQTT 前台服务', listActivity, /MqttForegroundService\.start\(/);
  must('设备列表页处理登录态失效（sessionExpired）', listActivity, /sessionExpired/);
  must('设备列表页有绑定入口', listActivity, /bindDevice\(/);
  const viewModel = read('app/src/main/java/com/kidscloud/app/ui/DeviceListViewModel.kt');
  must('ViewModel 调用 P5 绑定', viewModel, /repository\.bindDevice\(/);
  must('ViewModel 调用 P6 解绑', viewModel, /repository\.unbindDevice\(/);
  must('ViewModel 使用协程（viewModelScope）', viewModel, /viewModelScope\.launch/);
  must('ViewModel 同步订阅设备列表（setDevices）', viewModel, /MqttManager\.setDevices\(/);
  const control = read('app/src/main/java/com/kidscloud/app/ui/ControlActivity.kt');
  must('控制页下发指令（executeCommand）', control, /MqttManager\.executeCommand\(/);
  must('控制页显示 id 配对回执', control, /result\.id/);
  must('控制页超时可重试（同一 id）', control, /buttonRetry/);
  must('控制页离线禁用下发', control, /control_offline_disabled/);
  // 纯函数 JVM 单测（可用 Android Studio 运行；本机无 JDK 未执行）。
  const testFiles = fs.existsSync(TEST_JAVA_DIR) ? walk(TEST_JAVA_DIR).filter((f) => f.endsWith('.kt')) : [];
  const testCount = testFiles.reduce(
    (sum, f) => sum + [...fs.readFileSync(f, 'utf8').matchAll(/@Test/g)].length,
    0,
  );
  check(
    '纯函数 JVM 单测存在（TopicBuilder/ResultMatcher/Validators/CommandCatalog/CommandBuilder，@Test 计数充足）',
    testFiles.length >= 5 && testCount >= 40,
    `files=${testFiles.length} tests=${testCount}`,
  );
} catch (e) {
  bad('H. 资源/UI 检查', String(e.message || e));
}

// ---------------------------------------------------------------------------
// I. 全局安全扫描：明文私钥 / JWT / 真实域名 / 明文协议 / 1883
// ---------------------------------------------------------------------------
try {
  const textFiles = allAppFiles.filter((f) => /\.(kt|kts|xml|properties|pro|pem|md)$/.test(f));
  const offenders = [];
  for (const file of textFiles) {
    const text = fs.readFileSync(file, 'utf8');
    const isReadme = /README\.md$/.test(file);
    const add = (reason) => offenders.push(`${rel(file)}: ${reason}`);

    if (/BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY/.test(text)) add('明文私钥');
    if (/\bAKIA[0-9A-Z]{16}\b/.test(text)) add('AWS AccessKey');
    if (/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./.test(text)) add('JWT 字面量');
    if (/["'][0-9a-f]{64}["']/.test(text)) add('64 位 hex 密钥字面量');

    // 真实域名：只允许 example.com 占位；README 允许示例/文档链接。
    if (!isReadme) {
      const domains = [...text.matchAll(/\b(?:api|mqtt|kids)\.[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|cn|net|org|io|dev|app)\b/gi)]
        .map((m) => m[0])
        .filter((d) => !/example\.com$/i.test(d));
      if (domains.length > 0) add(`疑似真实域名 ${[...new Set(domains)].join(',')}`);
    }

    // 明文 MQTT/TCP/WS 协议（必须 ssl://）
    if (!isReadme && /(^|[^a-z])(mqtt|tcp|ws):\/\//i.test(text)) add('明文 MQTT/TCP/WS 协议');
    // 1883 明文端口（代码/配置里禁止；README 允许说明 A4）
    if (!isReadme && /\b1883\b/.test(text)) add('出现明文 MQTT 端口 1883');
    // 非 https 外链（XML 命名空间白名单）
    // 局域网直连模块（T63）按 docs/22 使用原始 Socket 私网 HTTP，限定在 lan/ 包内；其余 Kotlin 禁止 http://。
    const isLanModule = rel(file).includes('/com/kidscloud/app/lan/');
    if (file.endsWith('.kt') && /http:\/\//.test(text) && !isLanModule) add('Kotlin 中出现 http://');
    if (file.endsWith('.xml') && /http:\/\/(?!schemas\.android\.com|www\.w3\.org)/.test(text)) add('XML 中出现非命名空间 http://');
  }
  check('未发现明文私钥/AWS Key/JWT/64 位密钥字面量', !offenders.some((o) => /私钥|AWS|JWT|64 位/.test(o)), offenders.filter((o) => /私钥|AWS|JWT|64 位/.test(o)).join('; '));
  check('未发现真实域名/明文协议/1883/http://（example.com 占位除外）', offenders.length === 0, offenders.join('; '));
} catch (e) {
  bad('I. 全局安全扫描', String(e.message || e));
}

// ---------------------------------------------------------------------------
// J. README 交付项
// ---------------------------------------------------------------------------
try {
  const readme = read('README.md');
  const requiredSections = [
    ['Android Studio 构建步骤', /Android Studio/],
    ['未提交 gradle-wrapper.jar 的说明', /gradle-wrapper\.jar/],
    ['gradle wrapper 生成方式', /gradle wrapper --gradle-version 8\.7/],
    ['API_HOST/MQTT_HOST 构建配置', /MQTT_HOST/],
    ['内置 CA 替换步骤（export-ca-chain.sh）', /export-ca-chain\.sh/],
    ['network_security_config 信任差异（debug/release）', /network_security_config/],
    ['BKS 可选方案（keytool）', /keytool/],
    ['验收清单 A20', /A20/],
    ['未验证项声明', /未验证/],
    ['本地静态检查命令', /tests\/android\/contract-check\.mjs/],
    ['可重复 JVM 单测命令', /bash tests\/android\/run-jvm-tests\.sh/],
    ['JVM 单测已执行证据（41）', /Tests run: 41|41 个/],
    ['可重复 APK 构建命令', /bash tests\/android\/build-apk\.sh/],
    ['APK 构建已执行证据（sha256/badging）', /[0-9a-f]{64}/],
    ['R8/staging 构建验证证据', /assembleStaging|--variant staging/],
    ['demo 演示版构建命令与证据', /--variant demo[\s\S]{0,2000}deliverables\/kidscloud-app-demo\.apk/],
    ['版本矩阵（Gradle/AGP/Kotlin）', /Gradle 8\.7/],
  ];
  const missingSections = requiredSections.filter(([, re]) => !re.test(readme)).map(([name]) => name);
  check(`README 交付项齐全（${requiredSections.length} 项）`, missingSections.length === 0, missingSections.join(', '));
  must('README 记录 AGP 8.5.2', readme, /8\.5\.2/);
  must('README 记录 Kotlin 2.0.21', readme, /2\.0\.21/);
  must('README 记录 minSdk 24 / targetSdk 34', readme, /minSdk[^\n]*24/);
} catch (e) {
  bad('J. README 检查', String(e.message || e));
}

// ---------------------------------------------------------------------------
// K. XML 良构性（全部 res XML + Manifest）
// ---------------------------------------------------------------------------
try {
  const badXml = [];
  for (const file of resXmlFiles) {
    const result = xmlBalanced(fs.readFileSync(file, 'utf8'));
    if (!result.ok) badXml.push(`${rel(file)}: ${result.reason}`);
  }
  const manifestXml = read('app/src/main/AndroidManifest.xml');
  const manifestResult = xmlBalanced(manifestXml);
  if (!manifestResult.ok) badXml.push(`AndroidManifest.xml: ${manifestResult.reason}`);
  check(`XML 全部良构（${resXmlFiles.length} 个 res xml + manifest）`, badXml.length === 0, badXml.join('; '));
} catch (e) {
  bad('K. XML 良构性检查', String(e.message || e));
}

// ---------------------------------------------------------------------------
// L. 便携 JVM 纯逻辑单测基础设施（tests/android/run-jvm-tests.sh）
//    静态校验脚本/桩/运行器；真实执行结果见 README「41/41 通过」证据。
// ---------------------------------------------------------------------------
try {
  const scriptAbs = path.join(ROOT, 'tests', 'android', 'run-jvm-tests.sh');
  check('JVM 单测脚本存在：tests/android/run-jvm-tests.sh', fs.existsSync(scriptAbs));
  if (fs.existsSync(scriptAbs)) {
    const script = fs.readFileSync(scriptAbs, 'utf8');
    check('JVM 单测脚本具备可执行位', (fs.statSync(scriptAbs).mode & 0o111) !== 0);
    must('缓存路径 /tmp/kids-android-jvm-cache 已文档化', script, /\/tmp\/kids-android-jvm-cache/);
    must('缓存回退路径（DSH_HOME/.cache/kids-android-jvm）已文档化', script, /\.cache\/kids-android-jvm/);
    must('支持 KIDS_JVM_CACHE 覆盖缓存目录', script, /KIDS_JVM_CACHE/);
    must(
      '下载失败明确降级（UNVERIFIED + exit 2，不伪造 PASS）',
      script,
      /JVM TESTS: UNVERIFIED[\s\S]{0,200}exit 2/,
    );
    must('固定 UTF-8 locale（非 ASCII 仓库路径运行 JDK 必需）', script, /export LC_ALL=.*C\.utf8/);
    must('使用便携 kotlinc 编译（不依赖 Android Studio/SDK）', script, /kotlinc/);
    must('真实运行 JUnit 运行器并输出 PASS/失败数', script, /jvmtest\.JvmTestRunner/);
    [
      'com.kidscloud.app.util.ValidatorsTest',
      'com.kidscloud.app.mqtt.TopicBuilderTest',
      'com.kidscloud.app.mqtt.ResultMatcherTest',
      'com.kidscloud.app.command.CommandCatalogTest',
      'com.kidscloud.app.command.CommandBuilderTest',
    ].forEach((fqcn) => must('脚本运行 ' + fqcn, script, new RegExp(fqcn.replace(/\./g, '\\.'))));
    must('只编译纯逻辑源文件（Validators → CommandCatalog）', script, /Validators\.kt[\s\S]{0,900}CommandCatalog\.kt/);
    must('明确排除 Android 依赖类（MqttManager 等）', script, /排除[\s\S]{0,160}MqttManager/);
  }

  const stubAbs = path.join(ROOT, 'tests', 'android', 'jvm-stubs', 'org', 'json', 'JSONObject.kt');
  const runnerAbs = path.join(ROOT, 'tests', 'android', 'jvm-runner', 'JvmTestRunner.kt');
  check('测试专用 org.json 桩存在（tests/android/jvm-stubs/）', fs.existsSync(stubAbs));
  check('JUnit 运行器存在（tests/android/jvm-runner/）', fs.existsSync(runnerAbs));
  if (fs.existsSync(stubAbs)) {
    const stub = fs.readFileSync(stubAbs, 'utf8');
    must('org.json 桩对未实现解析 fail-loud（避免桩造成假通过）', stub, /UnsupportedOperationException/);
    must('org.json 桩注明仅测试用途、不进 APK', stub, /仅.*测试|测试专用/);
  }
  if (fs.existsSync(runnerAbs)) {
    const runner = fs.readFileSync(runnerAbs, 'utf8');
    must('运行器使用 JUnit4 JUnitCore', runner, /JUnitCore\(\)\.run/);
    must('运行器失败时非零退出', runner, /exitProcess\(1\)/);
    must('运行器输出 Tests run 统计', runner, /Tests run: \$totalTests, Failures: \$totalFailures/);
  }

  const readme = read('README.md');
  must('README 记录 JVM 单测命令', readme, /bash tests\/android\/run-jvm-tests\.sh/);
  must('README 记录已执行测试数（41/41）', readme, /Tests run: 41|41 个/);
  mustNot('README 不再声明 JVM 单测未执行', readme, /JVM 单测未执行|单测未在本机运行/);
} catch (e) {
  bad('L. JVM 单测基础设施检查', String(e.message || e));
}


// ---------------------------------------------------------------------------
// M. 便携 Android SDK 构建 debug APK 基础设施（tests/android/build-apk.sh）
//    静态校验脚本/产物忽略/README 证据；真实构建结果见 README §7.2。
// ---------------------------------------------------------------------------
try {
  const scriptAbs = path.join(ROOT, 'tests', 'android', 'build-apk.sh');
  check('APK 构建脚本存在：tests/android/build-apk.sh', fs.existsSync(scriptAbs));
  if (fs.existsSync(scriptAbs)) {
    const script = fs.readFileSync(scriptAbs, 'utf8');
    check('APK 构建脚本具备可执行位', (fs.statSync(scriptAbs).mode & 0o111) !== 0);
    must('缓存路径 /tmp/kids-android-build 已文档化', script, /\/tmp\/kids-android-build/);
    must('缓存回退路径（DSH_HOME/.cache/kids-android-build）已文档化', script, /\.cache\/kids-android-build/);
    must('支持 KIDS_APK_CACHE 覆盖缓存目录', script, /KIDS_APK_CACHE/);
    must('复用 JVM 单测缓存的 JDK（KIDS_JVM_CACHE）', script, /KIDS_JVM_CACHE/);
    must(
      '下载/解压受限明确降级（UNVERIFIED + exit 2，不伪造 PASS）',
      script,
      /APK BUILD: UNVERIFIED[\s\S]{0,260}exit 2/,
    );
    must('固定 UTF-8 locale（中文仓库路径运行 JDK 必需）', script, /export LC_ALL=.*C\.utf8/);
    must(
      'Gradle 从 ASCII cwd + -p 工程目录（规避中文 cwd 启动失败）',
      script,
      /cd "\$TMP_DIR" && "\$GRADLE_BIN" -p "\$APP_DIR"/,
    );
    must('使用便携 Gradle 8.7（与 wrapper properties 一致）', script, /gradle-8\.7-bin\.zip/);
    must('使用 cmdline-tools + sdkmanager 准备 SDK', script, /sdkmanager/);
    must('安装 platforms;android-34', script, /platforms;android-34/);
    must('安装 build-tools;34.0.0', script, /build-tools;34\.0\.0/);
    must('安装 platform-tools', script, /"platform-tools"/);
    must('用 aapt2 dump badging 校验 APK', script, /aapt2\)?"? dump badging|BADGING/);
    must(
      '断言 packageName/minSdk/targetSdk',
      script,
      /EXPECTED_PACKAGE[\s\S]{0,500}EXPECTED_MIN_SDK[\s\S]{0,500}EXPECTED_TARGET_SDK/,
    );
    must(
      '断言 android.permission.* 最小集',
      script,
      /EXPECTED_PERMISSIONS[\s\S]{0,800}ACTUAL_ANDROID_PERMISSIONS/,
    );
    must(
      '允许并单独校验 AndroidX 自动生成的 signature 权限',
      script,
      /DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION/,
    );
    must('输出 APK 大小与 SHA256', script, /APK_SHA256=\$\(sha256sum/);
    must('APK 复制到 android-app/dist（不入库）', script, /DIST_APK|dist\/app-debug\.apk/);
    must('构建使用 debug 变体（:app:assembleDebug）', script, /:app:assembleDebug/);
    must('脚本支持 --variant debug|staging', script, /--variant/);
    must('staging 任务为 :app:assembleStaging', script, /:app:assembleStaging/);
    must('staging 默认跳过 lintVital（内存受限，正式 CI 另行全量）', script, /-x lintVitalStaging/);
    must('lintVital 可由 KIDS_STAGING_LINT_VITAL=1 开启', script, /KIDS_STAGING_LINT_VITAL/);
    must(
      'staging 串行构建 + 受限内存 JVM 参数（避免换页假死）',
      script,
      /--max-workers=1[\s\S]{0,400}KIDS_STAGING_JVMARGS/,
    );
    must('staging 校验 R8 mapping 文件存在', script, /R8 mapping 文件缺失/);
    must(
      'staging 校验 dex 中 Paho/Tink 类保留',
      script,
      /MqttAsyncClient;[\s\S]{0,500}Lcom\/google\/crypto\/tink\//,
    );
    must(
      'staging 校验 mapping 中 security-crypto/OkHttp/协程关键类',
      script,
      /EncryptedSharedPreferences ->[\s\S]{0,500}OkHttpClient ->/,
    );
    must('staging 校验 shrinkResources 保留 raw/kids_ca', script, /raw\/kids_ca/);
  }

  const appGitignore = read('.gitignore');
  must('android-app/.gitignore 忽略 dist/（APK 不入库）', appGitignore, /^dist\/$/m);

  const appGradle = read('app/build.gradle.kts');
  must(
    'release 占位域名保护保持开启（未为构建 debug 而关闭）',
    appGradle,
    /GradleException\(message\)/,
  );

  const readme = read('README.md');
  must('README 记录 APK 构建命令', readme, /bash tests\/android\/build-apk\.sh/);
  must(
    'README 记录 APK 构建成功证据（BUILD SUCCESSFUL / APK BUILD: PASS）',
    readme,
    /APK BUILD: PASS|BUILD SUCCESSFUL/,
  );
  must('README 记录 APK SHA256', readme, /[0-9a-f]{64}/);
  must(
    'README 记录 aapt2 badging 摘要（package/minSdk/targetSdk）',
    readme,
    /package: com\.kidscloud\.app\.debug[\s\S]{0,600}sdkVersion[\s\S]{0,120}24/,
  );
  must('README 说明 debug 占位 CA/域名需替换后再真机联调', readme, /占位 CA|替换 CA/);
  must('README 记录 staging/R8 构建命令', readme, /--variant staging/);
  must(
    'README 记录 staging 构建成功证据（sha256 / assembleStaging）',
    readme,
    /80516ce54181f732012ba1a2e7334df48069300245de0971a2361b6c396d73dc|assembleStaging/,
  );
  must('README 记录 R8 mapping 位置/结果', readme, /mapping\/staging|mapping\.txt/);
  must('README 说明 staging 不可对外分发', readme, /不可对外分发/);
  must(
    'README 说明正式发布仍需真实域名/CA + release keystore',
    readme,
    /release keystore|正式签名/,
  );
  mustNot('README 不再声明 APK 实际构建未执行', readme, /APK 实际构建未执行/);
} catch (e) {
  bad('M. APK 构建基础设施检查', String(e.message || e));
}


// ---------------------------------------------------------------------------
// N. 演示版（demo 变体）：跳过登录 + 内置演示数据（不联网）
//    仅静态校验；真实 APK 由 `bash tests/android/build-apk.sh --variant demo` 构建（README §13）。
// ---------------------------------------------------------------------------
try {
  const gradleText = read('app/build.gradle.kts');
  check('build.gradle 定义 demo buildType（create("demo")）', /create\("demo"\)/.test(gradleText));
  must('demo applicationIdSuffix=.demo', gradleText, /create\("demo"\)[\s\S]{0,500}applicationIdSuffix = "\.demo"/);
  must('demo versionNameSuffix=-demo', gradleText, /create\("demo"\)[\s\S]{0,500}versionNameSuffix = "-demo"/);
  must('demo 使用 debug 签名（仅演示，不可分发）', gradleText, /create\("demo"\)[\s\S]{0,1100}signingConfig = signingConfigs\.getByName\("debug"\)/);
  must('demo 注释声明不可对外分发/不可正式使用', gradleText, /不可对外分发|不可正式使用/);
  const demoTrueCount = (gradleText.match(/buildConfigField\("boolean",\s*"DEMO_MODE",\s*"true"\)/g) || []).length;
  const demoFalseCount = (gradleText.match(/buildConfigField\("boolean",\s*"DEMO_MODE",\s*"false"\)/g) || []).length;
  check('DEMO_MODE 仅 demo 变体为 true（true=1, false>=3）', demoTrueCount === 1 && demoFalseCount >= 3, 'true=' + demoTrueCount + ' false=' + demoFalseCount);

  // 演示数据/仓库
  const demoDir = A('app/src/main/java/com/kidscloud/app/demo');
  const demoDataFile = path.join(demoDir, 'DemoData.kt');
  const demoRepoFile = path.join(demoDir, 'DemoRepository.kt');
  check('演示数据文件存在（DemoData.kt / DemoRepository.kt）', fs.existsSync(demoDataFile) && fs.existsSync(demoRepoFile));
  const demoDataText = fs.existsSync(demoDataFile) ? fs.readFileSync(demoDataFile, 'utf8') : '';
  const demoRepoText = fs.existsSync(demoRepoFile) ? fs.readFileSync(demoRepoFile, 'utf8') : '';
  must('演示设备 3 台（KIDS-DEMO01/02/03）', demoDataText, /KIDS-DEMO01[\s\S]{0,4000}KIDS-DEMO02[\s\S]{0,4000}KIDS-DEMO03/);
  must('演示设备含 quiz 模式/在线离线状态', demoDataText, /quizMode[\s\S]{0,800}online/);
  must('演示仓库提供设备列表（listDevices）', demoRepoText, /suspend fun listDevices\(/);
  must('演示仓库本地模拟指令（execute + DemoData.applyCommand）', demoRepoText, /DemoData\.applyCommand\(/);
  mustNot('演示仓库不引用 ApiClient（不联网）', demoRepoText, /ApiClient\s*[.(]/);
  mustNot('演示仓库不引用 TokenStore（不读写凭据）', demoRepoText, /TokenStore\s*[.(]/);
  mustNot('演示仓库不引用 MqttManager/MqttForegroundService（不连 MQTT）', demoRepoText, /MqttManager|MqttForegroundService/);
  const demoAll = demoDataText + String.fromCharCode(10) + demoRepoText;
  mustNot('演示数据/仓库无明文私钥', demoAll, /BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY/);
  mustNot('演示数据/仓库无 JWT 字面量', demoAll, /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./);
  mustNot('演示数据/仓库无真实域名', demoAll, /(?:api|mqtt|kids)\.[a-z0-9-]+(?:\.(?:com|cn|net|org|io|dev|app))\b/i);
  mustNot('演示数据/仓库无 http:// 明文外链', demoAll, /http:\/\//);
  mustNot('演示数据/仓库无 64 位 hex 密钥字面量', demoAll, /["'][0-9a-f]{64}["']/);

  // UI 演示分支（BuildConfig.DEMO_MODE 守卫）
  const loginText = read('app/src/main/java/com/kidscloud/app/ui/LoginActivity.kt');
  const listText = read('app/src/main/java/com/kidscloud/app/ui/DeviceListActivity.kt');
  const vmText = read('app/src/main/java/com/kidscloud/app/ui/DeviceListViewModel.kt');
  const controlText = read('app/src/main/java/com/kidscloud/app/ui/ControlActivity.kt');
  const appText = read('app/src/main/java/com/kidscloud/app/KidsCloudApp.kt');
  must('登录页 DEMO_MODE 直接进入设备列表（不调用登录 API）', loginText, /if \(BuildConfig\.DEMO_MODE\)[\s\S]{0,900}openDeviceList\(\)/);
  must('登录页演示按钮绑定 DemoRepository 重置', loginText, /buttonDemo[\s\S]{0,200}DemoRepository\.reset\(\)/);
  must('设备列表页 DEMO_MODE 隐藏绑定/解绑入口', listText, /if \(BuildConfig\.DEMO_MODE\)[\s\S]{0,400}setupDemoUi\(\)/);
  must('设备列表页演示模式不启动 MQTT 前台服务', listText, /if \(BuildConfig\.DEMO_MODE\) return[\s\S]{0,200}MqttForegroundService\.start/);
  must('ViewModel DEMO_MODE 分支调用 refreshDemo()', vmText, /if \(BuildConfig\.DEMO_MODE\)[\s\S]{0,400}refreshDemo\(\)/);
  must('ViewModel 演示数据来自 DemoRepository.listDevices()', vmText, /DemoRepository\.listDevices\(\)/);
  must('ViewModel 演示模式不触发真实登录/绑定/解绑', vmText, /if \(BuildConfig\.DEMO_MODE\)[\s\S]{0,300}demo_bind_disabled/);
  must('控制页 DEMO_MODE 本地模拟指令（DemoRepository.execute）', controlText, /if \(BuildConfig\.DEMO_MODE\)[\s\S]{0,300}DemoRepository\.execute\(/);
  must('控制页演示模式横幅/状态/历史', controlText, /textDemoBanner[\s\S]{0,300}textDemoHistory/);
  must('Application DEMO_MODE 不初始化 MQTT', appText, /if \(BuildConfig\.DEMO_MODE\)[\s\S]{0,400}MqttManager\.init/);

  // 布局：演示按钮/横幅/状态/历史
  const loginLayout = read('app/src/main/res/layout/activity_login.xml');
  const listLayout = read('app/src/main/res/layout/activity_device_list.xml');
  const controlLayout = read('app/src/main/res/layout/activity_control.xml');
  must('登录页布局含演示按钮 button_demo + 提示 text_demo_hint', loginLayout, /android:id="@\+id\/button_demo"[\s\S]{0,800}android:id="@\+id\/text_demo_hint"|android:id="@\+id\/text_demo_hint"[\s\S]{0,800}android:id="@\+id\/button_demo"/);
  must('登录页演示按钮文案存在（demo_login_action）', loginLayout, /@string\/demo_login_action/);
  must('设备列表布局含演示横幅 text_demo_banner', listLayout, /android:id="@\+id\/text_demo_banner"/);
  must('控制页布局含演示横幅/状态/历史', controlLayout, /android:id="@\+id\/text_demo_banner"[\s\S]{0,1500}android:id="@\+id\/text_demo_state"[\s\S]{0,800}android:id="@\+id\/text_demo_history"/);
  must('演示相关字符串已定义（demo_login_action/demo_mode_banner）', read('app/src/main/res/values/strings.xml'), /<string name="demo_login_action">[\s\S]{0,600}<string name="demo_mode_banner">/);

  // 构建脚本/交付物/文档
  const script = fs.readFileSync(path.join(ROOT, 'tests', 'android', 'build-apk.sh'), 'utf8');
  must('build-apk.sh 支持 --variant demo', script, /--variant demo/);
  must('build-apk.sh demo 使用 :app:assembleDemo', script, /:app:assembleDemo/);
  must('build-apk.sh demo 输出 app-demo.apk', script, /app-demo\.apk/);
  must('build-apk.sh demo 期望 package=com.kidscloud.app.demo', script, /com\.kidscloud\.app\.demo/);
  must('build-apk.sh 复制 demo APK 到 deliverables/kidscloud-app-demo.apk', script, /deliverables\/kidscloud-app-demo\.apk/);
  must('build-apk.sh 输出 DELIVERABLE 路径', script, /DELIVERABLE:/);
  const rootGitignore = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
  must('仓库 .gitignore 忽略 deliverables/（演示产物不入库）', rootGitignore, /^deliverables\/$/m);
  const readme = read('README.md');
  must('README 含「演示版」章节（§13/§14）', readme, /## 13\. (旧版)?演示|## 14\. 新 UI 演示版/);
  must('README 记录 demo 构建命令', readme, /--variant demo/);
  must('README 记录 demo 产物与 deliverables 路径', readme, /deliverables\/kidscloud-app-demo\.apk/);
  must('README 记录 demo SHA256/体积', readme, /3a7af5b5085e791b0e9aa64d41550fb37c22d0ffc906a819db45d83252405ab5|6,255,714|044fca1d3a530fb78c74744c34ffa4419c3561c7d573982b47f1e2ee25c22303/);
  must('README 说明 demo 不可对外分发/不可正式使用', readme, /不可对外分发/);
  must('README 说明演示内容（3 台设备/模拟指令）', readme, /KIDS-DEMO01[\s\S]{0,1200}模拟操作历史|模拟操作历史[\s\S]{0,1200}KIDS-DEMO01/);
  must('README 说明正式版仍需真实域名/CA+正式签名', readme, /真实域名[\s\S]{0,200}(CA|keystore)|release keystore/);
} catch (e) {
  bad('N. 演示版（demo）检查', String(e.message || e));
}


// ---------------------------------------------------------------------------
// O. 正式版新 UI（v2，src/main）：5 Tab + 管控中心 + 登录/服务器设置 + 真实接线 + 示例空态
//    demo 变体仅切数据源（BuildConfig.DEMO_MODE / DemoV2Data.demoSession），不再维护两套 UI。
// ---------------------------------------------------------------------------
try {
  const v2 = A('app/src/main/java/com/kidscloud/app/v2');
  check('正式版新 UI 源集存在（app/src/main/java/.../v2）', fs.existsSync(v2));

  const requiredV2Files = [
    'MainActivity.kt',
    'LoginActivity.kt',
    'ControlPage.kt',
    'HomePage.kt',
    'StatsPage.kt',
    'PlanPage.kt',
    'ProfilePage.kt',
    'DeviceDetailActivity.kt',
    'AppDetailActivity.kt',
    'QuizDashboardActivity.kt',
    'QuizRecordActivity.kt',
    'GuestActivity.kt',
    'DemoV2Data.kt',
    'DemoBaseActivity.kt',
    'V2Ui.kt',
    'V2RealRepository.kt',
    'ServerSettings.kt',
    'widgets/BottomNavView.kt',
    'widgets/LineChartView.kt',
    'widgets/PlanTimelineView.kt',
    'widgets/ProgressView.kt',
  ];
  const missingV2 = requiredV2Files.filter((rel) => !fs.existsSync(path.join(v2, rel)));
  check('正式版新 UI 文件齐全（5 Tab/管控/登录/真实仓库/服务设置/自绘组件）', missingV2.length === 0, missingV2.join(', '));

  const v2Read = (rel) => {
    const file = path.join(v2, rel);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  };

  // 5 Tab（自绘底部导航）
  const navView = v2Read('widgets/BottomNavView.kt');
  must('底部导航 5 Tab：首页/设备/管控/动态/我的', navView, /listOf\("首页", "设备", "管控", "动态", "我的"\)/);
  must('底部导航 Canvas 自绘（onDraw）', navView, /class BottomNavView[\s\S]{0,3000}override fun onDraw\(/);
  must('管控 Tab 有自绘图标（盾牌）', navView, /drawControl\(/);

  // MainActivity：5 Tab + 真实接线
  const mainActivity = v2Read('MainActivity.kt');
  must(
    'MainActivity 3 个 Tab 页面（首页/管控/我的）',
    mainActivity,
    /HomePage\.build[\s\S]{0,200}ControlPage\.build[\s\S]{0,200}ProfilePage\.build/,
  );
  mustNot('统计/计划不再进入底部导航', mainActivity, /StatsPage\.build|PlanPage\.build/);
  must('MainActivity 复用真实 MQTT（MqttForegroundService/MqttManager）', mainActivity, /MqttForegroundService\.start\(this\)[\s\S]{0,2500}MqttManager\.state/);
  must('MainActivity 真实设备列表（V2RealRepository.loadDevices）', mainActivity, /V2RealRepository\.loadDevices\(\)/);
  must('MainActivity 真实指令走 TransportRouter（LAN 优先/云端回退）', mainActivity, /TransportRouter\.execute\(/);
  must('MainActivity 退出登录（V2RealRepository.logout）', mainActivity, /V2RealRepository\.logout\(this\)/);
  must('MainActivity 示例数据可进入/退出（enterDemoFromReal/exitDemoToReal）', mainActivity, /enterDemoFromReal[\s\S]{0,1200}exitDemoToReal/);

  // 管控中心
  const controlPage = v2Read('ControlPage.kt');
  must('管控中心存在（第 2 个 Tab 页面）', controlPage, /object ControlPage/);
  must('管控中心：断网/限时放行/答题开启关闭', controlPage, /"断网"[\s\S]{0,1500}"限时放行"[\s\S]{0,1500}"开启答题"[\s\S]{0,1500}"关闭答题"/);
  must('管控中心：应用与分类入口', controlPage, /"应用与分类"/);
  mustNot('管控中心不再显示时段/访客/答题设置等旧入口', controlPage, /时段计划|网络与访客|答题设置|示例|演示/);
  must('管控中心：真实指令走 host.quickAction（MQTT）', controlPage, /quickAction\(/);

  // 首页设备卡 4 个快捷动作 + 排版
  const homePage = v2Read('HomePage.kt');
  check('首页：家庭状态 + 临时全放行/恢复全部限制/一键全封锁 + 设备卡临时放行/单独封锁/查看详情', ['临时全放行','恢复全部限制','一键全封锁','临时放行','单独封锁','查看详情'].every((x) => homePage.includes('"' + x + '"')) && /host\.tempAllowAllDevices/.test(homePage) && /host\.blockAllDevices/.test(homePage) && /host\.tempAllowDevices/.test(homePage) && /host\.blockDevices/.test(homePage));
  must('首页设备动作 >=48dp 点击区', homePage, /V2\.dp\(ctx, 48f\)/);
  must('首页真实设备卡（RealDevice）与示例设备卡共用', homePage, /realDeviceCard|RealDevice/);

  // 设备详情常驻操作条
  const deviceDetail = v2Read('DeviceDetailActivity.kt');
  must('设备详情底部常驻操作条（bottomBar/actionBar）', deviceDetail, /bottomBar = actionBar\(\)/);
  must('设备详情常驻操作条：断网/放行30分/答题解锁', deviceDetail, /"断网"[\s\S]{0,1200}"放行30分"[\s\S]{0,1200}"答题解锁"/);
  must('设备详情 5 Tab（状态/应用/时段/记录/答题）', deviceDetail, /listOf\("状态", "应用", "时段", "记录", "答题"\)/);
  must('设备详情真实指令走 TransportRouter', deviceDetail, /TransportRouter\.execute\(this@DeviceDetailActivity, deviceId/);

  // 登录 + 服务器设置 + 体验演示
  const loginActivity = v2Read('LoginActivity.kt');
  must('新 UI 登录页（邮箱/账号 + 密码 + 创建账号/忘记密码）', loginActivity, /class LoginActivity[\s\S]{0,5000}欢迎回来[\s\S]{0,1600}邮箱 \/ 账号[\s\S]{0,3000}创建账号[\s\S]{0,600}忘记密码/);
  must('登录页复用真实登录（V2RealRepository.login）', loginActivity, /V2RealRepository\.login\(/);
  must('登录页只保留品牌/邮箱密码/登录/创建账号/忘记密码', loginActivity, /欢迎回来[\s\S]{0,1800}创建账号[\s\S]{0,800}忘记密码/);
  mustNot('登录页不再含服务器/MQTT/演示/LAN 入口', loginActivity, /ServerSettings|MQTT|体验演示|enterDemo|LanController|局域网直连/);
  must('登录错误友好提示（不出现服务器/MQTT 术语）', v2Read('AuthRules.kt'), /invalid_credentials[\s\S]{0,200}邮箱或密码不正确[\s\S]{0,600}网络不稳定/);
  must('登录页品牌/关于 7 连点隐藏入口', loginActivity, /secretTaps >= 7[\s\S]{0,300}DeveloperSettingsActivity/);

  // 服务设置与真实仓库
  const serverSettings = v2Read('ServerSettings.kt');
  must('ServerSettings：API/MQTT 持久化 + 默认 BuildConfig', serverSettings, /object ServerSettings[\s\S]{0,4000}BuildConfig\.API_BASE_URL[\s\S]{0,4000}fun save\(/);
  const realRepo = v2Read('V2RealRepository.kt');
  must('V2RealRepository 复用 DeviceRepository/TokenStore/MqttManager', realRepo, /DeviceRepository[\s\S]{0,2500}TokenStore[\s\S]{0,2500}MqttManager/);
  must('V2RealRepository 退出登录（清凭据/停 MQTT）', realRepo, /fun logout\(context: Context\)[\s\S]{0,600}TokenStore\.get\(context\)\.clear\(\)/);

  // 后端未就绪：真实空态 + 查看示例（明确标注示例数据）
  const v2ui = v2Read('V2Ui.kt');
  must('示例数据横幅（明确标注「示例数据」）', v2ui, /示例数据 · 仅用于预览界面/);
  must('后端未就绪空态 + 「查看示例」按钮', v2ui, /backendEmptyState[\s\S]{0,3000}查看示例/);
  const statsPage = v2Read('StatsPage.kt');
  must('统计页正式版接真实遥测（T52b）', statsPage, /if \(!DemoV2Data\.isDemoMode\) return buildReal\(host\)/);
  const planPage = v2Read('PlanPage.kt');
  must('计划页真实模式空态+查看示例', planPage, /if \(!DemoV2Data\.isDemoMode\)[\s\S]{0,500}realEmptyPage/);
  for (const [name, file, feature] of [
    ['应用详情', 'AppDetailActivity.kt', '应用管控'],
    ['答题看板', 'QuizDashboardActivity.kt', '答题数据'],
    ['网络与访客', 'GuestActivity.kt', '网络与访客'],
  ]) {
    must(name + '页真实模式空态+查看示例（不伪装真实数据）', v2Read(file), /renderDemoOnlyEmpty\(/);
  }

  // demo 变体仅切数据源
  const demoData = v2Read('DemoV2Data.kt');
  must('DemoV2Data 提供 demo 开关（BuildConfig.DEMO_MODE||demoSession）', demoData, /val isDemoMode[\s\S]{0,200}BuildConfig\.DEMO_MODE[\s\S]{0,120}demoSession/);
  must('示例数据：2 个孩子（小明/小红）', demoData, /name = "小明"[\s\S]{0,500}name = "小红"/);
  const demoDeviceIds = demoData.match(/id = "KIDS-DEMO0[0-9]"/g) || [];
  check('示例数据：4 台家庭设备', demoDeviceIds.length === 4, 'devices=' + demoDeviceIds.length);
  const demoAppNames = demoData.match(/name = "(王者荣耀|抖音|快手|微信|未知应用)"/g) || [];
  check('示例数据：5 个应用（王者/抖音/快手/微信/未知）', demoAppNames.length === 5, 'apps=' + demoAppNames.length);
  must('示例数据：答题记录含逐题/访客（STRANGER/GUEST/BLOCKED）', demoData, /QuizQuestion[\s\S]{0,4000}GuestStatus \{ STRANGER, GUEST, FAMILY, BLOCKED \}/);

  // 两套 UI 不分叉：main Manifest 用新的 v2 登录页作为 launcher；旧 UI 仅非主入口兜底
  const mainManifest = read('app/src/main/AndroidManifest.xml');
  must('main Manifest MainActivity 为 launcher（未登录跳登录页）', mainManifest, /android:name="\.v2\.MainActivity"[\s\S]{0,600}android\.intent\.action\.MAIN[\s\S]{0,200}android\.intent\.category\.LAUNCHER/);
must('main Manifest 登录页为内部页（exported=false）', mainManifest, /android:name="\.v2\.LoginActivity"[\s\S]{0,200}android:exported="false"/);
  must('main Manifest 声明 v2 MainActivity 与二级页', mainManifest, /android:name="\.v2\.MainActivity"[\s\S]{0,2500}DeviceDetailActivity[\s\S]{0,2500}GuestActivity/);
  must('main Manifest 旧 LoginActivity 不再作为 launcher（exported=false）', mainManifest, /android:name="\.ui\.LoginActivity"[\s\S]{0,200}android:exported="false"/);
  const demoManifest = fs.readFileSync(A('app/src/demo/AndroidManifest.xml'), 'utf8');
  must('demo Manifest 移除登录页（MainActivity launcher 来自 main，demo 直接进示例数据）', demoManifest, /android:name="\.v2\.LoginActivity"[\s\S]{0,200}tools:node="remove"/);
  

  // 安全：正式版 v2 源码不得包含明文私钥/JWT/明文 http 外链
  const v2Files = walk(v2).filter((file) => file.endsWith('.kt'));
  const v2Text = v2Files.map((file) => fs.readFileSync(file, 'utf8')).join(String.fromCharCode(10));
  mustNot('正式版新 UI 无明文私钥/JWT 字面量', v2Text, /BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./);
  mustNot('正式版新 UI 无 http:// 明文外链', v2Text, /http:\/\//);
} catch (e) {
  bad('O. 正式版新 UI（5 Tab/管控中心/真实接线）检查', String(e.message || e));
}

// ---------------------------------------------------------------------------
// P. release 正式版构建：测试签名（.signing/，gitignore）+ 四变体 + deliverables
// ---------------------------------------------------------------------------
try {
  const appGradle = read('app/build.gradle.kts');
  must('build.gradle 定义 testRelease 签名配置（.signing/test-release.keystore）', appGradle, /signingConfigs[\s\S]{0,400}create\("testRelease"\)[\s\S]{0,400}\.signing\/test-release\.keystore/);
  must('release 仅在本地测试 keystore 存在时签名', appGradle, /val testKeystore = file\("\.\.\/\.signing\/test-release\.keystore"\)[\s\S]{0,500}signingConfig = signingConfigs\.getByName\("testRelease"\)/);
  const appGitignore = read('.gitignore');
  must('android-app/.gitignore 忽略 .signing/（测试签名不入库）', appGitignore, /^\.signing\/$/m);

  const script = fs.readFileSync(path.join(ROOT, 'tests', 'android', 'build-apk.sh'), 'utf8');
  must('build-apk.sh 支持 --variant release（prod 别名）', script, /--variant release[\s\S]{0,400}prod|prod\) VARIANT="release"/);
  must('build-apk.sh release 使用 :app:assembleRelease', script, /:app:assembleRelease/);
  must('build-apk.sh release 复制 deliverables/kidscloud-app-release.apk', script, /deliverables\/kidscloud-app-release\.apk/);
  must('build-apk.sh release 自动生成测试 keystore（keytool）', script, /test-release\.keystore[\s\S]{0,1800}keytool/);
  must('build-apk.sh release 传测试域名（保持占位域名保护开启）', script, /-PAPI_HOST=\$\{KIDS_RELEASE_API_HOST:-api\.release-test\.invalid\}/);
  must('build-apk.sh release 跳过 lintVital（本地内存受限，README 注明）', script, /-x lintVitalRelease/);
  must('build-apk.sh release 做 R8 mapping/类保留校验', script, /mapping\/release\/mapping\.txt/);

  const readme = read('README.md');
  must('README 含「正式版」章节（§15）', readme, /## 15\. 正式版/);
  must('README 记录 release 构建命令与 deliverables', readme, /build-apk\.sh --variant release[\s\S]{0,1500}deliverables\/kidscloud-app-release\.apk/);
  must('README 说明测试 keystore 仅内测、正式发布需替换', readme, /测试 keystore[\s\S]{0,1500}正式发布|正式发布[\s\S]{0,1500}替换/);
  must('README 记录服务器设置/登录/示例数据说明', readme, /服务器设置[\s\S]{0,2000}示例数据/);
  must('README 记录 5 Tab 与管控中心', readme, /5 Tab|五个 Tab/i);
  must('README 记录未验证项（真机登录联调/正式签名/lintVital）', readme, /未验证[\s\S]{0,1200}(真机|lintVital|签名)/);
} catch (e) {
  bad('P. release 正式版构建检查', String(e.message || e));
}


// ---------------------------------------------------------------------------
// Q. APP 1.1（T52a）：版本 API/升级弹窗/安装、告警中心/通知权限/免打扰、usr 事件订阅
// ---------------------------------------------------------------------------
try {
  const v2 = A('app/src/main/java/com/kidscloud/app/v2');
  const v2Read = (rel) => {
    const file = path.join(v2, rel);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  };
  const appGradle = read('app/build.gradle.kts');
  must('版本号升级（versionCode>=3 / versionName 1.x）', appGradle, /versionCode = [3-9][0-9]*[\s\S]{0,120}versionName = "1\.[0-9]+\./);
  must('升级检查仅 release 启用（UPGRADE_ENABLED）', appGradle, /buildConfigField\("boolean", "UPGRADE_ENABLED", "true"\)/);
  const upgradeFalseCount = (appGradle.match(/buildConfigField\("boolean", "UPGRADE_ENABLED", "false"\)/g) || []).length;
  check('debug/staging/demo 升级检查关闭（UPGRADE_ENABLED=false ×3）', upgradeFalseCount === 3, 'count=' + upgradeFalseCount);

  // 版本 API / 升级
  const updateClient = v2Read('AppUpdateClient.kt');
  must('版本 API 客户端（GET /api/app/version?platform=android）', updateClient, /\/api\/app\/version\?platform=android&channel=/);
  const versionParser = v2Read('AppVersionParser.kt');
  must('版本响应字段：version_code/version_name/min_version_code/sha256/force/changelog', versionParser, /version_code[\s\S]{0,400}sha256[\s\S]{0,400}changelog[\s\S]{0,400}force/);
  const versionInfo = v2Read('AppVersionInfo.kt');
  must('升级策略纯函数（强更/可选/忽略/MinVersion）', versionInfo, /object UpgradePolicy[\s\S]{0,600}fun decide\([\s\S]{0,600}FORCE[\s\S]{0,400}OPTIONAL/);
  must('下载校验 sha256（不伪造成功）', versionInfo, /fun downloadValid[\s\S]{0,300}sha256Matches/);
  const upgradeManager = v2Read('UpgradeManager.kt');
  must('升级弹窗：强更/可选 + 下载 + sha256 校验', upgradeManager, /UpgradeAction\.FORCE[\s\S]{0,6000}MessageDigest\.getInstance\("SHA-256"\)/);
  must('FileProvider 安装 intent（ACTION_VIEW + package-archive）', upgradeManager, /FileProvider\.getUriForFile[\s\S]{0,600}application\/vnd\.android\.package-archive/);
  must('未知来源安装引导（MANAGE_UNKNOWN_APP_SOURCES）', upgradeManager, /ACTION_MANAGE_UNKNOWN_APP_SOURCES/);

  const manifest = read('app/src/main/AndroidManifest.xml');
  must('Manifest 声明 REQUEST_INSTALL_PACKAGES（升级安装）', manifest, /android\.permission\.REQUEST_INSTALL_PACKAGES/);
  must('Manifest FileProvider + file_paths', manifest, /FileProvider[\s\S]{0,600}@xml\/file_paths/);
  check('FileProvider paths 资源存在（res/xml/file_paths.xml）', fs.existsSync(A('app/src/main/res/xml/file_paths.xml')));

  // 告警中心 / 通知设置
  must('告警中心页面存在', v2Read('AlertCenterActivity.kt'), /class AlertCenterActivity[\s\S]{0,3000}AlertRules\.FILTERS/);
  must('告警中心：未读/已读/全部已读/空态', v2Read('AlertCenterActivity.kt'), /unreadCount\(\)[\s\S]{0,1500}markAllRead\(\)[\s\S]{0,1500}暂无告警/);
  must('通知设置页存在（免打扰/告警类型/权限）', v2Read('NotificationSettingsActivity.kt'), /class NotificationSettingsActivity[\s\S]{0,4000}免打扰[\s\S]{0,2000}POST_NOTIFICATIONS/);
  must('Manifest 声明告警中心/通知设置 Activity（exported=false）', manifest, /AlertCenterActivity"[\s\S]{0,300}exported="false"[\s\S]{0,300}NotificationSettingsActivity/);
  const mainActivityForNotify = read('app/src/main/java/com/kidscloud/app/v2/MainActivity.kt');
  must('Android 13 通知权限运行时申请（RequestPermission）', mainActivityForNotify, /ActivityResultContracts\.RequestPermission\(\)/);
  must('通知权限申请使用 POST_NOTIFICATIONS', mainActivityForNotify, /POST_NOTIFICATIONS/);
  must('通知渠道：告警 HIGH + 服务 LOW', v2Read('AlertNotifications.kt'), /CHANNEL_ALERTS[\s\S]{0,400}IMPORTANCE_HIGH[\s\S]{0,600}CHANNEL_SERVICE[\s\S]{0,400}IMPORTANCE_LOW/);
  must('免打扰跨零点规则 + 类型订阅（纯逻辑）', v2Read('AlertEvent.kt'), /fun withinDnd\([\s\S]{0,600}fun shouldNotify\(/);
  must('告警去重（eventId / 10 分钟窗口）', v2Read('AlertStore.kt'), /it\.eventId == event\.eventId/);
  must('首页最近动态来自事件记录（AlertStore）', v2Read('HomePage.kt'), /最近动态[\s\S]{0,800}AlertStore\.list/);
  must('我的：添加设备/切换设备/帮助/关于', v2Read('ProfilePage.kt'), /添加设备[\s\S]{0,800}切换设备[\s\S]{0,800}帮助[\s\S]{0,800}关于小树守护/);
  must('我的：账号卡片', v2Read('ProfilePage.kt'), /家长账号/);
  must('通知设置可打开系统通知设置', v2Read('NotificationSettingsActivity.kt'), /ACTION_APP_NOTIFICATION_SETTINGS/);

  // MQTT usr 事件订阅
  const topicBuilder = read('app/src/main/java/com/kidscloud/app/mqtt/TopicBuilder.kt');
  must('TopicBuilder 支持 usr/{uid}/events（仅本人）', topicBuilder, /fun userEventsTopic\(userId: String\)[\s\S]{0,600}USER_ROOT[\s\S]{0,300}events/);
  must('MqttManager 订阅 usr 事件主题（best-effort，不破坏设备连接）', read('app/src/main/java/com/kidscloud/app/mqtt/MqttManager.kt'), /subscribeUserEventsQuietly[\s\S]{0,600}userEventsTopic/);
  must('事件入库 + 通知（AlertParser/AlertStore/AlertNotifications）', read('app/src/main/java/com/kidscloud/app/mqtt/MqttManager.kt'), /handleUserEvent[\s\S]{0,800}AlertStore\.add[\s\S]{0,400}AlertNotifications\.show/);
  check('告警事件解析器存在', fs.existsSync(path.join(v2, 'AlertParser.kt')));
  must('离线事件补齐（GET /api/events?since=）', v2Read('EventSyncClient.kt'), /\/api\/events\?since=/);
  must('本地 last-seen（AlertPrefs.lastEventSinceIso）', v2Read('AlertPrefs.kt'), /fun lastEventSinceIso\([\s\S]{0,300}fun setLastEventSinceIso\(/);

  // JVM 单测与 runner 纳入
  const runner = read('../tests/android/run-jvm-tests.sh');
  must('JVM runner 纳入 UpgradePolicy/AlertRules 纯逻辑与单测', runner, /v2\/AppVersionInfo\.kt[\s\S]{0,3000}v2\/UpgradePolicyTest\.kt[\s\S]{0,1500}v2\/AlertRulesTest\.kt/);
  check('升级策略单测文件存在', fs.existsSync(A('app/src/test/java/com/kidscloud/app/v2/UpgradePolicyTest.kt')));
  check('告警规则单测文件存在', fs.existsSync(A('app/src/test/java/com/kidscloud/app/v2/AlertRulesTest.kt')));

  // 无 GMS：不引入 Firebase/Play Services
  const deps = appGradle;
  mustNot('未引入 GMS/Firebase 依赖（无 Google Play Services 场景）', deps, /com\.google\.firebase|com\.google\.android\.gms/);
} catch (e) {
  bad('Q. APP 1.1（升级/告警/通知）检查', String(e.message || e));
}


// ---------------------------------------------------------------------------
// R. APP 1.1 第二包（T52b）：遥测统计接线、应用/类别阻断（/api/device/actions）、事件补齐
// ---------------------------------------------------------------------------
try {
  const v2 = A('app/src/main/java/com/kidscloud/app/v2');
  const v2Read = (rel) => {
    const file = path.join(v2, rel);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  };
  const apiClient = read('app/src/main/java/com/kidscloud/app/net/ApiClient.kt');
  must('ApiClient：GET /api/telemetry/summary?days=', apiClient, /\/api\/telemetry\/summary\?days=/);
  must('ApiClient：GET /api/events?since=', apiClient, /\/api\/events\?limit=[\s\S]{0,300}since=/);
  must('ApiClient：POST /api/device/actions', apiClient, /\/api\/device\/actions/);
  must('家长接口均带 Bearer 鉴权（newJsonRequest authenticated=true）', apiClient, /telemetrySummary[\s\S]{0,800}authenticated = true/);
  must('device/actions 带 Bearer 鉴权', apiClient, /deviceAction[\s\S]{0,2600}authenticated = true/);
  const telemetryParser = v2Read('TelemetryParser.kt');
  must('telemetry summary 解析 totals/daily/devices', telemetryParser, /optJSONObject\("totals"\)[\s\S]{0,3000}optJSONArray\("daily"\)[\s\S]{0,3000}optJSONArray\("devices"\)/);
  must('apps/categories 可选解析（缺失时空态，不伪造）', telemetryParser, /optJSONObject\("apps"\)[\s\S]{0,400}optJSONObject\("categories"\)/);

  const statsPage = v2Read('StatsPage.kt');
  must('统计页正式版接真实 summary（非空态占位）', statsPage, /private fun buildReal\(host: MainActivity\)[\s\S]{0,1200}DemoV2Data\.realSummary/);
  must('统计页日/周/月按 days 切片 + 趋势折线', statsPage, /daysForPeriod\(period\)[\s\S]{0,5000}LineChartView/);
  must('统计页加载/错误重试/空态', statsPage, /realSummaryLoading[\s\S]{0,600}realSummaryError[\s\S]{0,800}暂无统计数据/);
  must('统计页口径标注（网络时长/域名级识别，非屏幕时间）', statsPage, /网络使用时长口径[\s\S]{0,400}域名级识别/);
  must('分应用/类别：接 summary.apps/categories（流量字节）', statsPage, /categoryUsageRows\(summary\)[\s\S]{0,1500}appUsageRows\(summary\)/);
  must('分应用/类别为空时真实空态（不伪造示例）', statsPage, /暂无应用\/类别数据/);
  mustNot('统计页真实模式不再使用「查看示例」占位', statsPage, /查看示例（示例数据）/);

  const homePage = v2Read('HomePage.kt');
  must('首页设备卡：名称/在线/当前策略/剩余时间/临时放行/单独封锁/查看详情', homePage, /deviceCard[\s\S]{0,1800}当前策略[\s\S]{0,1200}临时放行[\s\S]{0,800}单独封锁[\s\S]{0,600}查看详情/);
  must('设备页刷新按模式刷新（云端设备+遥测 / LAN-only 仅本地 status）', v2Read('DevicePage.kt'), /refreshDevicesForCurrentMode\(\)/);
  const mainActivity = read('app/src/main/java/com/kidscloud/app/v2/MainActivity.kt');
  must('MainActivity 拉取 30 天遥测并缓存', mainActivity, /fun refreshTelemetry\(\)[\s\S]{0,900}telemetrySummary\(30\)[\s\S]{0,600}realSummary = summary/);

  const cloudCatalog = v2Read('CloudActionCatalog.kt');
  must('云端动作白名单：net/quiz + app/category', cloudCatalog, /NET_BLOCK[\s\S]{0,300}QUIZ_ENABLE[\s\S]{0,300}APP_BLOCK[\s\S]{0,200}APP_ALLOW[\s\S]{0,200}CATEGORY_BLOCK[\s\S]{0,200}CATEGORY_ALLOW/);
  must('动作参数约束（≤20 项/±分钟 1–240/类别合法）', cloudCatalog, /MAX_ITEMS = 20[\s\S]{0,5000}request\.minutes !in 1\.\.240/);
  const deviceDetail = v2Read('DeviceDetailActivity.kt');
  must('设备详情按类别阻断/放行走 TransportRouter（LAN 先，云端 /api/device/actions 回退）', deviceDetail, /confirmCloudAction\([\s\S]{0,1200}TransportRouter\.executeCloudAction/);
  must('设备详情二次确认 + 人话结果回显', deviceDetail, /AlertDialog\.Builder\(this\)[\s\S]{0,600}CloudActionCatalog\.describe[\s\S]{0,1800}操作失败，请稍后重试/);
  must('设备详情应用级限制入口（输入应用标识）', deviceDetail, /private fun showAppKeyDialog[\s\S]{0,1600}CloudActionCatalog\.appBlock/);
  const controlPage = v2Read('ControlPage.kt');
  must('管控中心应用与分类入口打开设备详情应用 Tab', controlPage, /openDeviceDetail\(device\.id, 1\)/);

  const eventSync = v2Read('EventSyncClient.kt');
  must('EventSyncClient 使用 /api/events?since= 分页 + 合并 next_since', eventSync, /V2RealRepository\.events\(since, limit = 100\)[\s\S]{0,1200}mergePages/);
  const alertCenter = v2Read('AlertCenterActivity.kt');
  must('告警中心打开时云端补齐事件', alertCenter, /syncFromCloud\(\)[\s\S]{0,900}EventSyncClient/);
  must('事件 ISO ts/acked：AlertParser 解析 ISO ts + acked→已读', v2Read('AlertParser.kt'), /parseTimestamp\(json\.opt\("ts"\)\)[\s\S]{0,5000}read = acked/);
  must('事件增量同步使用 next_since（MainActivity）', mainActivity, /lastEventSinceIso[\s\S]{0,2500}setLastEventSinceIso/);

  const runner = read('../tests/android/run-jvm-tests.sh');
  must('JVM runner 纳入 TelemetryModels/CloudActionCatalog 与单测', runner, /v2\/TelemetryModels\.kt[\s\S]{0,1500}v2\/CloudActionCatalog\.kt[\s\S]{0,4000}v2\/TelemetryModelsTest\.kt[\s\S]{0,3000}v2\/CloudActionCatalogTest\.kt/);
  check('遥测/动作单测文件存在', fs.existsSync(A('app/src/test/java/com/kidscloud/app/v2/TelemetryModelsTest.kt')) && fs.existsSync(A('app/src/test/java/com/kidscloud/app/v2/CloudActionCatalogTest.kt')));
} catch (e) {
  bad('R. APP 1.1 第二包（统计/阻断/事件）检查', String(e.message || e));
}


// ---------------------------------------------------------------------------
// S. APP 1.1 收尾（T61）：summary apps/categories 展示、事件分页与 ack
// ---------------------------------------------------------------------------
try {
  const v2 = A('app/src/main/java/com/kidscloud/app/v2');
  const v2Read = (rel) => {
    const file = path.join(v2, rel);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  };
  const apiClient = read('app/src/main/java/com/kidscloud/app/net/ApiClient.kt');
  must('事件接口解析 has_more/next_since', apiClient, /hasMore = json\.optBoolean\("has_more", false\)/);
  must('已读 ack：POST /api/events/{event_id}/ack', apiClient, /\/api\/events\/[\s\S]{0,160}\/ack/);
  const eventPage = v2Read('CloudApiModels.kt');
  must('EventPage 携带 hasMore（T58 分页）', eventPage, /val hasMore: Boolean = false/);
  const eventRules = v2Read('EventSyncRules.kt');
  must('分页合并/去重/已读优先纯逻辑（mergePages/effectiveRead）', eventRules, /fun mergePages[\s\S]{0,1200}fun effectiveRead/);
  must('分页上限（防异常服务端无限 has_more）', eventRules, /fun shouldRequestNext[\s\S]{0,300}maxPages/);
  const eventSync = v2Read('EventSyncClient.kt');
  must('EventSyncClient 按 has_more 循环拉取并合并', eventSync, /shouldRequestNext\(page\.hasMore[\s\S]{0,600}mergePages/);
  const alertCenter = v2Read('AlertCenterActivity.kt');
  must('告警中心已读调用云端 ack（V2RealRepository.ackEvent）', alertCenter, /fun flushAckQueue\([\s\S]{0,1400}V2RealRepository\.ackEvent/);
  must('ack 失败保留待重试并提示（本地已读降级）', alertCenter, /云端已读同步失败[\s\S]{0,80}本地已读/);
  must('全部已读先入持久化队列再批量 ack（S20）', alertCenter, /AckQueue\.enqueue\(this, unreadIds\)[\s\S]{0,400}flushAckQueue\(\)/);
  const alertStore = v2Read('AlertStore.kt');
  must('云端 acked 可把本地未读升级为已读（不反向回退）', alertStore, /EventSyncRules\.effectiveRead\(existing\.read, event\.read\)/);
  const statsPage = v2Read('StatsPage.kt');
  must('分应用/类别按流量展示（字节格式化，非秒/分钟）', statsPage, /formatBytes\(rowData\.value\)/);
  must('统计页文档口径：域名级识别/非屏幕时间', statsPage, /域名级识别/);
  const runner = read('../tests/android/run-jvm-tests.sh');
  must('JVM runner 纳入 EventSyncRules/CloudApiModels 与单测', runner, /v2\/CloudApiModels\.kt[\s\S]{0,3000}v2\/EventSyncRules\.kt[\s\S]{0,5000}v2\/EventSyncRulesTest\.kt/);
  check('事件分页/ack 单测文件存在', fs.existsSync(A('app/src/test/java/com/kidscloud/app/v2/EventSyncRulesTest.kt')));
  check('telemetry usage rows 单测覆盖（usageRows/appUsageRows）', /usageRowsSorted|appAndCategoryUsageRows/.test(read('app/src/test/java/com/kidscloud/app/v2/TelemetryModelsTest.kt')));
} catch (e) {
  bad('S. APP 1.1 收尾（apps/categories + 分页 ack）检查', String(e.message || e));
}


// ---------------------------------------------------------------------------
// T. T63 双模式：局域网直连固件（LAN HTTP 私网）+ 云端回退
// ---------------------------------------------------------------------------
try {
  const lanDir = A('app/src/main/java/com/kidscloud/app/lan');
  const lanRead = (rel) => {
    const file = path.join(lanDir, rel);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  };
  const requiredLan = [
    'LanModels.kt',
    'RawLanHttpTransport.kt',
    'LanApiClient.kt',
    'LanTokenStore.kt',
    'LanNetwork.kt',
    'LanController.kt',
    'TransportRouter.kt',
    'LanPairActivity.kt',
  ];
  check('局域网直连模块文件齐全（client/store/network/router/配对页）', requiredLan.every((f) => fs.existsSync(path.join(lanDir, f))));

  const lanClient = lanRead('LanApiClient.kt');
  must('LAN API：pair op', lanClient, /endpoint\(baseHost, "pair"\)/);
must('LAN API：status/cmd op', lanClient, /endpoint\(baseHost, "status"\)[\s\S]{0,2500}endpoint\(baseHost, "cmd"\)/);
  must('LAN API：Bearer token + 3s/5s 超时', lanClient, /Bearer "[\s\S]{0,600}connectTimeoutMs = 3000, readTimeoutMs = 5000/);
  must('LAN API：错误码 1001/1002/1003/1004/1006 映射', lanRead('LanModels.kt'), /1001[\s\S]{0,200}1002[\s\S]{0,200}1003[\s\S]{0,200}1004[\s\S]{0,200}1006/);
  must('固件不支持动作 1002 → 明确提示（不崩溃）', lanRead('LanModels.kt'), /1002 -> "路由器固件版本不支持该动作/);

  const lanModels = lanRead('LanModels.kt');
  must('私网 IPv4 校验（10/172.16-31/192.168/链路本地/loopback）', lanModels, /a == 10[\s\S]{0,600}172 && b in 16\.\.31[\s\S]{0,300}192 && b == 168/);
  must('私网 IPv6 校验（S08：严格 IPv6 字面量 + InetAddress/字节判断，不用域名前缀）', lanModels, /fun isPrivateIpv6\(host: String\): Boolean \{[\s\S]{0,1400}IPV6_LITERAL[\s\S]{0,1200}fc00::\/7/);
  mustNot('S08 不再用 startsWith("fc"/"fd") 判断私网', lanModels, /startsWith\("fc"\)|startsWith\("fd"\)|startsWith\("fe80:"\)/);
  must('LAN 允许条件=配对+开启+Wi-Fi+私网', lanModels, /fun isAllowedTarget\([\s\S]{0,400}paired && userEnabled && wifiConnected && isPrivateHost/);
  must('回退策略仅传输错误回退（业务错误不回退）', lanModels, /fun shouldFallback\([\s\S]{0,800}NETWORK[\s\S]{0,1200}UNAUTHORIZED/);
  must('LAN 命令 id 与云端同 id（8–64 hex）', lanModels, /object LanCommandIds[\s\S]{0,500}Regex\("\^\[a-f0-9\]\{8,64\}\$"\)/);

  const rawTransport = lanRead('RawLanHttpTransport.kt');
  must('LAN 使用原始 Socket（不经 OkHttp/HttpURLConnection 全局明文）', rawTransport, /class RawSocketLanHttpTransport[\s\S]{0,1200}java\.net\.Socket|Socket\(\)\.use/);
  must('原始 Socket 发送前强制私网校验', rawTransport, /if \(!LanAddressRules\.isPrivateHost\(host\)\)[\s\S]{0,300}INVALID_TARGET/);
  mustNot('LAN 模块不得使用全局 cleartext 绕过（HTTPURLConnection/OkHttp http）', lanClient + rawTransport, /HttpURLConnection|OkHttpClient/);

  const lanNetwork = lanRead('LanNetwork.kt');
  must('Wi-Fi + 非 VPN/蜂窝 判定', lanNetwork, /TRANSPORT_WIFI[\s\S]{0,300}TRANSPORT_VPN[\s\S]{0,300}TRANSPORT_CELLULAR/);
  must('网关从系统 LinkProperties 发现（非硬编码）', lanNetwork, /getLinkProperties[\s\S]{0,600}isDefaultRoute/);

  const tokenStore = lanRead('LanTokenStore.kt');
  must('配对 token 存 EncryptedSharedPreferences/Keystore', tokenStore, /EncryptedSharedPreferences\.create/);
must('Keystore MasterKey AES256_GCM', tokenStore, /KeyScheme\.AES256_GCM/);
  mustNot('token 存储不保存 pair_key/不写日志', tokenStore, /putString\([^)]*pair[_-]?key|Logx\./i);

  const controller = lanRead('LanController.kt');
  must('401 只清目标设备配对（S09：onTokenInvalid(context, deviceId)）', controller, /fun onTokenInvalid\(context: Context, deviceId: String\)[\s\S]{0,200}forget\(context, deviceId\)/);
  mustNot('配对/令牌不打印日志', controller, /Logx\.[a-z]+\([^)]*(token|pair_key)/i);

  const router = lanRead('TransportRouter.kt');
  must('TransportRouter：LAN 优先 + 云端回退', router, /LanController\.canAttempt[\s\S]{0,5000}executeCloud\(/);
  must('同一 commandId 用于 LAN 与云端 MQTT', router, /val commandId = LanCommandIds\.newId\(\)[\s\S]{0,8000}MqttManager\.executeCommand\(deviceId, action, params, commandId = commandId\)/);
  must('LAN 业务 1002 不重复下发（firmwareUnsupported）', router, /ack\.code == 1002[\s\S]{0,500}firmwareUnsupported = true/);
  must('产品化 D：家长动作全部走 /api/device/actions（LAN 先，云端 REST 回退）', router, /action in CloudActionCatalog\.PARENT_CLOUD_ACTIONS[\s\S]{0,1500}V2RealRepository\.deviceAction\(deviceId, request\)/);
  must('LAN 失败明确提示“已回退云端”', router, /局域网不可用，已回退云端/);
  must('OTA 经 TransportRouter（ota.update）', router, /fun otaUpdate\([\s\S]{0,500}ota\.update/);
  must('设备详情显示家长可读的操作记录', read('app/src/main/java/com/kidscloud/app/v2/DeviceDetailActivity.kt'), /操作记录/);

  const mqtt = read('app/src/main/java/com/kidscloud/app/mqtt/MqttManager.kt');
  const commandBuilder = read('app/src/main/java/com/kidscloud/app/command/CommandBuilder.kt');
  must('MQTT 指令支持外部 commandId', mqtt, /suspend fun executeCommand\([\s\S]{0,500}commandId: String\? = null/);
must('MQTT build 透传 commandId', mqtt, /CommandBuilder\.build\([^)]*commandId = commandId/);
  must('CommandBuilder 支持指定 commandId 并校验格式', commandBuilder, /commandId: String\? = null[\s\S]{0,800}require\(isValidCommandId\(it\)\)/);

  const manifest = read('app/src/main/AndroidManifest.xml');
  must('Manifest 声明局域网配对 Activity（exported=false）', manifest, /android:name="\.lan\.LanPairActivity"[\s\S]{0,300}android:exported="false"/);
  must('全局 usesCleartextTraffic=false 保持不变', manifest, /android:usesCleartextTraffic="false"/);
  const nsc = read('app/src/main/res/xml/network_security_config.xml');
  const nscActive = nsc.replace(/<!--[\s\S]*?-->/g, '');
mustNot('network_security_config 未开放全局 cleartext', nscActive, /cleartextTrafficPermitted="true"/);
  must('网络安全配置注明 LAN 运行时私网例外（docs/22）', nsc, /局域网直连[\s\S]{0,600}私网/);

  const mainActivity = read('app/src/main/java/com/kidscloud/app/v2/MainActivity.kt');
  must('MainActivity 本地-only 模式（无云端登录可进主界面）', mainActivity, /lanOnly[\s\S]{0,600}initLanOnly/);
  must('MainActivity 快捷动作走 TransportRouter', mainActivity, /fun quickAction[\s\S]{0,1200}TransportRouter\.execute/);
  const login = read('app/src/main/java/com/kidscloud/app/v2/LoginActivity.kt');
  must('LAN 配对/直连接口移入隐藏开发者设置', read('app/src/main/java/com/kidscloud/app/v2/DeveloperSettingsActivity.kt'), /局域网配对 \/ 多设备管理[\s\S]{0,300}LanPairActivity/);
  mustNot('登录页不再出现局域网直连入口', login, /局域网直连/);
  mustNot('首页主流程不显示连接方式/技术标识', read('app/src/main/java/com/kidscloud/app/v2/HomePage.kt'), /transportLabel|realMqttLabel|MQTT|局域网/);
  must('设备详情应用/类别阻断走 TransportRouter', read('app/src/main/java/com/kidscloud/app/v2/DeviceDetailActivity.kt'), /TransportRouter\.executeCloudAction/);

  const runner = read('../tests/android/run-jvm-tests.sh');
  must('JVM runner 纳入 LAN 纯逻辑与单测', runner, /lan\/LanModels\.kt[\s\S]{0,800}lan\/RawLanHttpTransport\.kt[\s\S]{0,1200}lan\/LanModelsTest\.kt[\s\S]{0,800}lan\/RawLanTransportTest\.kt/);
  check('JVM LAN 测试文件存在', fs.existsSync(A('app/src/test/java/com/kidscloud/app/lan/LanModelsTest.kt')) && fs.existsSync(A('app/src/test/java/com/kidscloud/app/lan/RawLanTransportTest.kt')));
  must('README 含「局域网直连」章节（配置/边界/回退）', read('README.md'), /## \d+\.? ?局域网直连|局域网直连（T63/);
} catch (e) {
  bad('T. T63 双模式（局域网直连 + 云端回退）检查', String(e.message || e));
}


// ---------------------------------------------------------------------------
// U. 审计 P0 修复（S01–S06）：二级页正式版、LAN-only、401 清会话、setDevices、登出缓存
// ---------------------------------------------------------------------------
try {
  const v2Dir = A('app/src/main/java/com/kidscloud/app/v2');
  const v2Read = (rel) => {
    const file = path.join(v2Dir, rel);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  };
  const mainActivity = v2Read('MainActivity.kt');
  const login = v2Read('LoginActivity.kt');
  const demoBase = v2Read('DemoBaseActivity.kt');
  const repo = v2Read('V2RealRepository.kt');
  const alertPrefs = v2Read('AlertPrefs.kt');

  // S01：正式版二级页可打开；demoSession 不误伤
  mustNot('S01 DemoBaseActivity 不再按 DEMO_MODE 提前 finish', demoBase, /if \(!BuildConfig\.DEMO_MODE\)[\s\S]{0,80}finish\(\)/);
  must('S01 DemoBaseActivity 保留返回栏/内容渲染（不拦截正式版）', demoBase, /protected fun showPage\([\s\S]{0,1800}setContentView\(root\)/);
  for (const file of ['DeviceDetailActivity.kt', 'AppDetailActivity.kt', 'GuestActivity.kt', 'QuizDashboardActivity.kt', 'QuizRecordActivity.kt']) {
    must('S01 ' + file + ' 去掉 DEMO_MODE 提前 return', v2Read(file), /override fun onCreate[\s\S]{0,400}super\.onCreate\(savedInstanceState\)/);
    mustNot('S01 ' + file + ' 不再含 DEMO_MODE return 守卫', v2Read(file), /if \(!(?:com\.kidscloud\.app\.)?BuildConfig\.DEMO_MODE\) return/);
  }
  must('S01 DemoSession 仍走示例数据分支（不被误伤）', v2Read('DeviceDetailActivity.kt'), /if \(!DemoV2Data\.isDemoMode\)[\s\S]{0,500}else \{[\s\S]{0,300}DemoV2Data\.device\(deviceId\)/);
  must('S01 正式版应用/访客/答题页空态入口保留', v2Read('GuestActivity.kt'), /if \(!DemoV2Data\.isDemoMode\)[\s\S]{0,300}renderDemoOnlyEmpty\("网络与访客"/);

  // S02：LAN-only 不触发云端刷新
  must('S02 onResume 云端刷新前检查 hasSession', mainActivity, /override fun onResume\(\)[\s\S]{0,1200}if \(V2RealRepository\.hasSession\(this\)\)[\s\S]{0,200}refreshRealDevices\(\)[\s\S]{0,300}else if \(LanController\.isEnabled\(this\)\)[\s\S]{0,200}refreshLanStatus\(\)/);
  must('S02 refreshRealDevices 无会话时不请求云端', mainActivity, /fun refreshRealDevices\(\)[\s\S]{0,500}if \(!V2RealRepository\.hasSession\(this\)\)[\s\S]{0,600}return/);
  must('S02 refreshTelemetry 无会话时不请求云端', mainActivity, /fun refreshTelemetry\(\)[\s\S]{0,500}if \(!V2RealRepository\.hasSession\(this\)\)[\s\S]{0,600}return/);
  must('S02 LAN-only 只刷新本地 status（refreshLanStatus）', mainActivity, /fun initLanOnly\(\)[\s\S]{0,600}refreshLanStatus\(\)/);
  must('S02 设备页按模式刷新', v2Read('DevicePage.kt'), /refreshDevicesForCurrentMode\(\)/);
  must('S02 DeviceDetail 仅云端会话时启动 MQTT 服务（LAN-only 不启动）', v2Read('DeviceDetailActivity.kt'), /if \(V2RealRepository\.hasSession\(this\)\) MqttForegroundService\.start\(this\)/);

  // S03：401 清 token/MQTT 后强制登录；LoginActivity 不自动 goMain
  must('S03 handleUnauthorized 先清账号缓存与 V2RealRepository.logout 再 goLogin(force=true)', mainActivity, /fun handleUnauthorized\(\)[\s\S]{0,600}clearAccountScopedCaches\(\)[\s\S]{0,200}V2RealRepository\.logout\(this\)[\s\S]{0,200}goLogin\(force = true\)/);
  must('S03 设备 401 调用 handleUnauthorized（不再裸 goLogin）', mainActivity, /ApiErrorKind\.UNAUTHORIZED[\s\S]{0,300}handleUnauthorized\(\)/);
  must('S03 遥测 401 调用 handleUnauthorized', mainActivity, /fun refreshTelemetry\(\)[\s\S]{0,2500}ApiErrorKind\.UNAUTHORIZED[\s\S]{0,300}handleUnauthorized\(\)/);
  must('S03 goLogin 携带 force 标记', mainActivity, /putExtra\(EXTRA_FORCE_LOGIN, force\)/);
  must('S03 LoginActivity 读取 forceLogin 并跳过自动 goMain', login, /val forceLogin = intent\.getBooleanExtra\(MainActivity\.EXTRA_FORCE_LOGIN, false\)[\s\S]{0,500}else if \(V2RealRepository\.hasSession/);
  must('S03 forceLogin 时清会话（logout）再展示登录页', login, /if \(forceLogin\)[\s\S]{0,200}V2RealRepository\.logout\(this\)/);

  // S04：加载设备后同步 MQTT 订阅集合
  must('S04 设备列表成功后 MqttManager.setDevices(ids)', mainActivity, /val devices = V2RealRepository\.loadDevices\(\)[\s\S]{0,600}MqttManager\.setDevices\(devices\.map \{ it\.deviceId \}\)/);
  must('S04 setDevices 位于云端刷新路径（无会话提前返回之前不调用）', mainActivity, /fun refreshRealDevices\(\)[\s\S]{0,1200}MqttManager\.setDevices/);
  must('S04 MqttManager.setDevices 重新订阅 status 并保留移除设备取消订阅', read('app/src/main/java/com/kidscloud/app/mqtt/MqttManager.kt'), /fun setDevices\([\s\S]{0,1000}requestStatusRefresh\(\)/);

  // S05：登出清账号级缓存
  must('S05 clearAccountScopedCaches 清 summary/records/devices/Alerts/事件游标', mainActivity, /fun clearAccountScopedCaches\(\)[\s\S]{0,1000}realSummary = null[\s\S]{0,800}realRecords\.clear\(\)[\s\S]{0,400}AlertStore\.clear\(\)[\s\S]{0,300}AlertPrefs\.resetEventCursor\(this\)/);
  must('S05 logout 清缓存 + 清 token/MQTT + 强制登录', mainActivity, /fun logout\(\)[\s\S]{0,400}clearAccountScopedCaches\(\)[\s\S]{0,200}V2RealRepository\.logout\(this\)[\s\S]{0,200}goLogin\(force = true\)/);
  must('S05 AlertPrefs 提供 resetEventCursor 移除增量游标', alertPrefs, /fun resetEventCursor\(ctx: Context\)[\s\S]{0,200}remove\(KEY_LAST_EVENT_SINCE\)/);

  // S06：401 停 MQTT/前台服务，下次 start 重读凭据
  must('S06 V2RealRepository.logout 停 MQTT + 前台服务 + 清凭据', repo, /fun logout\(context: Context\)[\s\S]{0,300}MqttManager\.stop\(\)[\s\S]{0,200}MqttForegroundService\.stop[\s\S]{0,200}TokenStore\.get\(context\)\.clear\(\)/);
  must('S06 MqttManager.stop 重置 started/凭据，start 重新读取 TokenStore', read('app/src/main/java/com/kidscloud/app/mqtt/MqttManager.kt'), /fun stop\(\)[\s\S]{0,600}started = false[\s\S]{0,600}mqttPassword = null/);
  must('S06 401 处理路径调用 V2RealRepository.logout（停旧账号 MQTT）', mainActivity, /fun handleUnauthorized\(\)[\s\S]{0,600}V2RealRepository\.logout\(this\)/);
  must('S06 登录后启动服务会重读凭据（start 从 TokenStore 读取）', read('app/src/main/java/com/kidscloud/app/mqtt/MqttManager.kt'), /fun start\(\)[\s\S]{0,800}store\.userId\(\)[\s\S]{0,300}store\.mqttPassword\(\)/);
} catch (e) {
  bad('U. 审计 P0 修复（S01–S06）检查', String(e.message || e));
}


// ---------------------------------------------------------------------------
// V. 批次2：M3 多 LAN 配对 + 审计 S07–S11
// ---------------------------------------------------------------------------
try {
  const v2Dir = A('app/src/main/java/com/kidscloud/app/v2');
  const lanDir = A('app/src/main/java/com/kidscloud/app/lan');
  const v2Read = (rel) => {
    const file = path.join(v2Dir, rel);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  };
  const lanRead = (rel) => {
    const file = path.join(lanDir, rel);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  };
  const lanModels = lanRead('LanModels.kt');
  const store = lanRead('LanTokenStore.kt');
  const controller = lanRead('LanController.kt');
  const router = lanRead('TransportRouter.kt');
  const pairActivity = lanRead('LanPairActivity.kt');
  const mainActivity = v2Read('MainActivity.kt');

  // M3 多 LAN 存储
  must('M3 LanPairing/Book 支持多配对 + active', lanModels, /data class LanPairing\([\s\S]{0,300}data class LanPairingBook\([\s\S]{0,1200}fun upsert\(/);
  must('M3 存储按 deviceId JSON 数组 + active 设备键', store, /KEY_PAIRINGS = "lan_pairings"[\s\S]{0,300}KEY_ACTIVE_DEVICE = "lan_active_device"/);
  must('M3 兼容旧单配对键迁移', store, /KEY_TOKEN = "lan_token"[\s\S]{0,300}KEY_DEVICE_ID = "lan_device_id"[\s\S]{0,300}KEY_BASE_HOST = "lan_base_host"/);
  must('M3 迁移读旧 token 并 upsert 后移除旧键（token 不清）', store, /val legacy = LanPairing\([\s\S]{0,600}book\.upsert\(legacy[\s\S]{0,500}persist\(prefs, book\)[\s\S]{0,300}remove\(KEY_TOKEN\)/);
  must('M3 支持 loadAll/loadActive/saveBook/setActive/setEnabled/remove', store, /fun loadAll\([\s\S]{0,1400}fun remove\(context: Context, deviceId: String\)/);
  must('M3 移除当前设备自动回退其他设备', lanModels, /fun remove\(deviceId: String\)[\s\S]{0,400}remaining\.firstOrNull\(\)\?\.deviceId/);

  // M3 控制器多设备
  must('M3 LanController 暴露多配对列表/当前设备/精确设备配对', controller, /fun pairings\(context: Context\)[\s\S]{0,600}fun activeDeviceId\(context: Context\)[\s\S]{0,700}fun currentPairing\(context: Context, deviceId: String\)/);
  must('M3 pair 追加/更新并保留其他设备配对', controller, /book = book\.upsert\(saved, makeActive = true\)[\s\S]{0,300}LanTokenStore\.saveBook\(context, updated\)/);
  must('M3 多台状态刷新（逐台失败不影响其他）', controller, /fun refreshAllStatuses\([\s\S]{0,900}targets\.forEach/);
  must('M3 设当前/启停/解除按 deviceId', controller, /fun setActive\(context: Context, deviceId: String\)[\s\S]{0,900}fun forget\(context: Context, deviceId: String\? = null\)/);

  // M3 UI：配对页列表/切换/测试/启停/解除；首页/设备页入口
  must('M3 配对页多设备列表 + 设为当前/测试/启停/解除', pairActivity, /pairingBlock\([\s\S]{0,1900}设为当前[\s\S]{0,1600}测试[\s\S]{0,600}停用[\s\S]{0,600}解除/);
  must('M3 多设备管理入口在隐藏开发者设置页', v2Read('DeveloperSettingsActivity.kt'), /局域网配对 \/ 多设备管理[\s\S]{0,300}LanPairActivity\.intent/);
  mustNot('设备详情主流程不再出现局域网设备管理', v2Read('DeviceDetailActivity.kt'), /LanPairActivity|局域网设备管理|局域网直连/);
  mustNot('我的页不再出现局域网直连入口', v2Read('ProfilePage.kt'), /局域网直连|LanController/);
  must('M3 LAN-only 设备列表来自全部已配对设备（current 优先）', mainActivity, /private fun applyLanStatuses\([\s\S]{0,600}LanController\.pairings\(this\)[\s\S]{0,600}activeId/);
  must('M3 云端设备刷新路径保持独立（不受 LAN 多配对影响）', mainActivity, /V2RealRepository\.loadDevices\(\)[\s\S]{0,300}MqttManager\.setDevices\(devices\.map/);

  // S07：目标设备精确校验
  must('S07 canAttempt 必须按目标 deviceId 精确命中配对（无 status 也不放行其他设备）', controller, /fun canAttempt\(context: Context, deviceId: String\): Boolean \{[\s\S]{0,500}book\.byDevice\(deviceId\)/);
  must('S07 execute 按目标 deviceId 取配对', controller, /fun execute\([\s\S]{0,700}book\.byDevice\(deviceId\)/);
  must('S07 TransportRouter 传入目标 deviceId', router, /LanController\.execute\(context, deviceId, action, lanParams, commandId\)/);
  must('S07 回执 device_id 与目标不一致时拒绝', controller, /if \(ack\.deviceId != deviceId\)[\s\S]{0,200}BAD_RESPONSE/);
  must('S07 匹配逻辑有 JVM 单测（按设备取/未配对 null）', read('app/src/test/java/com/kidscloud/app/lan/LanModelsTest.kt'), /pairingBookUpsertsAndSelectsByDevice[\s\S]{0,1200}byDevice\("KIDS-CCC"\)/);

  // S08：IPv6 私网严格字面量
  must('S08 严格 IPv6 字面量正则，不接受域名', lanModels, /IPV6_LITERAL = Regex\("\^\[0-9a-fA-F:\]\{2,\}\$"\)/);
  must('S08 InetAddress 仅用于字面量并判定回环/链路本地/ULA', lanModels, /InetAddress\.getByName\(literal\)[\s\S]{0,900}\(b0 and 0xFE\) == 0xFC/);
  must('S08 有 fc/fd/fe80 域名误判回归单测', read('app/src/test/java/com/kidscloud/app/lan/LanModelsTest.kt'), /s08DomainLookalikesAreNotPrivate[\s\S]{0,800}isPrivateHost\("fc\.example\.com"\)/);

  // S09：401 清目标配对后回退云端
  must('S09 401 纳入回退策略', lanModels, /LanErrorKind\.UNAUTHORIZED, \/\/ S09[\s\S]{0,300}-> true/);
  must('S09 401 清目标设备配对后调用云端回退', router, /e\.kind == LanErrorKind\.UNAUTHORIZED[\s\S]{0,500}LanController\.onTokenInvalid\(context, deviceId\)[\s\S]{0,400}executeCloud\(/);
  must('S09 已登录回退成功提示/未登录提示重配', router, /已清除该设备配对并回退云端[\s\S]{0,800}请重新配对；且未登录云端/);
  mustNot('S09 401 不再直接失败不回退（旧分支已移除）', router, /if \(e\.kind == LanErrorKind\.UNAUTHORIZED\) \{\s*LanController\.onTokenInvalid\(context\)\s*\}/);

  // S10：ISO8601 时区
  const iso = fs.existsSync(path.join(A('app/src/main/java/com/kidscloud/app/net'), 'Iso8601.kt'))
    ? fs.readFileSync(path.join(A('app/src/main/java/com/kidscloud/app/net'), 'Iso8601.kt'), 'utf8') : '';
  must('S10 ISO8601 解析要求显式时区 Z 或 ±HH:MM', iso, /Z\|z\|\[\+\-\]/);
  must('S10 按偏移换算 UTC（减去 offset）', iso, /calendar\.timeInMillis \+ millis - offsetMinutes \* 60_000L/);
  must('S10 无时区/非法输入 fail-closed 返回 0', iso, /matchEntire\(iso\.trim\(\)\) \?: return 0L/);
  must('S10 ApiClient 委托 Iso8601', read('app/src/main/java/com/kidscloud/app/net/ApiClient.kt'), /parseIso8601EpochMs\(iso: String\?\): Long = Iso8601\.parseEpochMs\(iso\)/);
  must('S10 JVM 时区回归单测（+08/-05:30/无时区）', read('app/src/test/java/com/kidscloud/app/net/Iso8601Test.kt'), /parsesPositiveOffsetAsUtc[\s\S]{0,600}parsesNegativeOffsetAsUtc[\s\S]{0,600}missingOrInvalidTimezoneFailsClosed/);
  must('S10 runner 纳入 Iso8601 与单测', read('../tests/android/run-jvm-tests.sh'), /net\/Iso8601\.kt[\s\S]{0,3000}net\/Iso8601Test\.kt/);

  // S11：服务器设置迁入开发者页；保存时校验并写入三字段（不存在只改 MQTT 不生效的问题）
  must('S11 开发者设置保存 API + MQTT host + MQTT port 三字段', v2Read('DeveloperSettingsActivity.kt'), /fun saveSettings\(\)[\s\S]{0,1500}ServerSettings\.save\(this, api, host, port\)/);
  must('S11 保存入口调用 saveSettings（校验后写入）', v2Read('DeveloperSettingsActivity.kt'), /save\.setOnClickListener[\s\S]{0,500}saveSettings\(\)/);
} catch (e) {
  bad('V. 批次2（M3 + S07–S11）检查', String(e.message || e));
}


// ---------------------------------------------------------------------------
// W. 批次3：审计 S12/S13/S14/S15/S16/S17/S19/S20
// ---------------------------------------------------------------------------
try {
  const v2Dir = A('app/src/main/java/com/kidscloud/app/v2');
  const v2Read = (rel) => {
    const file = path.join(v2Dir, rel);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  };
  const resultMatcher = read('app/src/main/java/com/kidscloud/app/mqtt/ResultMatcher.kt');
  const mqtt = read('app/src/main/java/com/kidscloud/app/mqtt/MqttManager.kt');
  const eventSync = v2Read('EventSyncClient.kt');
  const alertCenter = v2Read('AlertCenterActivity.kt');
  const mainActivity = v2Read('MainActivity.kt');
  const alertParser = v2Read('AlertParser.kt');
  const apiClient = read('app/src/main/java/com/kidscloud/app/net/ApiClient.kt');
  const router = read('app/src/main/java/com/kidscloud/app/lan/TransportRouter.kt');

  // S12：finally 只移除当前 deferred
  must('S12 awaitResult finally 仅移除当前 deferred（不误删同 id 新登记）', resultMatcher, /if \(pending\[commandId\]\?\.deferred === deferred\) pending\.remove\(commandId\)/);
  must('S12 重试旧等待 finally 回归单测', read('app/src/test/java/com/kidscloud/app/mqtt/ResultMatcherTest.kt'), /S12 重试时旧等待的 finally 不删除新 deferred[\s\S]{0,600}pendingCount\(\)/);

  // S13：cancel/cancelAll/expire 返回 null，不抛取消；外部取消仍抛出
  must('S13 deferred 被取消时 awaitResult 返回 null（外部取消仍抛出）', resultMatcher, /catch \(e: CancellationException\)[\s\S]{0,300}if \(deferred\.isCancelled\) null else throw e/);
  must('S13 cancelAll/expireOverdue 语义注释与实现保留清理', resultMatcher, /fun cancelAll\(\)[\s\S]{0,400}pending\.clear\(\)[\s\S]{0,800}fun expireOverdue\(\)/);
  must('S13 cancel/cancelAll/expire 回归单测', read('app/src/test/java/com/kidscloud/app/mqtt/ResultMatcherTest.kt'), /S13 cancel 返回 null 而非抛取消[\s\S]{0,500}S13 cancelAll 与 expireOverdue 返回 null/);

  // S14：EventSyncClient 分类异常、401 上交
  must('S14 EventSyncClient 用 fetchOutcome 分类 ApiException（非 runCatching 吞掉）', eventSync, /fun fetchOutcome\([\s\S]{0,1600}catch \(e: ApiException\)[\s\S]{0,400}EventSyncRules\.errorFor\(e\.kind\.name\)/);
  mustNot('S14 不再用 runCatching 吞事件同步异常', eventSync, /runCatching\s*\{/);
  must('S14 结果保留已成功页 + 错误（部分失败不丢 cursor）', eventSync, /private fun failure\([\s\S]{0,500}mergePages\(pages\)[\s\S]{0,300}EventSyncOutcome\(page, error, message\)/);
  must('S14 MainActivity 401 上交会话层 handleUnauthorized', mainActivity, /fetchOutcome\([\s\S]{0,1200}EventSyncError\.UNAUTHORIZED[\s\S]{0,300}handleUnauthorized\(\)/);
  must('S14 MainActivity 非 401 错误提示（notice）', mainActivity, /EventSyncRules\.notice\(outcome\.error\)/);
  must('S14 AlertCenter 也不吞 401/429/5xx（fetchOutcome + 会话过期处理）', alertCenter, /fetchOutcome\([\s\S]{0,900}EventSyncError\.UNAUTHORIZED[\s\S]{0,300}handleSessionExpired\(\)/);
  must('S14 错误分类/提示 JVM 单测', read('app/src/test/java/com/kidscloud/app/v2/EventSyncRulesTest.kt'), /s14ErrorClassificationAndNotice[\s\S]{0,1200}errorFor\("UNAUTHORIZED"\)/);

  // S15：fallback event_id 精确秒 + data 指纹
  must('S15 AlertParser 兜底 id 改用 fallbackEventId + data 指纹', alertParser, /AlertRules\.fallbackEventId\(deviceId, type, ts, dataFingerprint\(data\)\)/);
  mustNot('S15 不再用 ts/600 10 分钟桶兜底', alertParser, /ts \/ 600/);
  must('S15 data 指纹按键排序规范化', alertParser, /fun dataFingerprint\(data: JSONObject\?\)[\s\S]{0,500}sorted\(\)[\s\S]{0,400}hashCode\(\)/);
  must('S15 兜底 id 纯逻辑单测（同桶不同秒/不同 data 不碰撞）', read('app/src/test/java/com/kidscloud/app/v2/AlertRulesTest.kt'), /s15FallbackEventIdUsesExactSecondAndDataFingerprint[\s\S]{0,900}setOf\(a, b, c\)\.size/);

  // S16：online 三态 TTL + ticker
  must('S16 v2 使用 toConnection(now) 统一三态', mainActivity, /val connection = status\.toConnection\(now\)[\s\S]{0,600}DeviceConnection\.UNKNOWN/);
  must('S16 收到 status 与 ticker 共用 applyMqttStatuses', mainActivity, /private fun applyMqttStatuses\(statuses: Map<String, DeviceStatusEvent>\)[\s\S]{0,500}toConnection\(now\)/);
  must('S16 30s ticker 重算在线状态（2 分钟无更新降级）', mainActivity, /while \(isActive\) \{[\s\S]{0,300}delay\(STATUS_TICKER_MS\)[\s\S]{0,400}applyMqttStatuses\(MqttManager\.deviceStatuses\.value\)/);
  must('S16 设备列表映射也走 toConnection', mainActivity, /val connection = status\?\.toConnection\(now\)/);
  must('S16 在线状态 TODO 注释/常量存在', mainActivity, /const val STATUS_TICKER_MS = 30_000L/);

  // S17：重连关闭旧 client
  must('S17 ConnectAttempt 携带被替换的旧 client', mqtt, /private data class ConnectAttempt\([\s\S]{0,400}val previous: MqttAsyncClient\? = null/);
  must('S17 prepareConnectAttempt 保存 previous', mqtt, /val previous = client[\s\S]{0,500}client = mqttClient[\s\S]{0,200}ConnectAttempt\(gen, mqttClient, options, previous\)/);
  must('S17 建连前关闭旧 client', mqtt, /attempt\.previous\?\.let \{ closeClientQuietly\(it\) \}/);

  // S19：ack 显式 ok + published
  must('S19 DeviceActionAck.ok 要求响应显式包含 ok 字段', apiClient, /if \(!json\.has\("ok"\)\)[\s\S]{0,500}BAD_RESPONSE/);
  mustNot('S19 ok 不再默认 true', apiClient, /optBoolean\("ok", true\)/);
  must('S19 TransportRouter 成功需 ok 且 published', router, /val succeeded = ack\.ok && ack\.published/);
  must('S19 未发布明确提示尚未发布/稍后重试', router, /云端已受理但尚未发布/);

  // S20：持久化 ack 队列 + 继续/汇总
  check('S20 AckQueue.kt 持久化队列存在', fs.existsSync(path.join(v2Dir, 'AckQueue.kt')));
  const ackQueue = v2Read('AckQueue.kt');
  must('S20 AckQueue 使用 merge 去重并持久化（SharedPreferences）', ackQueue, /AckQueueRules\.merge\(all\(ctx\), eventIds\)[\s\S]{0,500}putString\(KEY_PENDING/);
  must('S20 批量 ack 逐条继续（失败计数后继续循环，不 return）', alertCenter, /for \(eventId in batch\)[\s\S]{0,900}failed\+\+[\s\S]{0,300}catch \(_: Exception\) \{[\s\S]{0,120}failed\+\+/);
  must('S20 批量上限 50 分批（不再 take(30)）', alertCenter, /AckQueueRules\.takeBatch\(pending, limit = 50\)/);
  mustNot('S20 不再 take(30) 截断', alertCenter, /take\(30\)/);
  must('S20 401 暂停并保留队列、回登录', alertCenter, /unauthorized = true[\s\S]{0,800}handleSessionExpired\(\)/);
  must('S20 队列重试（onCreate/onResume 调 flushAckQueue）', alertCenter, /override fun onResume\(\)[\s\S]{0,350}flushAckQueue\(\)/);
  must('S20 队列合并/分批 JVM 单测', read('app/src/test/java/com/kidscloud/app/v2/EventSyncRulesTest.kt'), /s20AckQueueMergeDedupAndBatch[\s\S]{0,900}MAX_QUEUE/);
  must('S20 登出清空 ack 队列', mainActivity, /clearAccountScopedCaches\(\)[\s\S]{0,1600}AckQueue\.clear\(this\)/);
} catch (e) {
  bad('W. 批次3（S12/S13/S14/S15/S16/S17/S19/S20）检查', String(e.message || e));
}


// ---------------------------------------------------------------------------
// X. 产品化改版：登录/引导/3 Tab/家长动作 REST（A–D）
// ---------------------------------------------------------------------------
try {
  const v2Dir = A('app/src/main/java/com/kidscloud/app/v2');
  const v2Read = (rel) => {
    const file = path.join(v2Dir, rel);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  };
  const apiClient = read('app/src/main/java/com/kidscloud/app/net/ApiClient.kt');
  const deviceRepo = read('app/src/main/java/com/kidscloud/app/data/DeviceRepository.kt');
  const realRepo = v2Read('V2RealRepository.kt');
  const login = v2Read('LoginActivity.kt');
  const onboarding = v2Read('OnboardingActivity.kt');
  const devSettings = v2Read('DeveloperSettingsActivity.kt');
  const home = v2Read('HomePage.kt');
  const control = v2Read('ControlPage.kt');
  const profile = v2Read('ProfilePage.kt');
  const main = v2Read('MainActivity.kt');
  const nav = v2Read('widgets/BottomNavView.kt');
  const manifest = read('app/src/main/AndroidManifest.xml');
  const cloudCatalog = v2Read('CloudActionCatalog.kt');
  const router = read('app/src/main/java/com/kidscloud/app/lan/TransportRouter.kt');

  const stringLiterals = (text) => text.match(/"(?:[^"\\\\]|\\\\.)*"/g) || [];
  const loginProfileCopy = stringLiterals(login).concat(stringLiterals(profile)).join('\n');
  const homeCopy = stringLiterals(home).join('\n');
  const profileCopy = stringLiterals(profile).join('\n');

  // A. 登录/注册/隐藏开发者
  check('A 登录页只保留品牌/邮箱密码/登录/创建账号/忘记密码结构', /欢迎回来/.test(login) && /"创建账号"/.test(login) && /"忘记密码"/.test(login) && /V2RealRepository\.login\(/.test(login) && !/registerMode/.test(login));
  check('A 登录页无服务器/MQTT/演示/LAN/引导入口代码', !/ServerSettings|LanController|enterDemo|体验演示|局域网直连/.test(login));
  must('A 注册接口 POST /api/auth/register（邮箱 + 验证码 + 密码）', apiClient, /\/api\/auth\/register[\s\S]{0,300}put\("email"[\s\S]{0,300}put\("code"[\s\S]{0,300}put\("password"/);
  must('A 注册成功后保存会话（token + MQTT 密码）', deviceRepo, /suspend fun register\([\s\S]{0,600}tokenStore\.saveSession[\s\S]{0,300}saveMqttPassword/);
  must('A V2RealRepository 暴露 register（email/code/password）', realRepo, /suspend fun register\(email: String, code: String, password: String/);
  check('A 登录/注册错误按友好提示（不出现服务器/MQTT）', /AuthRules\.friendlyError/.test(login) && /AuthRules\.friendlyError/.test(v2Read('RegisterActivity.kt')) && /网络不稳定/.test(v2Read('AuthRules.kt')));
  check('A 7 连点品牌/关于进入开发者设置（Login）', /secretTaps >= 7/.test(login) && /DeveloperSettingsActivity/.test(login));
  check('A 7 连点版本号进入开发者设置（我的）', /versionTaps >= 7/.test(profile) && /openDeveloperSettings\(\)/.test(profile));
  check('A 开发者设置含服务器/MQTT/演示/局域网/构建信息', /ServerSettings\.apiBaseUrl/.test(devSettings) && /MQTT host/.test(devSettings) && /演示模式/.test(devSettings) && /LanPairActivity/.test(devSettings) && /构建信息/.test(devSettings));
  check('A 主流程页面无可见开发者入口文案', !/开发者设置|开发者模式/.test(loginProfileCopy));
  must('A Manifest 声明隐藏开发者页（exported=false）', manifest, /android:name="\.v2\.DeveloperSettingsActivity"[\s\S]{0,200}android:exported="false"/);
  check('A 服务器设置保存校验 https/端口（S11 逻辑迁入开发者页）', /fun saveSettings\(\)/.test(devSettings) && /https:\/\//.test(devSettings) && /val error = saveSettings\(\)/.test(devSettings));

  // B. 新用户引导
  check('B OnboardingActivity 存在且 4 步内容齐全（欢迎/连路由器/创建账号/绑路由器）', /class OnboardingActivity/.test(onboarding) && /欢迎使用小树守护/.test(onboarding) && /连接小树路由器/.test(onboarding) && /创建家长账号/.test(onboarding) && /绑定你的路由器/.test(onboarding));
  check('B 引导可跳过', /跳过引导/.test(onboarding) && /OnboardingPrefs\.markDone/.test(onboarding));
  check('B 引导账号步骤可去注册或登录（成功后回到绑定步骤）', /RegisterActivity\.intent\(this, fromOnboarding = true\)/.test(onboarding) && /EXTRA_FROM_ONBOARDING/.test(onboarding) && /resumeBindIntent/.test(onboarding));
  check('B 引导绑定步骤调现有 /api/bind（V2RealRepository.bindDevice）', /V2RealRepository\.bindDevice\(deviceId, code\)/.test(onboarding) && /suspend fun bindDevice\([\s\S]{0,300}repo\.bindDevice/.test(realRepo));
  must('B 引导仅首次且无会话时弹出', login, /OnboardingPrefs\.isDone\(this\)[\s\S]{0,300}OnboardingActivity/);
  must('B 已有会话标记完成、不重复弹', login, /V2RealRepository\.hasSession\(this\)[\s\S]{0,300}OnboardingPrefs\.markDone\(this\)/);
  must('B 已有设备自动完成引导', main, /if \(devices\.isNotEmpty\(\)\) OnboardingPrefs\.markDone/);
  check('B 引导持久化标记（SharedPreferences）', /object OnboardingPrefs/.test(v2Read('OnboardingPrefs.kt')) && /markDone/.test(v2Read('OnboardingPrefs.kt')));
  must('B Manifest 声明引导页（exported=false）', manifest, /android:name="\.v2\.OnboardingActivity"[\s\S]{0,200}android:exported="false"/);
  check('B 引导流程无技术词（MQTT/服务器/节点/回执/端侧）', !/mqtt|MQTT|服务器|节点|回执|端侧/.test(onboarding));

  // C. 主界面干净：3 Tab、首页、管控、我的、主流程文案扫描
  check('C 底部导航 5 Tab（首页/设备/管控/动态/我的）', /listOf\("首页", "设备", "管控", "动态", "我的"\)/.test(nav) && /drawIcon\([\s\S]{0,500}drawDevice[\s\S]{0,300}drawActivity[\s\S]{0,300}drawProfile/.test(nav));
  check('C MainActivity 5 个页面映射（首页/设备/管控/动态/我的），统计/计划不在导航', /0 -> HomePage\.build[\s\S]{0,200}1 -> DevicePage\.build[\s\S]{0,200}2 -> ControlPage\.build[\s\S]{0,200}3 -> ActivityPage\.build[\s\S]{0,200}else -> ProfilePage\.build/.test(main) && !/StatsPage\.build|PlanPage\.build/.test(main));
  check('C 首页：无设备显示添加设备大卡片', /addDeviceCard/.test(home) && /添加设备/.test(home) && /devices\.isEmpty\(\)[\s\S]{0,200}addDeviceCard/.test(home));
  check('C 首页：设备卡=名称+在线/离线+策略/剩余+临时放行/单独封锁/查看详情', /deviceCard/.test(home) && /临时放行/.test(home) && /单独封锁/.test(home) && /查看详情/.test(home) && /在线/.test(home) && /离线/.test(home) && /当前策略/.test(home));
  check('C 首页无旧版统计/在线率/连接方式等技术信息', !/今日概览|在线率|transportLabel|realMqttLabel|刷新/.test(homeCopy));
  check('C 管控页仅骨干：断网/限时放行/答题开启关闭/应用与分类', /限时放行/.test(control) && /开启答题/.test(control) && /关闭答题/.test(control) && /应用与分类/.test(control) && /chooseMinutes/.test(control));
  check('C 管控页去掉长技术说明/旧入口/示例提示', !/时段计划|网络与访客|答题设置|示例|演示|MQTT|服务器|command_jobs/.test(control));
  check('C 管控/首页/我的不显示内部动作名（net.block 等仅作内部参数）', !/V2\.(?:btn|text|h2|body|caption|chip)\([^\n]*"(?:net|quiz|app|category)\./.test(control + home + profile));
  check('C 我的：账号/添加设备/切换设备/帮助/关于，版本号连点入口隐藏', /家长账号/.test(profile) && /添加设备/.test(profile) && /切换设备/.test(profile) && /帮助/.test(profile) && /关于小树守护/.test(profile) && /versionTaps/.test(profile));
  check('C 我的不再含服务器/局域网/演示/示例入口', !/服务器|局域网直连|演示|示例|检查更新|告警中心/.test(profileCopy));

  // 主流程文案扫描（开发者设置页除外）：字符串字面量不得出现 mqtt/服务器/演示/示例/局域网直连
  const mainFlowFiles = [
    'LoginActivity.kt', 'RegisterActivity.kt', 'ForgotPasswordActivity.kt', 'OnboardingActivity.kt', 'HomePage.kt', 'DevicePage.kt', 'ControlPage.kt', 'ActivityPage.kt', 'ProfilePage.kt',
    'MainActivity.kt', 'DeviceDetailActivity.kt', 'AlertCenterActivity.kt', 'widgets/BottomNavView.kt',
  ];
  const copyOffenders = [];
  for (const rel of mainFlowFiles) {
    const text = v2Read(rel);
    const literals = text.match(/"(?:[^"\\]|\\.)*"/g) || [];
    for (const literal of literals) {
      if (/mqtt|服务器|演示|示例|局域网直连/i.test(literal)) copyOffenders.push(rel + ': ' + literal.slice(0, 60));
    }
  }
  check('C 主流程文案无 mqtt/服务器/演示/示例/局域网直连（开发者页除外）', copyOffenders.length === 0, copyOffenders.join('; '));
  check('C 开发者设置页可含上述技术文案（白名单）', /服务器设置/.test(devSettings) && /局域网直连/.test(devSettings) && /演示模式/.test(devSettings));

  // D. 家长动作全部经 bind-api /api/device/actions（商家可见）；LAN 仍优先；S19 保留
  must('D 家长动作清单含 net/quiz/app/category 全部', cloudCatalog, /NET_BLOCK[\s\S]{0,200}NET_ALLOW[\s\S]{0,200}QUIZ_ENABLE[\s\S]{0,200}QUIZ_DISABLE[\s\S]{0,200}QUIZ_UNLOCK[\s\S]{0,200}QUIZ_EXTEND[\s\S]{0,300}APP_BLOCK[\s\S]{0,100}APP_ALLOW[\s\S]{0,100}CATEGORY_BLOCK[\s\S]{0,100}CATEGORY_ALLOW/);
  must('D CloudActionRequest 可带 minutes', cloudCatalog, /val minutes: Int\? = null/);
  must('D fromAction 支持 net/quiz 动作（保留 minutes）', cloudCatalog, /fun fromAction\([\s\S]{0,1000}NET_BLOCK -> netBlock\(minutes\)[\s\S]{0,800}QUIZ_UNLOCK -> quizUnlock\(minutes\)/);
  must('D TransportRouter 家长动作全走 V2RealRepository.deviceAction（REST）', router, /if \(action in CloudActionCatalog\.PARENT_CLOUD_ACTIONS\)[\s\S]{0,1600}V2RealRepository\.deviceAction\(deviceId, request\)/);
  must('D MQTT 仅保留给非家长动作（ota.update 兼容）', router, /非家长动作（如 ota\.update）[\s\S]{0,400}MqttManager\.executeCommand/);
  mustNot('D 不再按 app/category 特例绕过统一 REST', router, /cloudRequest != null && cloudRequest\.action in CloudActionCatalog\.PARENT_CLOUD_ACTIONS/);
  mustNot('D 家长动作不再有直接 MQTT 分支', router, /if \(action in CloudActionCatalog\.PARENT_CLOUD_ACTIONS\) \{[\s\S]{0,1200}MqttManager\.executeCommand/);
  must('D 保留 S19：成功需 ok && published', router, /succeeded = ack\.ok && ack\.published/);
  must('D LAN 优先逻辑保留（canAttempt → execute）', router, /LanController\.canAttempt\(context, deviceId\)[\s\S]{0,800}LanController\.execute\(context, deviceId/);
  must('D MainActivity 快捷动作经 TransportRouter 且带 minutes', main, /fun quickAction\([\s\S]{0,1200}TransportRouter\.execute\(this@MainActivity, deviceId, action, params\)/);
  mustNot('D MainActivity 不直接 MQTT/REST 下发家长动作', main, /MqttManager\.executeCommand|V2RealRepository\.execute\(/);
  must('D MainActivity 动作结果只显示人话（无 MQTT/云端/局域网术语）', main, /private fun humanResult[\s\S]{0,1000}操作失败，请检查网络后重试/);
  must('D CloudActionCatalog 白名单/描述 JVM 单测覆盖 net/quiz', read('app/src/test/java/com/kidscloud/app/v2/CloudActionCatalogTest.kt'), /dNetAndQuizActionsKeepMinutes[\s\S]{0,1200}fromAction\("net\.block"\)/);

  // E. 演示模式退出：持久化开关 + 退出先落盘再跳转；不得再出现旧版 finishAffinity 退出
  const demoData = v2Read('DemoV2Data.kt');
  check('E 演示模式开关持久化（SharedPreferences）', /DEMO_PREFS/.test(demoData) && /getSharedPreferences\(DEMO_PREFS/.test(demoData) && /putBoolean\(DEMO_KEY, false\)/.test(demoData) && /putBoolean\(DEMO_KEY, true\)/.test(demoData));
  check('E 启动恢复演示开关（Application/Main 绑定）', /DemoV2Data\.bind\(this\)/.test(read('app/src/main/java/com/kidscloud/app/KidsCloudApp.kt')) && /DemoV2Data\.bind\(this\)/.test(main));
  must('E 退出演示先 exitDemo 落盘再导航', devSettings, /DemoV2Data\.exitDemo\(\)[\s\S]{0,200}hasSession\(this\)[\s\S]{0,100}goMain\(\)[\s\S]{0,80}else goLogin\(\)/);
  mustNot('E 退出演示不再用 finishAffinity（旧闪退/重开仍演示根因）', devSettings + profile, /finishAffinity\(\)/);
  mustNot('E 退出登录/401 清理时同步持久化退出演示', main, /private fun clearAccountScopedCaches\(\) \{[\s\S]{0,120}DemoV2Data\.demoSession = false/);
} catch (e) {
  bad('X. 产品化改版（A–D）检查', String(e.message || e));
}


// ---------------------------------------------------------------------------
// Y. 批次6 / N27：修改密码（POST /api/auth/password）+ 忘记密码说明
// ---------------------------------------------------------------------------
try {
  const v2Dir = A('app/src/main/java/com/kidscloud/app/v2');
  const v2Read = (rel) => {
    const file = path.join(v2Dir, rel);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  };
  const apiClient = read('app/src/main/java/com/kidscloud/app/net/ApiClient.kt');
  const deviceRepo = read('app/src/main/java/com/kidscloud/app/data/DeviceRepository.kt');
  const realRepo = v2Read('V2RealRepository.kt');
  const profile = v2Read('ProfilePage.kt');
  const main = v2Read('MainActivity.kt');
  const rules = v2Read('PasswordChangeRules.kt');

  // 1) ApiClient.changePassword：POST /api/auth/password，Bearer，old/new，成功 204；401/400 weak_password/网络
  must('N27 ApiClient.changePassword 调 POST /api/auth/password（Bearer）', apiClient, /suspend fun changePassword\(oldPassword: String, newPassword: String\)[\s\S]{0,700}newJsonRequest\("POST", "\/api\/auth\/password", body, authenticated = true\)/);
  must('N27 请求体 old_password/new_password', apiClient, /put\("old_password", oldPassword\)[\s\S]{0,200}put\("new_password", newPassword\)/);
  must('N27 成功 204 处理（非 2xx 抛 ApiException；204 返回 Unit）', apiClient, /if \(!result\.isSuccessful\) throw toHttpException\(result\)[\s\S]{0,200}Unit/);
  must('N27 400 weak_password → 人话（至少 10 位含字母数字 / 不能与旧密码相同）', apiClient, /serverCode == "weak_password"[\s\S]{0,500}至少 10 位，且同时包含字母和数字/);
  must('N27 401 区分旧密码错误与登录过期', apiClient, /status == 401 && serverCode == "invalid_credentials" -> "账号或密码错误"[\s\S]{0,400}status == 401 -> "登录状态已过期，请重新登录"/);
  must('N27 网络/TLS 错误仍由统一网络异常映射（不吞异常）', apiClient, /catch \(e: IOException\) \{[\s\S]{0,100}throw toNetworkException\(e\)/);
  must('N27 DeviceRepository.changePassword 透传 ApiClient', deviceRepo, /suspend fun changePassword\(oldPassword: String, newPassword: String\) = api\.changePassword\(oldPassword, newPassword\)/);
  must('N27 V2RealRepository.changePassword 暴露给 UI', realRepo, /suspend fun changePassword\(oldPassword: String, newPassword: String\)[\s\S]{0,300}repo\.changePassword\(oldPassword, newPassword\)/);

  // 2) 我的页入口 + 弹窗 + 校验 + 成功清会话回登录
  must('N27 我的页「修改密码」入口（非演示/本地账号）', profile, /entryRow\(ctx, "修改密码", "更换登录密码"\) \{ showChangePassword\(ctx, host\) \}/);
  must('N27 弹窗含旧密码/新密码/确认新密码', profile, /passwordInput\(ctx, "旧密码"\)[\s\S]{0,300}passwordInput\(ctx, "新密码（至少 10 位，含字母和数字）"\)[\s\S]{0,300}passwordInput\(ctx, "确认新密码"\)/);
  must('N27 前端校验走 PasswordChangeRules.validate（10 位含字母数字/两次一致/新旧不同）', profile, /PasswordChangeRules\.validate\(oldPwd, newPwd, confirmPwd\)/);
  must('N27 校验规则：10–128 位 + 字母 + 数字', rules, /MIN_LENGTH = 10[\s\S]{0,260}MAX_LENGTH = 128[\s\S]{0,500}containsLetter\(password\)[\s\S]{0,200}containsDigit\(password\)/);
  must('N27 两次不一致/新旧相同提示', rules, /两次输入的新密码不一致[\s\S]{0,300}新密码不能与旧密码相同/);
  must('N27 调用 V2RealRepository.changePassword 修改', profile, /V2RealRepository\.changePassword\(oldPwd, newPwd\)/);
  must('N27 成功后清会话并回登录页（host.onPasswordChanged）', profile, /dialog\.dismiss\(\)[\s\S]{0,200}host\.onPasswordChanged\(\)/);
  must('N27 失败显示人话错误（PasswordChangeRules.errorMessage）', profile, /PasswordChangeRules\.errorMessage\(e\.kind\.name, e\.serverCode\)/);
  must('N27 登录过期 401 走清会话重登（shouldReauthenticate → handleUnauthorized）', profile, /PasswordChangeRules\.shouldReauthenticate\(e\.kind\.name, e\.serverCode\)[\s\S]{0,600}host\.handleUnauthorized\(\)/);
  must('N27 旧密码错误（401 invalid_credentials）不退出登录、弹窗内提示', rules, /UNAUTHORIZED" && serverCode == "invalid_credentials" -> "旧密码不正确，请重新输入"/);
  must('N27 成功提示文案「密码已修改，请重新登录」', rules, /SUCCESS_MESSAGE = "密码已修改，请重新登录"/);
  must('N27 onPasswordChanged：清账号缓存 + 停 MQTT/清 token + 提示 + 强制回登录', main, /fun onPasswordChanged\(\)[\s\S]{0,400}clearAccountScopedCaches\(\)[\s\S]{0,200}V2RealRepository\.logout\(this\)[\s\S]{0,300}SUCCESS_MESSAGE[\s\S]{0,300}goLogin\(force = true\)/);
  must('N27 清缓存包含告警/ack 队列/事件游标（同登出路径）', main, /private fun clearAccountScopedCaches\(\)[\s\S]{0,1200}AlertStore\.clear\(\)[\s\S]{0,300}AlertPrefs\.resetEventCursor\(this\)[\s\S]{0,300}AckQueue\.clear\(this\)/);
  must('N27 LoginActivity 收到 forceLogin 后不再自动回主界面（旧 token 失效可重新登录）', v2Read('LoginActivity.kt'), /val forceLogin = intent\.getBooleanExtra\(MainActivity\.EXTRA_FORCE_LOGIN, false\)[\s\S]{0,1800}setContentView\(buildUi\(\)\)/);

  // 3) 忘记密码说明（不伪造自助找回）
  must('N27 帮助含「忘记密码」：登录页邮箱验证码自助重置', profile, /忘记密码：在登录页点“忘记密码”，用注册邮箱接收验证码后重置/);
  check('N27 自助找回为真实邮箱验证码流程（Login→ForgotPassword→/api/auth/password/reset）', /"忘记密码"/.test(v2Read('LoginActivity.kt')) && /ForgotPasswordActivity/.test(v2Read('LoginActivity.kt')) && /resetPassword/.test(apiClient) && /\/api\/auth\/password\/reset/.test(apiClient));
  check('N27 修改密码文案无 MQTT/服务器/演示/示例/LAN 术语', !/mqtt|服务器|演示|示例|局域网直连/i.test(
    (profile.match(/"(?:[^"\\]|\\.)*"/g) || []).join('\n') + '\n' +
    (rules.match(/"(?:[^"\\]|\\.)*"/g) || []).join('\n')
  ));

  // 4) JVM 单测与 runner
  const runner = read('../tests/android/run-jvm-tests.sh');
  must('N27 JVM runner 纳入 PasswordChangeRules 与单测', runner, /v2\/PasswordChangeRules\.kt[\s\S]{0,4000}v2\/PasswordChangeRulesTest\.kt[\s\S]{0,6000}PasswordChangeRulesTest/);
  const testSrc = A('app/src/test/java/com/kidscloud/app/v2/PasswordChangeRulesTest.kt');
  check('N27 PasswordChangeRulesTest 覆盖校验/错误映射/旧密码错误不重登', fs.existsSync(testSrc) &&
    /acceptsStrongDifferentPasswords/.test(fs.readFileSync(testSrc, 'utf8')) &&
    /rejectsMismatchAndSameAsOld/.test(fs.readFileSync(testSrc, 'utf8')) &&
    /mapsServerErrorsToHumanMessages/.test(fs.readFileSync(testSrc, 'utf8')) &&
    /onlyExpiredTokenRequiresReauth/.test(fs.readFileSync(testSrc, 'utf8')));

  // 5) 不破坏现有 3 Tab / 引导 / 演示退出
  check('N27 现有 5 Tab、引导、演示退出逻辑未被破坏',
    /0 -> HomePage\.build[\s\S]{0,200}1 -> DevicePage\.build[\s\S]{0,200}2 -> ControlPage\.build[\s\S]{0,200}3 -> ActivityPage\.build[\s\S]{0,200}else -> ProfilePage\.build/.test(main) &&
    /OnboardingPrefs\.isDone\(this\)[\s\S]{0,300}OnboardingActivity/.test(v2Read('LoginActivity.kt')) &&
    /进入演示模式/.test(v2Read('DeveloperSettingsActivity.kt')) && /退出演示模式/.test(v2Read('DeveloperSettingsActivity.kt')));
} catch (e) {
  bad('Y. 批次6（N27 修改密码）检查', String(e.message || e));
}


// ---------------------------------------------------------------------------
// Z. 批次11：5 Tab 信息架构（首页/设备/管控/动态/我的）
// ---------------------------------------------------------------------------
try {
  const v2Dir = A('app/src/main/java/com/kidscloud/app/v2');
  const v2Read = (rel) => {
    const file = path.join(v2Dir, rel);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  };
  const nav = v2Read('widgets/BottomNavView.kt');
  const main = v2Read('MainActivity.kt');
  const home = v2Read('HomePage.kt');
  const device = v2Read('DevicePage.kt');
  const control = v2Read('ControlPage.kt');
  const activity = v2Read('ActivityPage.kt');
  const profile = v2Read('ProfilePage.kt');
  const rules = v2Read('ReleaseRules.kt');

  // 1) 导航 5 Tab
  check('Z 底部导航 5 Tab = 首页/设备/管控/动态/我的', /listOf\("首页", "设备", "管控", "动态", "我的"\)/.test(nav) && /1 -> drawDevice[\s\S]{0,300}3 -> drawActivity/.test(nav));
  must('Z MainActivity 5 Tab 映射 + 越界 0..4', main, /val safeIndex = index\.coerceIn\(0, 4\)[\s\S]{0,400}0 -> HomePage\.build[\s\S]{0,200}1 -> DevicePage\.build[\s\S]{0,200}2 -> ControlPage\.build[\s\S]{0,200}3 -> ActivityPage\.build[\s\S]{0,200}else -> ProfilePage\.build/);
  must('Z selectTab 越界改 0..4', main, /fun selectTab\(index: Int\) = switchTab\(index\.coerceIn\(0, 4\)\)/);
  check('Z DevicePage / ActivityPage 文件存在', fs.existsSync(path.join(v2Dir, 'DevicePage.kt')) && fs.existsSync(path.join(v2Dir, 'ActivityPage.kt')));

  // 2) 首页：家庭状态 + 最紧急按钮 + 设备卡（不堆旧式开关）
  check('Z 首页家庭状态卡：在线/受限/当前模式/倒计时/立即恢复', /"家庭状态"/.test(home) && /ReleaseRules\.familyMode/.test(home) && /"在线设备"/.test(home) && /"受限设备"/.test(home) && /"当前模式"/.test(home) && /ReleaseRules\.releaseSummary/.test(home) && /"立即恢复"/.test(home) && /AppUi\.heroCard/.test(home));
  check('Z 首页快捷操作：临时全放行（确认→分钟选择）/恢复全部限制（确认）/一键全封锁（弱化+二次确认）', /"临时全放行"/.test(home) && /askReleaseAll\(ctx, host, devices\)/.test(home) && /chooseReleaseMinutes\([\s\S]{0,900}host\.tempAllowAllDevices/.test(home) && /"恢复全部限制"/.test(home) && /confirm\([\s\S]{0,500}host\.blockAllDevices/.test(home) && /"一键全封锁"/.test(home) && /confirm\([\s\S]{0,700}confirm\([\s\S]{0,500}host\.blockAllDevices/.test(home) && /weak = true/.test(home));
  check('Z 临时放行时长选项：15/30/60 分钟或直到手动恢复', /"15 分钟"/.test(home) && /"30 分钟"/.test(home) && /"1 小时"/.test(home) && /"直到手动恢复"/.test(home) && /listOf<Int\?>\(15, 30, 60, null\)/.test(home));
  check('Z 首页所有解除限制都有确认（临时全放行/单台放行/立即恢复）', (home.match(/confirm\(/g) || []).length >= 6 && /"立即恢复"[\s\S]{0,500}confirm\(/.test(home) && /"临时放行"[\s\S]{0,900}confirm\(/.test(home) && /askReleaseAll[\s\S]{0,900}confirm\(/.test(home));
  must('Z 首页设备卡：名称/在线/当前策略/剩余/临时放行/单独封锁/查看详情', home, /private fun deviceCard[\s\S]{0,4500}"当前策略："[\s\S]{0,800}remaining[\s\S]{0,900}"临时放行"[\s\S]{0,600}host\.tempAllowDevices[\s\S]{0,900}"单独封锁"[\s\S]{0,500}host\.blockDevices[\s\S]{0,600}"查看详情"[\s\S]{0,200}openDeviceDetail/);
  must('Z 首页今日摘要用真实数据，无数据=暂无数据', home, /"今日摘要"[\s\S]{0,1200}realSummary[\s\S]{0,900}暂无数据[\s\S]{0,800}AlertStore\.list/);
  must('Z 首页最近 5 条动态来自 AlertStore 并点击切动态 Tab', home, /take\(5\)[\s\S]{0,1200}host\.selectTab\(3\)/);
  mustNot('Z 首页不再堆旧式快捷开关（quickAction）', home, /quickAction\(/);

  // 3) 设备 Tab
  check('Z DevicePage 单设备列表：在线/策略/剩余/临时放行/单独封锁/查看详情', /object DevicePage/.test(device) && /在线状态：/.test(device) && /当前策略：/.test(device) && /剩余放行时间/.test(device) && /"临时放行"/.test(device) && /"单独封锁"/.test(device) && /"查看详情"/.test(device) && /host\.tempAllowDevices/.test(device) && /host\.blockDevices/.test(device));
  check('Z DevicePage 空态：添加设备（不伪造设备）', /"还没有设备"/.test(device) && /host\.openAddDevice\(\)/.test(device) && /HomePage\.displayDevices/.test(device));
  must('Z DevicePage 刷新按模式（云端/LAN-only 本地）', device, /refreshDevicesForCurrentMode\(\)/);

  // 4) 动态 Tab
  check('Z ActivityPage 展示事件流（AlertStore）并说明实时网址/应用请求未接入', /object ActivityPage/.test(activity) && /AlertStore\.list\(AlertRules\.FILTER_ALL\)/.test(activity) && /实时网址\/应用请求流暂未接入，当前展示设备事件记录。/.test(activity));
  check('Z ActivityPage 按设备/类型筛选', /selectedDeviceId/.test(activity) && /selectedType/.test(activity) && /全部设备/.test(activity) && /全部类型/.test(activity) && /host\.refreshCurrentTab\(\)/.test(activity));
  check('Z ActivityPage 复用事件已读/ACK/提醒中心（不重复造）', /host\.markEventRead\(event\.eventId\)/.test(activity) && /showDetail\(ctx, host, event\)/.test(activity) && /host\.openAlertCenter\(\)/.test(activity) && /host\.refreshEventsFromCloud\(\)/.test(activity));
  check('Z ActivityPage 空态不伪造动态/网址', /"暂无动态"/.test(activity) && /"设备有事件时会显示在这里。"/.test(activity) && !/https?:\/\//.test(activity) && !/example\.com|网址列表|请求列表/.test(activity));
  must('Z MainActivity markEventRead：本地已读 + AckQueue + 尽力同步', main, /fun markEventRead\(eventId: String\)[\s\S]{0,700}AckQueue\.enqueue\(this, listOf\(eventId\)\)[\s\S]{0,500}V2RealRepository\.ackEvent\(eventId\)/);
  must('Z MainActivity refreshEventsFromCloud 复用 EventSync 补齐', main, /fun refreshEventsFromCloud\(\)[\s\S]{0,500}lastEventSyncMs = 0L[\s\S]{0,200}syncEventsFromCloud\(\)/);

  // 5) 管控/我的保留与新增说明
  check('Z 管控保留断网/限时放行/答题/应用分类 + 答题放行配置入口', /"断网"/.test(control) && /"限时放行"/.test(control) && /"开启答题"/.test(control) && /"关闭答题"/.test(control) && /"应用与分类"/.test(control) && /"答题放行配置"/.test(control));
  check('Z 我的新增家庭与成员/隐私与日志保留（静态说明，不造假数据）', /"家庭与成员"/.test(profile) && /"隐私与日志保留"/.test(profile) && /成员邀请与角色设置正在准备中/.test(profile) && /具体期限以购买时提供的服务说明为准/.test(profile));
  check('Z 我的保留修改密码/帮助/隐藏开发者入口', /"修改密码"/.test(profile) && /"帮助"/.test(profile) && /忘记密码：在登录页点/.test(profile) && /versionTaps/.test(profile));

  // 6) 紧急操作实现（MainActivity/ReleaseRules）
  must('Z MainActivity 批量临时全放行/恢复/单台动作方法', main, /fun tempAllowAllDevices\(minutes: Int\?\)[\s\S]{0,800}fun tempAllowDevices\(deviceIds: List<String>, minutes: Int\?\)[\s\S]{0,700}fun blockAllDevices\(\)[\s\S]{0,600}fun blockDevices\(deviceIds: List<String>\)/);
  must('Z runBatchDevices 走 TransportRouter 且仅成功后更新倒计时/受限状态', main, /private fun runBatchDevices\([\s\S]{0,1500}TransportRouter\.execute\(this@MainActivity, id, action, params\)[\s\S]{0,1400}if \(success\.isNotEmpty\(\)\)[\s\S]{0,900}ReleaseRules\.untilMs\(now, releaseMinutes\)/);
  must('Z 临时放行到期/倒计时 ticker 自动清理并刷新首页/设备页', main, /private fun startReleaseTicker\(\)[\s\S]{0,700}filterValues \{ it != ReleaseRules\.UNTIL_MANUAL && it <= now \}[\s\S]{0,900}hasActive[\s\S]{0,400}tabIndex == 0 \|\| tabIndex == 1[\s\S]{0,200}switchTab\(tabIndex\)/);
  must('Z ReleaseRules：倒计时/手动恢复/家庭模式/策略/严重级别/拦截放行映射', rules, /fun remainingLabel\([\s\S]{0,700}fun familyMode\([\s\S]{0,700}fun policyLabel\([\s\S]{0,900}fun severityLabel\([\s\S]{0,700}fun eventActionLabel\(/);
  check('Z ReleaseRules JVM 单测覆盖（倒计时/手动/家庭模式/映射）', fs.existsSync(A('app/src/test/java/com/kidscloud/app/v2/ReleaseRulesTest.kt')) && /untilAndRemainingCountdown/.test(read('app/src/test/java/com/kidscloud/app/v2/ReleaseRulesTest.kt')) && /manualReleaseHasNoCountdown/.test(read('app/src/test/java/com/kidscloud/app/v2/ReleaseRulesTest.kt')) && /familyModeDerivation/.test(read('app/src/test/java/com/kidscloud/app/v2/ReleaseRulesTest.kt')) && /severityAndActionMapping/.test(read('app/src/test/java/com/kidscloud/app/v2/ReleaseRulesTest.kt')));
  must('Z JVM runner 纳入 ReleaseRules 与单测', read('../tests/android/run-jvm-tests.sh'), /v2\/ReleaseRules\.kt[\s\S]{0,4000}v2\/ReleaseRulesTest\.kt[\s\S]{0,6000}ReleaseRulesTest/);
  must('Z 登出/清理账号缓存时清空临时放行状态', main, /private fun clearAccountScopedCaches\(\)[\s\S]{0,1800}DemoV2Data\.tempReleaseUntilMs\.clear\(\)/);

  // 7) 保留 REST online 兜底（不覆盖）
  must('Z 设备在线兜底保留：MQTT 明确状态优先，缺失/过期用后端 REST online', main, /val connection = status\?\.toConnection\(now\)[\s\S]{0,700}DeviceConnection\.ONLINE -> true[\s\S]{0,300}DeviceConnection\.OFFLINE -> false[\s\S]{0,300}else -> info\.online/);

  // 8) 主流程无技术术语（新增页面纳入扫描）
  const files = ['HomePage.kt', 'DevicePage.kt', 'ControlPage.kt', 'ActivityPage.kt', 'ProfilePage.kt', 'MainActivity.kt', 'DeviceDetailActivity.kt'];
  const offenders = [];
  for (const rel of files) {
    const literals = v2Read(rel).match(/"(?:[^"\\]|\\.)*"/g) || [];
    for (const src of literals) {
      if (/mqtt|服务器|演示|示例|局域网直连/i.test(src)) offenders.push(rel + ': ' + src.slice(0, 50));
    }
  }
  check('Z 5 Tab 主流程文案无 MQTT/服务器/演示/示例/局域网直连', offenders.length === 0, offenders.join('; '));
} catch (e) {
  bad('Z. 批次11（5 Tab 信息架构）检查', String(e.message || e));
}


// ---------------------------------------------------------------------------
// AA. 批次12：邮箱认证 + 新 UI（参考 design/prototype；单路由器；不伪造实时请求）
// ---------------------------------------------------------------------------
try {
  const v2Dir = A('app/src/main/java/com/kidscloud/app/v2');
  const v2Read = (rel) => {
    const file = path.join(v2Dir, rel);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  };
  const api = read('app/src/main/java/com/kidscloud/app/net/ApiClient.kt');
  const deviceRepo = read('app/src/main/java/com/kidscloud/app/data/DeviceRepository.kt');
  const login = v2Read('LoginActivity.kt');
  const register = v2Read('RegisterActivity.kt');
  const forgot = v2Read('ForgotPasswordActivity.kt');
  const onboarding = v2Read('OnboardingActivity.kt');
  const authRules = v2Read('AuthRules.kt');
  const accountCaches = v2Read('AccountCaches.kt');
  const home = v2Read('HomePage.kt');
  const devicePage = v2Read('DevicePage.kt');
  const activity = v2Read('ActivityPage.kt');
  const appUi = v2Read('AppUi.kt');
  const profile = v2Read('ProfilePage.kt');
  const manifest = read('app/src/main/AndroidManifest.xml');
  const colors = read('app/src/main/res/values/colors.xml');

  // 1) 认证 API 契约
  must('AA 获取验证码 API：POST /api/auth/email-code {email,purpose}', api, /\/api\/auth\/email-code[\s\S]{0,500}put\("email"[\s\S]{0,200}put\("purpose"/);
  must('AA 邮箱注册 API：POST /api/auth/register {email,code,password}', api, /\/api\/auth\/register[\s\S]{0,700}put\("email"[\s\S]{0,250}put\("code"[\s\S]{0,250}put\("password"/);
  must('AA 登录兼容：含 @ 传 email，否则传 user_id（老账号）', api, /if \(id\.contains\('@'\)\) body\.put\("email", id\.lowercase\(\)\) else body\.put\("user_id", id\)/);
  must('AA 重置密码 API：POST /api/auth/password/reset {email,code,new_password}', api, /\/api\/auth\/password\/reset[\s\S]{0,500}put\("email"[\s\S]{0,200}put\("code"[\s\S]{0,200}put\("new_password"/);
  check('AA 登录身份字段规则（AuthRules.identityField）', /fun identityField\(identifier: String\): String[\s\S]{0,200}contains\('@'\)[\s\S]{0,100}"email" else "user_id"/.test(authRules));
  must('AA 验证码/重置 API 暴露到 DeviceRepository / V2RealRepository', deviceRepo + '\n' + v2Read('V2RealRepository.kt'), /suspend fun requestEmailCode\(email: String, purpose: String\)[\s\S]{0,1000}suspend fun resetPassword\(email: String, code: String, newPassword: String\)/);
  check('AA MQTT 使用服务端返回 user_id + 密码（登录/注册都保存 session + MQTT 密码）', /val session = api\.login\(identifier, password\)[\s\S]{0,300}saveSession\(session\.token, session\.userId[\s\S]{0,200}saveMqttPassword\(password\)/.test(deviceRepo) && /val session = api\.register\(email, code, password, nickname\)[\s\S]{0,300}saveSession\(session\.token, session\.userId[\s\S]{0,200}saveMqttPassword\(password\)/.test(deviceRepo) && /val userId = json\.optString\("user_id"\)[\s\S]{0,400}userId = userId/.test(api));

  // 2) 登录页
  check('AA 登录页：邮箱/账号 + 密码 + 创建账号 + 忘记密码', /"邮箱 \/ 账号"/.test(login) && /"创建账号"/.test(login) && /"忘记密码"/.test(login) && /AppUi\.authBrand/.test(login) && /AppUi\.field/.test(login) && /V2RealRepository\.login\(id, pwd\)/.test(login));
  check('AA 登录页：老账号/邮箱均可登录，错误人话，引导入口回归', /AuthRules\.emailError/.test(login) && /AuthRules\.friendlyError/.test(login) && /EXTRA_FROM_ONBOARDING/.test(login) && /resumeBindIntent/.test(login) && /secretTaps >= 7/.test(login));
  check('AA 登录页底部入口跳转注册/忘记密码', /openRegister\(\)/.test(login) && /RegisterActivity\.intent\(this, fromOnboarding = fromOnboarding\)/.test(login) && /ForgotPasswordActivity\.intent\(this\)/.test(login));

  // 3) 注册页
  check('AA 注册页：邮箱 → 获取验证码 → 验证码 → 密码 → 确认密码', /AppUi\.field\(this, "邮箱"/.test(register) && /AppUi\.field\(this, "验证码"/.test(register) && /AppUi\.field\(this, "密码"/.test(register) && /AppUi\.field\(this, "确认密码"/.test(register) && /"注册并登录"/.test(register));
  check('AA 注册页：密码提示 ≥10 位含字母数字 + 前端校验', /至少 10 位/.test(register) && /字母和数字/.test(register) && /AuthRules\.registerError\(email, code, password, confirm\)/.test(register));
  check('AA 注册验证码：purpose=register，成功后按 resend_after 启动 60s 倒计时', /V2RealRepository\.requestEmailCode\(email, "register"\)[\s\S]{0,500}startCountdown\(result\.resendAfterSeconds\)/.test(register) && /private fun startCountdown[\s\S]{0,500}AuthRules\.resendLabel\(left\)[\s\S]{0,200}sendButton\.isEnabled = false/.test(register));
  check('AA 注册倒计时/重发状态：按钮禁用、65?秒后恢复、限制错误可重试', /while \(left > 0L\)/.test(register) && /secondsLeft > 0L/.test(register) && /AuthRules\.normalizeCountdown/.test(register) && /sendButton\.isEnabled = true/.test(register));
  check('AA 注册成功：保存新会话(user_id+密码) → 清理旧缓存 → 引导绑定路由器', /V2RealRepository\.register\(email, code, password\)/.test(register) && /AccountCaches\.clear\(this@RegisterActivity\)/.test(register) && /OnboardingActivity\.resumeBindIntent\(this@RegisterActivity\)/.test(register));
  check('AA 注册错误人话（已有邮箱/未配置邮件/验证码/弱密码/限流）', /AuthRules\.friendlyError\(e\.kind\.name, e\.serverCode, e\.retryAfterSeconds\)/.test(register) && /RATE_LIMITED/.test(register));

  // 4) 忘记密码页
  check('AA 忘记密码页：邮箱 → 验证码 → 新密码 → 确认 → 重置', /"找回密码"/.test(forgot) && /AppUi\.field\(this, "注册邮箱"/.test(forgot) && /AppUi\.field\(this, "验证码"/.test(forgot) && /AppUi\.field\(this, "新密码"/.test(forgot) && /AppUi\.field\(this, "确认新密码"/.test(forgot) && /"重置密码"/.test(forgot));
  check('AA 忘记密码验证码 purpose=reset + 重置 API + 人话错误', /V2RealRepository\.requestEmailCode\(email, "reset"\)/.test(forgot) && /V2RealRepository\.resetPassword\(email, code, password\)/.test(forgot) && /AuthRules\.friendlyError/.test(forgot) && /resetError\(email, code, password, confirm\)/.test(forgot));
  check('AA 重置成功：清本地会话/缓存/引导标记，回登录并提示', /AccountCaches\.clear\(this@ForgotPasswordActivity\)/.test(forgot) && /V2RealRepository\.logout\(this@ForgotPasswordActivity\)/.test(forgot) && /OnboardingPrefs\.markDone\(this@ForgotPasswordActivity\)/.test(forgot) && /"密码已重置，请使用新密码登录"/.test(forgot) && /goLogin\("密码已重置，请使用新密码登录"\)/.test(forgot));
  check('AA 登录页展示重置成功提示（EXTRA_NOTICE）', /EXTRA_NOTICE/.test(forgot) && /getStringExtra\(EXTRA_NOTICE\)/.test(login) && /Toast\.makeText/.test(login));

  // 5) 错误映射 + 测试
  check('AA 错误人话覆盖：email_exists/email_not_configured/invalid_code/code_expired/weak_password/rate_limited', ['email_exists','email_not_configured','invalid_code','code_expired','weak_password','rate_limited'].every((c) => authRules.includes('"' + c + '"')) && /这个邮箱已经注册过/.test(authRules) && /邮件服务暂时不可用/.test(authRules) && /验证码不正确/.test(authRules) && /验证码已过期/.test(authRules) && /操作太频繁/.test(authRules));
  check('AA ApiClient 同样映射邮件验证码错误码（非 200 响应也人话）', ['email_exists','email_not_configured','invalid_code','code_expired'].every((c) => api.includes('"' + c + '"')) && /这个邮箱已经注册过/.test(api) && /验证码已过期/.test(api));
  check('AA AuthRules JVM 单测覆盖邮箱/账号/验证码/倒计时/错误映射', /class AuthRulesTest/.test(read('app/src/test/java/com/kidscloud/app/v2/AuthRulesTest.kt')) && /identityFieldSupportsEmailAndLegacyUserId/.test(read('app/src/test/java/com/kidscloud/app/v2/AuthRulesTest.kt')) && /friendlyErrorMapsEmailCodes/.test(read('app/src/test/java/com/kidscloud/app/v2/AuthRulesTest.kt')) && /countdownAndResendLabel/.test(read('app/src/test/java/com/kidscloud/app/v2/AuthRulesTest.kt')));
  must('AA JVM runner 纳入 AuthRules 与单测', read('../tests/android/run-jvm-tests.sh'), /v2\/AuthRules\.kt[\s\S]{0,5000}v2\/AuthRulesTest\.kt[\s\S]{0,5000}AuthRulesTest/);

  // 6) 引导 4 步 + 账户步骤 + 绑定后
  check('AA 引导 4 步：欢迎/连路由器/创建账号/绑路由器', /"欢迎使用小树守护"/.test(onboarding) && /"连接小树路由器"/.test(onboarding) && /"创建家长账号"/.test(onboarding) && /"绑定你的路由器"/.test(onboarding) && /"第 " \+ \(step \+ 1\) \+ " 步 \/ 共 4 步"/.test(onboarding));
  check('AA 引导账号步骤跳转注册/登录（带 fromOnboarding），成功后回绑定', /RegisterActivity\.intent\(this, fromOnboarding = true\)/.test(onboarding) && /putExtra\(LoginActivity\.EXTRA_FROM_ONBOARDING, true\)/.test(onboarding) && /resumeBindIntent/.test(onboarding) && /EXTRA_RESUME_BIND/.test(onboarding));
  check('AA 引导绑定：设备编号 + 6 位绑定码，成功后完成引导回首页', /V2RealRepository\.bindDevice\(deviceId, code\)/.test(onboarding) && /6 位绑定码/.test(onboarding) && /OnboardingPrefs\.markDone\(this@OnboardingActivity\)[\s\S]{0,300}goMain\(\)/.test(onboarding));
  check('AA 引导不再内嵌旧账号注册表单（无 submitAccount/旧注册）', !/submitAccount\(/.test(onboarding) && !/V2RealRepository\.register/.test(onboarding) && !/V2RealRepository\.login/.test(onboarding));
  check('AA 注册/找回后清理本地会话与账号缓存实现（AccountCaches）', /object AccountCaches/.test(accountCaches) && /AlertStore\.clear\(\)/.test(accountCaches) && /AlertPrefs\.resetEventCursor\(context\)/.test(accountCaches) && /AckQueue\.clear\(context\)/.test(accountCaches) && /tempReleaseUntilMs\.clear\(\)/.test(accountCaches) && /DemoV2Data\.realDevices = emptyList\(\)/.test(accountCaches));

  // 7) 单路由器 + 视觉重排（深绿 hero/白卡/状态色）
  check('AA 单路由器：主流程不提供多机/多路由器管理', /"我家路由器"/.test(devicePage) && /单台守护/.test(devicePage) && /一台路由器/.test(home) && !/多台路由器|多路由器|多机管理|切换路由器/.test(home + devicePage));
  check('AA 视觉：深绿 hero（Home/Device/Onboarding）+ 认证 authBrand/field', /AppUi\.heroCard/.test(home) && /AppUi\.heroCard/.test(devicePage) && /AppUi\.heroCard/.test(onboarding) && /AppUi\.authBrand/.test(login) && /AppUi\.authBrand/.test(register) && /AppUi\.authBrand/.test(forgot));
  check('AA 视觉：原型色系（深绿/纸白/状态色）与 hero 渐变 drawable 存在', /<color name="v2_brand">#1F9D6A<\/color>/.test(colors) && /<color name="v2_bg">#F3F4EF<\/color>/.test(colors) && /<color name="v2_danger">#DD5B53<\/color>/.test(colors) && fs.existsSync(A('app/src/main/res/drawable/v2_hero_green.xml')));
  check('AA 5 Tab 与首页态势 hero / 快捷块 / 今日摘要三宫格', /AppUi\.heroStat/.test(home) && /AppUi\.summaryTile/.test(home) && /quickTile\(/.test(home) && /"快捷操作"/.test(home) && /"今日摘要"/.test(home) && /"提醒 "/.test(home));
  check('AA 设备页/动态页视觉与业务保留', /AppUi\.heroStat/.test(devicePage) && /"连接的设备"/.test(devicePage) && /V2\.sectionHeader\(ctx, "实时网址 \/ 应用请求"\)/.test(activity) && /"暂未接入，以事件记录为准"/.test(activity) && /实时网址\/应用请求流暂未接入，当前展示设备事件记录。/.test(activity));
  check('AA 实时网址/应用请求仍不伪造数据（ActivityPage 无 URL/请求样例）', !/https?:\/\//.test(activity) && !/example\.com|请求列表|网址列表/.test(activity) && /AlertStore\.list\(AlertRules\.FILTER_ALL\)/.test(activity) && /host\.refreshEventsFromCloud\(\)/.test(activity));

  // 8) 我的保留项
  check('AA 我的：修改密码/帮助/家庭/隐私说明保留；帮助指向登录页忘记密码', /"修改密码"/.test(profile) && /"帮助"/.test(profile) && /"家庭与成员"/.test(profile) && /"隐私与日志保留"/.test(profile) && /忘记密码：在登录页点“忘记密码”/.test(profile) && /versionTaps/.test(profile));

  // 9) 新页面声明与主流程术语
  check('AA Manifest 声明注册/忘记密码页（不导出）', /android:name="\.v2\.RegisterActivity"[\s\S]{0,200}android:exported="false"/.test(manifest) && /android:name="\.v2\.ForgotPasswordActivity"[\s\S]{0,200}android:exported="false"/.test(manifest));
  const flowFiles = ['LoginActivity.kt', 'RegisterActivity.kt', 'ForgotPasswordActivity.kt', 'OnboardingActivity.kt', 'HomePage.kt', 'DevicePage.kt', 'ControlPage.kt', 'ActivityPage.kt', 'ProfilePage.kt', 'MainActivity.kt', 'DeviceDetailActivity.kt'];
  const badTerms = [];
  for (const rel of flowFiles) {
    const literals = v2Read(rel).match(/"(?:[^"\\]|\\.)*"/g) || [];
    for (const src of literals) {
      if (/mqtt|服务器|演示|示例|局域网直连/i.test(src)) badTerms.push(rel + ': ' + src.slice(0, 40));
    }
  }
  check('AA 认证/引导/五 Tab 主流程文案无 MQTT/服务器/演示/示例/局域网直连', badTerms.length === 0, badTerms.join('; '));
} catch (e) {
  bad('AA. 批次12（邮箱认证 + 新 UI）检查', String(e.message || e));
}

// ---------------------------------------------------------------------------
// 输出
// ---------------------------------------------------------------------------
const width = results.reduce((max, r) => Math.max(max, r.name.length), 0);
for (const r of results) {
  const tag = r.level === 'PASS' ? 'PASS' : r.level === 'FAIL' ? 'FAIL' : 'WARN';
  console.log(`[${tag}] ${r.name.padEnd(width)} ${r.detail || ''}`);
}

console.log('\n================ 汇总 ================');
console.log(`PASS=${pass}  WARN=${warn}  FAIL=${fail}`);
console.log('\n未验证项（不在本静态检查范围；详见 android-app/README.md §7.2/§11）：');
console.log('  - debug + staging(R8) APK 已构建并通过 aapt2 badging/类保留校验（README §7.2/§7.3）；release 正式签名/上架未验证');
console.log('  - lintVital（AGP release lint）未在本机跑完（内存受限跳过，CI assembleRelease 必跑）；R8 后运行时行为未真机验证');
console.log('  - demo 演示版（新 UI，README §14）已构建并复制到 deliverables/；页面点击/滚动/Canvas 图表渲染未真机验证');
console.log('  - 真机 A20 全链路（登录→绑定→retained 状态→下发 cmd→8s 内 result）未执行');
console.log('  - 与真实 EMQX 8883/Cloudflare 域名的 TLS 握手、证书链、NTP 时间未验证（APK 仍用占位 CA/域名）');
console.log('  - debug-overrides 抓包（Charles/mitmproxy）与 BKS 备选方案未验证');

if (fail > 0) {
  console.log('\n结果：FAIL —— Android 端静态契约不满足，修复后重跑。');
  process.exit(1);
}
console.log('\n结果：PASS（静态契约全部满足；release 正式签名、真机 A20 与 demo UI 实测仍需完成）');
