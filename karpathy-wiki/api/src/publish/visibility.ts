import type { PublishVisibility, SpaceRecord } from './types.js';

export interface PageVisibilityInput {
  frontmatter?: Record<string, unknown>;
}

/**
 * 可见性优先级：private > unlisted > public。
 * 页面自己 private 永远优先；space private 时全部 private；
 * space unlisted 时 public 页降级为 unlisted；space public 不能提升页面 private/unlisted。
 */
export function resolvePageVisibility(
  page: PageVisibilityInput,
  spaceVisibility: PublishVisibility,
): PublishVisibility {
  const fm = page.frontmatter ?? {};
  const pageVisibility = normalizePageVisibility(fm);
  if (pageVisibility === 'private') return 'private';
  if (spaceVisibility === 'private') return 'private';
  if (spaceVisibility === 'unlisted') {
    return pageVisibility === 'unlisted' ? 'unlisted' : 'unlisted';
  }
  return pageVisibility === 'unlisted' ? 'unlisted' : 'public';
}

export function normalizePageVisibility(fm: Record<string, unknown>): PublishVisibility {
  if (fm.private === true || fm.private === 'true') return 'private';
  const raw = String(fm.visibility ?? fm.publish_visibility ?? '').toLowerCase();
  if (raw === 'private') return 'private';
  if (raw === 'unlisted') return 'unlisted';
  return 'public';
}

export function spaceAllowsVisibility(space: SpaceRecord, visibility: PublishVisibility): boolean {
  if (visibility === 'private') return false;
  if (space.visibility === 'private') return false;
  return true;
}

export function isPageSelectable(fm: Record<string, unknown>, spaceVisibility: PublishVisibility): boolean {
  return resolvePageVisibility({ frontmatter: fm }, spaceVisibility) !== 'private';
}
