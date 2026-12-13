/**
 * 测试目录兼容入口（非测试文件本身、不被自动发现规则匹配）。
 *
 * Node >= 21 的 test runner 把位置参数按 glob/文件解析；`node --test test/` 传入目录时
 * 会把目录当作入口模块执行。test/package.json 的 "main" 指向本文件，使目录写法可用：
 *   node --test test/                 # 目录兼容写法（import 全部测试文件）
 *   npm test                          # 推荐：node --test test/*.test.js（显式 glob，不扫描 helpers/）
 *   node --test test/schema.test.js   # 单文件
 *
 * 注意：集成测试（schema/mqtt-contract/bind-api）需要 devDependencies 已安装
 * （@electric-sql/pglite 进程内真 Postgres）；不依赖 docker/网络/真实 postgres，见 docs/04 §6。
 */
import './test/policy.test.js';
import './test/lockout.test.js';
import './test/schema.test.js';
import './test/mqtt-contract.test.js';
import './test/bind-api.test.js';
