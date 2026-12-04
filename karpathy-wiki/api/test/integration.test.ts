import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  initUserStore,
  loadUsers,
  findUserByUsername,
  createUser,
  updateUser,
  deleteUser,
  resetUserStore,
} from '../src/auth/user-store.js';
import { createSession, validateSession, destroySession, clearAllSessions, getSessionCount } from '../src/auth/session.js';
import { checkPermission, checkPermissionWithStats, getCacheStats, resetCacheStats, invalidateRoleCache, clearPermissionCache } from '../src/auth/permission-cache.js';
import { initAuditLog, writeAuditLog, readAuditLog, flushAuditLog, resetAuditLog, createAuditEntry } from '../src/auth/audit-log.js';
import { hasPermission, getRolePermissions, getRolePermissionMatrix } from '../src/auth/rbac.js';
import { verifyPassword } from '../src/auth/password.js';
import { requirePermission } from '../src/middleware/auth.js';
// T02836：等待口径收进公共工具。本文件原先两处 `setTimeout(r, 5)` 都是在赌「真实时钟跨过了
// ttlMs=1ms 这个刻度」——Windows 时钟粒度可达 ~16ms，5ms 根本未必跨得过去；
// 而「过期」这件事本身是可观测的（缓存的 missCount / 会话是否还能验出），所以一律改为轮询真实状态。
import { NO_TIMER_CHAIN, waitForProgress } from './helpers/waitForProgress.js';

// T02836 等待口径清点（本文件卡面登记 2 处，均为 setTimeout(r, 5)）：
//  | 「TTL 到期后缓存失效」   | 等 5ms 后断言 `checkPermission()===true`（恒真，用例空跑） | 终点可观测（getCacheStats().missCount 由 1 变 2）→ waitForProgress；顺带把恒真断言换成可证伪判据 |
//  | 「会话过期后无效」       | 等 5ms 后断言 validateSession 为 null                      | 终点可观测（validateSession 由对象翻转为 null）→ waitForProgress；「未过期⇒非 null」由同组长期 TTL 用例负责，不在 1ms 会话上前置断言 |
// 两处都不保留定时出口：跨时钟刻度这件事本身可读数验证，赌时长只会红得没有信息量。

// 集成测试：验证不同角色（admin/user/guest）的权限边界
// 覆盖需求：
//   1. 管理员角色：拥有系统所有功能模块的访问和操作权限
//   2. 普通用户角色：仪表盘 + 知识浏览、知识图谱查看、知识库问答、帮助文档、关于（dashboard 已对全员开放）
//   3. 游客角色：与普通用户权限一致（dashboard 已对全员开放）
//   4. 防止权限越权访问
//   5. 权限缓存机制
//   6. 审计日志记录

const SECRET = 'integration-test-secret-16chars';

// 模拟 FastifyRequest（最小化）
function createMockRequest(overrides: Partial<{
  url: string;
  method: string;
  ip: string;
  currentUser: unknown;
}> = {}) {
  return {
    url: overrides.url ?? '/api/test',
    method: overrides.method ?? 'GET',
    headers: {},
    ip: overrides.ip ?? '127.0.0.1',
    currentUser: overrides.currentUser ?? undefined,
  } as any;
}

function createMockReply() {
  let sentCode = 200;
  let sentBody: unknown = null;
  let sent = false;
  return {
    code(c: number) { sentCode = c; return this; },
    send(body: unknown) { sentBody = body; sent = true; return this; },
    _state: { get code() { return sentCode; }, get body() { return sentBody; }, get sent() { return sent; } },
  } as any;
}

