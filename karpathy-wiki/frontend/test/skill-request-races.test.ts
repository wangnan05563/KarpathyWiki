import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

const api = vi.hoisted(() => ({ fetch: vi.fn() }));

vi.mock('../src/utils/apiBase', () => ({
  API_BASE: '/wiki/api',
  apiFetch: api.fetch,
}));

import { useSkillStore } from '../src/stores/skill';

const skill = (id: string, enabled = true) => ({
  id,
  name: id,
  description: `${id} description`,
  format: 'md' as const,
  importedAt: '2026-11-24T00:00:00.000Z',
  size: 1,
  entryFile: 'SKILL.md',
  enabled,
});

function okJson(body: unknown) {
  return { ok: true, status: 200, json: async () => body };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  setActivePinia(createPinia());
  api.fetch.mockReset();
});

describe('技能 store 请求竞态', () => {
  it('详情 A 晚于 B 返回时，不得覆盖 B 的当前详情', async () => {
    const a = deferred<ReturnType<typeof okJson>>();
    const b = deferred<ReturnType<typeof okJson>>();
    api.fetch.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);

    const store = useSkillStore();
    const reqA = store.fetchSkillDetail('a');
    const reqB = store.fetchSkillDetail('b');
    b.resolve(okJson({ ...skill('b'), content: 'B', files: [] }));
    await reqB;
    a.resolve(okJson({ ...skill('a'), content: 'A', files: [] }));
    await reqA;

    expect(store.currentDetail?.id).toBe('b');
    expect(store.currentDetail?.content).toBe('B');
  });

  it('列表旧请求晚于新请求返回时，不得覆盖新列表', async () => {
    const oldList = deferred<ReturnType<typeof okJson>>();
    const newList = deferred<ReturnType<typeof okJson>>();
    api.fetch.mockReturnValueOnce(oldList.promise).mockReturnValueOnce(newList.promise);

    const store = useSkillStore();
    const first = store.fetchSkills();
    const second = store.fetchSkills();
    newList.resolve(okJson({ skills: [skill('new')] }));
    await second;
    oldList.resolve(okJson({ skills: [skill('old')] }));
    await first;

    expect(store.skills.map((s) => s.id)).toEqual(['new']);
    expect(store.loading).toBe(false);
  });

  it('启停成功后会作废在途列表快照，不把状态打回旧值', async () => {
    const staleList = deferred<ReturnType<typeof okJson>>();
    api.fetch
      .mockReturnValueOnce(staleList.promise)
      .mockResolvedValueOnce(okJson(skill('a', true)));

    const store = useSkillStore();
    store.skills = [skill('a', false)];
    const listReq = store.fetchSkills(); // 旧快照：a=false
    const toggleReq = store.setSkillEnabled('a', true);
    await toggleReq;
    staleList.resolve(okJson({ skills: [skill('a', false)] }));
    await listReq;

    expect(store.skills[0].enabled).toBe(true);
    expect(store.loading).toBe(false);
  });

  it('上传网络失败统一转为中文错误，不暴露 Failed to fetch', async () => {
    api.fetch.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const store = useSkillStore();
    const result = await store.uploadSkill(new File(['x'], 'demo.md'));
    expect(result).toBeNull();
    expect(store.error).toBe('网络连接失败，请检查网络后重试');
    expect(store.error).not.toContain('Failed to fetch');
  });
});
