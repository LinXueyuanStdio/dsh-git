#!/usr/bin/env node
/**
 * 宿主模块热重载探针 —— 回答「插件升级/重载时 `/dsh-git` 路由会不会把宿主带崩」。
 *
 * 背景(2026-12-30 用户现场):
 *
 *     dsh: fatal load failure: Error: webserver: duplicate prefix route "/dsh-git"
 *
 * 根因是 cordis 4.3 的 `isConstructor(fn)`(只看有没有 `prototype`)把
 * `export function apply(...)` 当成**类插件**:`new apply(ctx, config)` 调用的返回值
 * 被 `new` 当成实例,`runtime.callback(...)` 最终返回 `undefined` ⇒ `apply` 的返回值
 * **不会**被当成 disposer 收集。旧版只把路由 disposer 放在返回值里 ⇒ DSH 热更新
 * (插件升级)时旧 fiber 卸载了、`/dsh-git` 前缀却还留在宿主路由表里,新实例再
 * `register` 同一个前缀就抛错;它在异步初始化里、没人接的 promise ⇒
 * `unhandledRejection` ⇒ 整个 DSH 进程 exit 1。
 *
 * 本探针用**真 cordis**(4.3.0,与 @deepseek-ai/dsh@0.4.0-rc.2 同版本)+ **构建产物**
 * `lib/index.js` + 假 webServer/storageDomain/subprocess,验三件事:
 *
 * | # | 判据 | 为什么不是恒真 |
 * |---|---|---|
 * | R1 | 首次加载后 `/dsh-git` 路由在、且只注册了一次 | 注册是异步的,`register` 没被调用会读不到 |
 * | R2 | `ctx.registry.delete(插件)` 之后路由**真的**从路由表消失,storage domain 被 close | 旧代码在这里路由还在(这就是 bug) |
 * | R3 | 同一实例重新 `ctx.plugin(插件)` 后路由重新出现、无 unhandledRejection | 旧代码在这里抛 `duplicate prefix route` |
 * | S1 | 宿主里**已有一条孤儿 `/dsh-git` 路由**(模拟从 ≤1.3.0 旧版本热更新上来)时,新实例加载**不抛未处理拒绝**、进程存活 | 旧代码在这里直接把宿主带走 |
 * | S2 | 孤儿场景里新实例**跳过注册**(路由仍是旧 handler),且不修改/删除别人的路由 | 不能为了自保去摘别人的路由 |
 *
 * ## 用法
 *
 * ```bash
 * node scripts/probe-host-reload.mjs                 # 自动找 cordis
 * node scripts/probe-host-reload.mjs --cordis <path> # 指定 @deepseek-ai/cordis 入口
 * ```
 *
 * cordis 的自动查找顺序:环境变量 `DSH_CORDIS_ENTRY`、`npm root -g` 下的
 * `@deepseek-ai/dsh/node_modules/@deepseek-ai/cordis/lib/index.js`(全局装 dsh 的布局)、
 * `<global>/@deepseek-ai/cordis/lib/index.js`。都没找到 ⇒ 退出码 2(跳过),与
 * `scripts/check-*.mjs` 的约定一致。
 *
 * 退出码:0 = 全部通过;1 = 有判据失败;2 = 前置条件缺失(没构建 / 找不到 cordis)。
 *
 * @module dsh-git/scripts/probe-host-reload
 */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const REPO = resolve(import.meta.dirname, '..');

const argv = process.argv.slice(2);
const flag = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? undefined : argv[i + 1];
};

const failures = [];
const checks = [];
/** 断言并记账。 */
function check(id, label, ok, detail) {
  const pass = Boolean(ok);
  console.log(`  ${pass ? '✓' : '✗'} ${id} ${label}${detail === undefined ? '' : ` — ${detail}`}`);
  checks.push({ id, pass });
  if (!pass) {
    failures.push(id);
  }
}

/** @returns {Promise<string | undefined>} cordis 入口文件。 */
async function findCordis() {
  const explicit = flag('cordis') ?? process.env.DSH_CORDIS_ENTRY;
  if (explicit !== undefined && explicit !== '') {
    return existsSync(explicit) ? explicit : undefined;
  }
  let globalRoot = '';
  try {
    globalRoot = (await execFileAsync('npm', ['root', '-g'], { encoding: 'utf8' })).stdout.trim();
  } catch {
    // 没有 npm 也不影响:下面按环境变量/显式路径走。
  }
  const candidates = [
    globalRoot === '' ? undefined : join(globalRoot, '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai', 'cordis', 'lib', 'index.js'),
    globalRoot === '' ? undefined : join(globalRoot, '@deepseek-ai', 'cordis', 'lib', 'index.js'),
  ].filter((candidate) => typeof candidate === 'string');
  return candidates.find((candidate) => existsSync(candidate));
}

const built = join(REPO, 'lib', 'index.js');
if (!existsSync(built)) {
  console.error('跳过:lib/index.js 不存在,先运行 npm run build');
  process.exit(2);
}
const cordisEntry = await findCordis();
if (cordisEntry === undefined) {
  console.error('跳过:找不到 @deepseek-ai/cordis。用 --cordis <入口> 或 DSH_CORDIS_ENTRY 指定,或 npm i -g @deepseek-ai/dsh');
  process.exit(2);
}