describe('集成测试：RBAC 权限边界', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wiki-int-test-'));
    clearAllSessions();
    clearPermissionCache();
    resetAuditLog();
    resetUserStore();
    await initAuditLog(path.join(tempDir, 'audit.log'));
    await initUserStore(path.join(tempDir, 'users.json'), 100000);
  });

  afterEach(async () => {
    clearAllSessions();
    clearPermissionCache();
    resetAuditLog();
    resetUserStore();
    try { await fs.rm(tempDir, { recursive: true, force: true }); } catch {}
  });

  describe('需求 1：管理员拥有全部功能', () => {
    it('管理员角色应拥有全部 15 个权限点', () => {
      const perms = getRolePermissions('admin');
      expect(perms).toHaveLength(15);
      const matrix = getRolePermissionMatrix();
      expect(matrix.admin).toHaveLength(15);
    });

    it('管理员对所有受保护菜单有访问权', () => {
      const protectedMenus = ['dashboard', 'ingest', 'progress', 'health', 'config', 'tunnel', 'cleanup', 'users'] as const;
      for (const p of protectedMenus) {
        expect(hasPermission('admin', p)).toBe(true);
      }
    });

    it('管理员会话通过 requirePermission 守卫', async () => {
      const session = createSession({ userId: 'u-admin', username: 'admin', role: 'admin', secret: SECRET });
      const validated = validateSession(session.token, SECRET);
      expect(validated?.role).toBe('admin');
      // 守卫应通过
      const guard = requirePermission('dashboard', 300000);
      const req = createMockRequest({
        currentUser: { userId: validated!.userId, username: validated!.username, role: validated!.role },
      });
      const reply = createMockReply();
      await guard(req, reply);
      expect(reply._state.sent).toBe(false);
    });
  });

  describe('需求 2：普通用户权限（含已开放的仪表盘）', () => {
    it('普通用户权限列表应为 [dashboard, browse, query, graph, help, about, publish]', () => {
      const perms = getRolePermissions('user');
      expect(perms).toEqual(['dashboard', 'browse', 'query', 'graph', 'help', 'about', 'publish']);
    });

    it('普通用户对受保护菜单（除已开放的仪表盘外）无访问权', () => {
      const protectedMenus = ['ingest', 'progress', 'health', 'config', 'tunnel', 'cleanup', 'users'] as const;
      for (const p of protectedMenus) {
        expect(hasPermission('user', p)).toBe(false);
      }
    });

    it('普通用户对公开菜单与发布工作台有访问权', () => {
      expect(hasPermission('user', 'browse')).toBe(true);
      expect(hasPermission('user', 'query')).toBe(true);
      expect(hasPermission('user', 'graph')).toBe(true);
      expect(hasPermission('user', 'publish')).toBe(true);
    });

    it('普通用户会话通过 browse、dashboard 与 publish 守卫', async () => {
      const session = createSession({ userId: 'u-user', username: 'user', role: 'user', secret: SECRET });
      const currentUser = { userId: session.userId, username: session.username, role: session.role };
      const browseGuard = requirePermission('browse', 300000);
      const browseReq = createMockRequest({ currentUser });
      const browseReply = createMockReply();
      await browseGuard(browseReq, browseReply);
      expect(browseReply._state.sent).toBe(false);

      const dashGuard = requirePermission('dashboard', 300000);
      const dashReq = createMockRequest({ currentUser });
      const dashReply = createMockReply();
      await dashGuard(dashReq, dashReply);
      expect(dashReply._state.sent).toBe(false);

      const publishGuard = requirePermission('publish', 300000);
      const publishReq = createMockRequest({ currentUser });
      const publishReply = createMockReply();
      await publishGuard(publishReq, publishReply);
      expect(publishReply._state.sent).toBe(false);
    });
  });

  describe('需求 3：游客权限比普通用户少发布权限', () => {
    it('游客权限应为普通用户权限去掉 publish', () => {
      const userPerms = getRolePermissions('user');
      const guestPerms = getRolePermissions('guest');
      expect(userPerms).toEqual([...guestPerms, 'publish']);
    });

    it('游客会话通过 browse 守卫，被 users 与 publish 守卫拒绝', async () => {
      const session = createSession({ userId: 'u-guest', username: 'guest', role: 'guest', secret: SECRET });
      const currentUser = { userId: session.userId, username: session.username, role: session.role };
      const browseGuard = requirePermission('browse', 300000);
      const browseReq = createMockRequest({ currentUser });
      const browseReply = createMockReply();
      await browseGuard(browseReq, browseReply);
      expect(browseReply._state.sent).toBe(false);

      for (const permission of ['users', 'publish'] as const) {
        const guard = requirePermission(permission, 300000);
        const req = createMockRequest({ currentUser });
        const reply = createMockReply();
        await guard(req, reply);
        expect(reply._state.code).toBe(403);
      }
    });
  });

  describe('需求 4：防止权限越权访问', () => {
    it('未登录用户访问受保护资源应返回 401', async () => {
      const guard = requirePermission('dashboard', 300000);
      const req = createMockRequest({ currentUser: undefined, url: '/api/dashboard' });
      const reply = createMockReply();
      await guard(req, reply);
      expect(reply._state.code).toBe(401);
    });

    it('普通用户伪造管理员角色仍会被拒绝（RBAC 静态表是权威源）', () => {
      // 即使前端伪造 user.role = 'admin'，后端 checkPermission 仍基于静态表
      // 这里直接验证 checkPermission 不依赖会话角色而依赖 RBAC 静态表
      // 实际场景：前端伪造的 role 不会传给后端，后端从 session 校验后读取真实 role
      expect(hasPermission('user', 'users')).toBe(false);
      expect(hasPermission('admin', 'dashboard')).toBe(true);
    });

    it('用户角色变更后旧会话权限应立即失效（destroyUserSessions）', async () => {
      const session = createSession({ userId: 'u1', username: 'admin', role: 'admin', secret: SECRET });
      // 模拟用户被降级为普通用户
      const { destroyUserSessions } = await import('../src/auth/session.js');
      destroyUserSessions('u1');
      const validated = validateSession(session.token, SECRET);
      expect(validated).toBeNull();
    });

    it('权限缓存清除后重新检查应返回新结果', () => {
      // 先缓存普通用户的结果（dashboard 现已开放）
      expect(checkPermission('user', 'dashboard')).toBe(true);
      // 清除缓存
      invalidateRoleCache('user');
      // 重新检查（RBAC 静态表仍是 true）
      expect(checkPermission('user', 'dashboard')).toBe(true);
    });
  });

  describe('需求 5：权限缓存机制', () => {
    it('缓存命中应加速后续检查', () => {
      const ttl = 60000;
      // 首次未命中
      checkPermission('admin', 'dashboard', ttl);
      // 第二次命中
      const r = checkPermission('admin', 'dashboard', ttl);
      expect(r).toBe(true);
    });

    it('TTL 到期后缓存失效', async () => {
      // T02836：原先 `checkPermission(...,1)` + `setTimeout(r, 5)` 再断言 `=== true`——
      // 那条断言恒真（缓存命中与回源都返回 true），等 5ms 只是「赌过期了」，用例其实是空跑。
      // 现在用带统计的入口：missCount 从 1 变 2 就是「缓存真的判过期并回源」的可观测终点。
      resetCacheStats();
      const TTL_MS = 1;
      checkPermissionWithStats('admin', 'dashboard', TTL_MS);
      expect(getCacheStats().missCount).toBe(1);
      // 轮询真实状态而不是赌时长：Windows 时钟粒度可达 ~16ms，ttlMs=1 是否跨过只有计数器知道
      await waitForProgress(
        'TTL 到期后再次检查计为未命中（缓存真的失效并回源）',
        () => {
          checkPermissionWithStats('admin', 'dashboard', TTL_MS);
          return getCacheStats().missCount >= 2;
        },
        { ...NO_TIMER_CHAIN, progress: () => `missCount=${getCacheStats().missCount} size=${getCacheStats().size}` },
      );
      expect(getCacheStats().missCount).toBeGreaterThanOrEqual(2);
      expect(checkPermission('admin', 'dashboard', 60000)).toBe(true);
    });

    it('角色级缓存清除应只影响该角色', () => {
      checkPermission('admin', 'dashboard');
      checkPermission('user', 'browse');
      invalidateRoleCache('admin');
      // user 缓存仍在
      const r = checkPermission('user', 'browse');
      expect(r).toBe(true);
    });
  });

  describe('需求 6：审计日志记录', () => {
    it('登录成功应记录审计日志', async () => {
      writeAuditLog(
        createAuditEntry({
          userId: 'u1',
          username: 'admin',
          action: 'login',
          resource: '/api/auth/login',
          ip: '127.0.0.1',
          result: 'success',
        }),
      );
      await flushAuditLog();
      const entries = await readAuditLog(path.join(tempDir, 'audit.log'));
      expect(entries.length).toBeGreaterThan(0);
      expect(entries[entries.length - 1].action).toBe('login');
      expect(entries[entries.length - 1].result).toBe('success');
    });

    it('登录失败应记录审计日志（不区分用户名/密码错误）', async () => {
      writeAuditLog(
        createAuditEntry({
          userId: null,
          username: 'unknown',
          action: 'login',
          resource: '/api/auth/login',
          ip: '192.168.1.100',
          result: 'fail',
          message: '用户名或密码错误',
        }),
      );
      await flushAuditLog();
      const entries = await readAuditLog(path.join(tempDir, 'audit.log'));
      const loginFail = entries.find((e) => e.action === 'login' && e.result === 'fail');
      expect(loginFail).toBeTruthy();
      expect(loginFail?.ip).toBe('192.168.1.100');
    });

    it('越权访问应记录 permission_denied 审计日志', async () => {
      // dashboard 已对全员开放，改用普通用户无权访问的 config 验证越权审计
      const guard = requirePermission('config', 300000);
      const req = createMockRequest({
        currentUser: { userId: 'u-user', username: 'user', role: 'user' },
        url: '/api/config',
        method: 'GET',
        ip: '10.0.0.5',
      });
      const reply = createMockReply();
      await guard(req, reply);
      await flushAuditLog();
      const entries = await readAuditLog(path.join(tempDir, 'audit.log'));
      const denied = entries.find((e) => e.action === 'permission_denied');
      expect(denied).toBeTruthy();
      expect(denied?.ip).toBe('10.0.0.5');
      expect(denied?.result).toBe('fail');
    });

    it('用户管理操作应记录审计日志', async () => {
      // 创建用户
      const newUser = await createUser({ username: 'newuser', password: 'pwd', role: 'user' });
      writeAuditLog(
        createAuditEntry({
          userId: 'u-admin',
          username: 'admin',
          action: 'user_create',
          resource: `/api/auth/users/${newUser.id}`,
          ip: '127.0.0.1',
          result: 'success',
          message: `创建用户 ${newUser.username}`,
        }),
      );
      await flushAuditLog();
      const entries = await readAuditLog(path.join(tempDir, 'audit.log'));
      const create = entries.find((e) => e.action === 'user_create');
      expect(create).toBeTruthy();
      expect(create?.message).toContain('newuser');
    });

    it('审计日志应按时间顺序追加', async () => {
      for (let i = 0; i < 5; i++) {
        writeAuditLog(
          createAuditEntry({
            userId: `u${i}`,
            username: `user${i}`,
            action: 'login',
            resource: '/api/auth/login',
            ip: '127.0.0.1',
            result: 'success',
          }),
        );
      }
      await flushAuditLog();
      const entries = await readAuditLog(path.join(tempDir, 'audit.log'));
      // 时间戳应单调递增
      for (let i = 1; i < entries.length; i++) {
        const prev = new Date(entries[i - 1].ts).getTime();
        const curr = new Date(entries[i].ts).getTime();
        expect(curr).toBeGreaterThanOrEqual(prev);
      }
    });
  });

  describe('端到端：登录 → 会话 → 权限校验 → 审计', () => {
    it('管理员完整流程', async () => {
      // 1. 查找用户
      const admin = await findUserByUsername('admin');
      expect(admin).not.toBeNull();
      // 2. 验证密码
      const pwdOk = await verifyPassword('admin123', admin!.salt, admin!.passwordHash, 100000);
      expect(pwdOk).toBe(true);
      // 3. 创建会话
      const session = createSession({
        userId: admin!.id,
        username: admin!.username,
        role: admin!.role,
        secret: SECRET,
      });
      expect(session.token).toBeTruthy();
      // 4. 验证会话
      const validated = validateSession(session.token, SECRET);
      expect(validated?.username).toBe('admin');
      // 5. 权限校验通过
      expect(hasPermission(validated!.role, 'users')).toBe(true);
      // 6. 审计日志
      writeAuditLog(
        createAuditEntry({
          userId: validated!.userId,
          username: validated!.username,
          action: 'login',
          resource: '/api/auth/login',
          ip: '127.0.0.1',
          result: 'success',
        }),
      );
      await flushAuditLog();
      const entries = await readAuditLog(path.join(tempDir, 'audit.log'));
      expect(entries[entries.length - 1].action).toBe('login');
    });

    it('普通用户完整流程（含越权拒绝）', async () => {
      const user = await findUserByUsername('user');
      expect(await verifyPassword('user123', user!.salt, user!.passwordHash, 100000)).toBe(true);
      const session = createSession({
        userId: user!.id,
        username: user!.username,
        role: user!.role,
        secret: SECRET,
      });
      const validated = validateSession(session.token, SECRET);
      // browse 通过
      expect(hasPermission(validated!.role, 'browse')).toBe(true);
      // users 被拒
      expect(hasPermission(validated!.role, 'users')).toBe(false);
      // 审计日志记录越权
      writeAuditLog(
        createAuditEntry({
          userId: validated!.userId,
          username: validated!.username,
          action: 'permission_denied',
          resource: '/api/auth/users',
          ip: '127.0.0.1',
          result: 'fail',
          message: '角色 user 无权限访问 users',
        }),
      );
      await flushAuditLog();
      const entries = await readAuditLog(path.join(tempDir, 'audit.log'));
      const denied = entries.find((e) => e.action === 'permission_denied');
      expect(denied).toBeTruthy();
    });

    it('游客完整流程', async () => {
      const guest = await findUserByUsername('guest');
      expect(await verifyPassword('guest123', guest!.salt, guest!.passwordHash, 100000)).toBe(true);
      const session = createSession({
        userId: guest!.id,
        username: guest!.username,
        role: guest!.role,
        secret: SECRET,
      });
      const validated = validateSession(session.token, SECRET);
      expect(hasPermission(validated!.role, 'browse')).toBe(true);
      // 仪表盘已开放给所有用户（含游客）
      expect(hasPermission(validated!.role, 'dashboard')).toBe(true);
    });
  });

  describe('安全要求验证', () => {
    it('默认管理员密码不可为空', async () => {
      const admin = await findUserByUsername('admin');
      expect(admin?.passwordHash).toBeTruthy();
      expect(admin?.salt).toBeTruthy();
    });

    it('用户被禁用后仍可通过密码验证（前端需先检查 enabled）', async () => {
      const user = await findUserByUsername('user');
      await updateUser(user!.id, { enabled: false });
      const updated = await findUserByUsername('user');
      expect(updated?.enabled).toBe(false);
      // 密码哈希仍可验证
      expect(await verifyPassword('user123', updated!.salt, updated!.passwordHash, 100000)).toBe(true);
    });

    it('最后一个管理员不可删除（防止系统失去管理入口）', async () => {
      const admin = await findUserByUsername('admin');
      await expect(deleteUser(admin!.id)).rejects.toThrow('系统至少保留一个管理员');
    });

    it('会话 token 防伪造（HMAC 签名校验）', () => {
      const session = createSession({ userId: 'u1', username: 'a', role: 'admin', secret: SECRET });
      const parts = session.token.split('.');
      const tampered = `${parts[0]}.tamperedHmac`;
      expect(validateSession(tampered, SECRET)).toBeNull();
    });

    it('会话过期后无效', async () => {
      const session = createSession({
        userId: 'u1',
        username: 'a',
        role: 'admin',
        secret: SECRET,
        ttlMs: 1,
      });
      // T02836：终点可观测（validateSession 由有效翻转为 null 就是过期判定生效）→ 轮询真实状态。
      // 原先的 `setTimeout(r, 5)` 是赌真实时钟跨过 ttlMs=1：Windows 粒度可达 ~16ms，
      // 赌不赢时 validateSession 仍返回会话，用例红得毫无信息量。
      // 「有效 ⇒ 非 null」这一半不在这里断言：ttlMs=1 的会话起跑时可能已经跨格，
      // 前置断言本身又变成赌时长（实测首轮即红）；同组 '会话 token 防伪造' 与本文件的
      // 长期 TTL 用例已经把「未过期时能取回会话」锁住了，翻转判据不会假绿。
      await waitForProgress(
        'ttlMs=1 的会话过期后 validateSession 返回 null',
        () => validateSession(session.token, SECRET) === null,
        { ...NO_TIMER_CHAIN, progress: () => `sessions=${getSessionCount()}` },
      );
      expect(validateSession(session.token, SECRET)).toBeNull();
    });
  });
});
