import type { PublishActor, SpaceRecord } from './types.js';
import { PublishError } from './store.js';

const LOCAL_ACTOR: PublishActor = { id: 'local-system', name: '本地管理员', role: 'admin' };

/** 鉴权关闭时保持既有的“单租户 = 管理员”部署语义。 */
export function actorFromSession(user: { userId?: string; username?: string; role?: string } | null | undefined, authEnabled: boolean): PublishActor {
  if (!authEnabled || !user?.userId) return LOCAL_ACTOR;
  if (user.role === 'admin') return { id: user.userId, name: user.username ?? user.userId, role: 'admin' };
  if (user.role === 'guest') return { id: user.userId, name: user.username ?? user.userId, role: 'reader' };
  return { id: user.userId, name: user.username ?? user.userId, role: 'space_owner' };
}

export function isSpaceOwner(space: SpaceRecord, actor: PublishActor): boolean {
  return actor.role === 'admin' || space.ownerId === actor.id;
}

export function isSpaceReviewer(space: SpaceRecord, actor: PublishActor): boolean {
  return actor.role === 'admin' || space.reviewerIds.includes(actor.id);
}

export function assertCanManageSpace(space: SpaceRecord, actor: PublishActor): void {
  if (!isSpaceOwner(space, actor)) throw new PublishError(403, '仅空间所有者或管理员可修改该空间');
}

export function assertCanReview(space: SpaceRecord, actor: PublishActor): void {
  if (!isSpaceReviewer(space, actor)) throw new PublishError(403, '仅该空间审阅人或管理员可审阅');
}

export function assertCanBuild(space: SpaceRecord, actor: PublishActor): void {
  if (!isSpaceOwner(space, actor) && !isSpaceReviewer(space, actor) && actor.role !== 'operator') {
    throw new PublishError(403, '当前角色无构建权限');
  }
}