const { Context } = await import(cordisEntry);
const plugin = await import(built);
console.log(`dsh-git 宿主热重载探针(cordis: ${cordisEntry})`);

/** 记录所有未处理拒绝 —— 宿主崩溃的现场就是它。 */
const rejections = [];
process.on('unhandledRejection', (reason) => {
  rejections.push(reason instanceof Error ? reason.message : String(reason));
});

/**
 * 假 webServer:与真 `@deepseek-ai/dsh-host-webserver` 同样「(kind, path) 重复即抛」。
 * 用普通对象而不是 `extends Service` 的类 —— lint 对 `.mjs` 里的类方法要求 accessibility
 * 修饰符(TS-only 语法),`ctx.provide` 直接给对象更省事,行为一样。
 */
function fakeWebServer() {
  /** @type {Map<string, { handler: Function }>} */
  const routes = new Map();
  const server = {
    routes,
    registerCalls: 0,
    disposeCalls: 0,
    register(route) {
      server.registerCalls += 1;
      if (routes.has(route.path)) {
        throw new Error(`webserver: duplicate ${route.kind} route "${route.path}"`);
      }
      routes.set(route.path, route);
      return () => {
        server.disposeCalls += 1;
        routes.delete(route.path);
      };
    },
  };
  return server;
}

/** 假 storageDomain:open 一次,记下 close 是否被调用。 */
function fakeStorage() {
  const state = { opens: 0, closes: 0 };
  return {
    state,
    service: {
      open: async () => {
        state.opens += 1;
        return {
          global: { get: () => undefined, set: async () => {} },
          close: async () => { state.closes += 1; },
        };
      },
    },
  };
}

/** 建一个带假 webServer/storageDomain/subprocess 的根 context。 */
async function makeRoot() {
  const ctx = new Context();
  const storage = fakeStorage();
  ctx.provide('subprocess', { exec: async () => ({}) });
  ctx.provide('storageDomain', storage.service);
  const server = fakeWebServer();
  ctx.provide('webServer', server);
  return { ctx, storage, server };
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
/** 等路由出现(最多 5s)。 */
async function waitRoute(server, present) {
  for (let i = 0; i < 100; i += 1) {
    if (server.routes.has('/dsh-git') === present) {
      return true;
    }
    await sleep(50);
  }
  return false;
}

// ---------------------------------------------------------------------------
// R1/R2/R3:正常加载 → 卸载 → 重载
// ---------------------------------------------------------------------------

console.log('\n[R] 正常加载 → fiber 卸载 → 同一进程重载');
{
  const { ctx, storage, server } = await makeRoot();

  const first = ctx.plugin(plugin);
  await first;
  await waitRoute(server, true);
  check('R1', '首次加载注册了 /dsh-git', server.routes.has('/dsh-git'),
    `register=${server.registerCalls} routes=${[...server.routes.keys()].join(',') || '(空)'}`);
  const firstHandler = server.routes.get('/dsh-git')?.handler;

  const oldFiber = first.ctx.fiber;
  ctx.registry.delete(plugin);
  await oldFiber.await();
  check('R2', 'fiber 卸载后路由被释放', !server.routes.has('/dsh-git'),
    `dispose=${server.disposeCalls} routes=${[...server.routes.keys()].join(',') || '(空)'}`);
  check('R2b', 'fiber 卸载时 storage domain 被 close', storage.state.closes >= 1,
    `closes=${storage.state.closes}`);

  const second = ctx.plugin(plugin);
  await second;
  await waitRoute(server, true);
  await sleep(400);
  check('R3a', '重载后 /dsh-git 换成了新实例的 handler(不是旧路由残留)',
    server.routes.has('/dsh-git') && server.routes.get('/dsh-git')?.handler !== firstHandler,
    `register=${server.registerCalls} dispose=${server.disposeCalls}`);
  check('R3b', '重载期间没有未处理拒绝', rejections.length === 0,
    rejections.join(' | ') || '0');
}

// ---------------------------------------------------------------------------
// S1/S2:宿主里已有孤儿路由(≤1.3.0 旧实例留下的)→ 新实例不许把宿主带崩
// ---------------------------------------------------------------------------

console.log('\n[S] 孤儿路由(旧版本热更新残留)→ 新实例降级存活');
{
  const { ctx, server } = await makeRoot();
  const orphanHandler = () => {};
  server.register({ kind: 'prefix', path: '/dsh-git', handler: orphanHandler });
  const before = server.routes.get('/dsh-git');

  const fiber = ctx.plugin(plugin);
  await fiber;
  await sleep(800);
  check('S1', '孤儿路由存在时新实例加载不产生未处理拒绝', rejections.length === 0,
    rejections.join(' | ') || '0');
  check('S2a', '孤儿路由没被新实例摘掉/替换', server.routes.get('/dsh-git') === before);
  check('S2b', '进程仍存活且新实例已尝试过注册', server.registerCalls >= 2,
    `register=${server.registerCalls}`);
}

console.log(`\n结果:${checks.filter((c) => c.pass).length}/${checks.length} 通过`);
if (failures.length > 0) {
  console.error(`失败判据:${failures.join(', ')}`);
  process.exit(1);
}
console.log('全部通过');
process.exit(0);
