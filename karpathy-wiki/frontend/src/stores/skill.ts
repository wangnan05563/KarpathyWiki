import { API_BASE, apiFetch } from '../utils/apiBase';
import { defineStore } from 'pinia';
import { ref, computed } from 'vue';
import type { SkillMeta, SkillDetail, SkillImportResult, SkillListResponse } from '../types';

// 列表/详情/启停/删除统一 10 秒超时：此前 fetch 挂起时页面会一直停在骨架屏或忙碌态
const REQUEST_TIMEOUT_MS = 10_000;
// 上传包含文件传输和写盘，慢网络需要更长窗口；不能用 10 秒误杀大文件导入
const UPLOAD_TIMEOUT_MS = 60_000;

function requestSignal(timeoutMs = REQUEST_TIMEOUT_MS): AbortSignal | undefined {
  // AbortSignal.timeout 在旧环境不可用时降级为无超时，保持原有兼容性
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    try {
      return AbortSignal.timeout(timeoutMs);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function requestErrorText(e: unknown, fallback: string, timeoutMs = REQUEST_TIMEOUT_MS): string {
  if (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
    return `请求超时（${timeoutMs / 1000} 秒），请检查网络后重试`;
  }
  const message = e instanceof Error ? e.message : '';
  // 浏览器网络层错误会直接给 "Failed to fetch"/"Load failed"/"NetworkError..."，
  // 对用户没有可操作信息，统一翻译成中文网络提示。
  if (/failed to fetch|load failed|networkerror/i.test(message)) {
    return '网络连接失败，请检查网络后重试';
  }
  return message || fallback;
}

// 技能导入 store：管理技能列表、上传状态、当前查看技能详情。
// 为什么需要 store：Skill.vue 切换视图后状态保留，避免重复请求列表；
//   上传进行中的状态也需跨视图保留，避免用户切走再切回时上传中断。
export const useSkillStore = defineStore('skill', () => {
  // 技能列表（按 importedAt 倒序）
  const skills = ref<SkillMeta[]>([]);

  // 当前查看的技能详情（null 表示未选择）
  const currentDetail = ref<SkillDetail | null>(null);

  // 列表加载状态
  const loading = ref(false);
  // error 用于操作型失败（上传/删除/启停）；
  // listError 专指列表加载/刷新失败，避免空列表时把上传失败误显示成「列表加载失败」
  const error = ref<string>('');
  const listError = ref<string>('');
  // 详情请求独立错误：详情失败不应把列表页的 error-banner 点亮
  const detailError = ref<string>('');

  // 上传状态
  const uploading = ref(false);
  const uploadProgress = ref(0); // 0-100
  const lastImportResult = ref<SkillImportResult | null>(null);
  const lastImportWarnings = ref<string[]>([]);

  // 请求序号：旧响应不能在更新的请求之后写回全局状态。
  let listRequestSeq = 0;
  let detailRequestSeq = 0;

  // 启停/删除成功时本地列表已被修改；仍在途的列表响应可能带回旧快照。
  // 作废它，同时收起 loading，避免旧 finally 因序号过期而把加载态永久卡住。
  function invalidateListResponses(): void {
    listRequestSeq++;
    loading.value = false;
  }

  // 技能总数
  const totalCount = computed(() => skills.value.length);

  // 总占用字节数
  const totalSize = computed(() => skills.value.reduce((sum, s) => sum + s.size, 0));

  // T02917 可用技能数：页头计数按 enabled 现算，禁用一项就必须少一项，
  //   不允许「只改图标不改计数」。
  const enabledCount = computed(() => skills.value.filter((s) => s.enabled).length);

  // T02917 切换启用状态：成功后用服务端返回的元数据覆盖本地那一条，
  //   避免前端乐观更新后与落盘结果不一致（例如禁用写盘失败却显示已禁用）。
  async function setSkillEnabled(id: string, enabled: boolean): Promise<boolean> {
    error.value = '';
    try {
      const res = await apiFetch(`${API_BASE}/skills/${encodeURIComponent(id)}/enabled`, {
        method: 'PATCH',
        body: JSON.stringify({ enabled }),
        signal: requestSignal(),
      });
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({ error: '切换启用状态失败' }));
        throw new Error(errBody.error || `切换启用状态失败：${res.status}`);
      }
      const meta: SkillMeta = await res.json();
      skills.value = skills.value.map((s) => (s.id === id ? { ...s, ...meta } : s));
      if (currentDetail.value?.id === id) {
        currentDetail.value = { ...currentDetail.value, enabled: meta.enabled };
      }
      invalidateListResponses();
      return true;
    } catch (e) {
      error.value = requestErrorText(e, '切换启用状态失败');
      return false;
    }
  }

  // 加载技能列表
  async function fetchSkills(): Promise<void> {
    const seq = ++listRequestSeq;
    loading.value = true;
    error.value = '';
    if (seq === listRequestSeq) listError.value = '';
    try {
      const res = await apiFetch(`${API_BASE}/skills`, { signal: requestSignal() });
      if (seq !== listRequestSeq) return;
      if (!res.ok) {
        throw new Error(`加载技能列表失败：${res.status}`);
      }
      const data: SkillListResponse = await res.json();
      if (seq !== listRequestSeq) return;
      // 按 importedAt 倒序（新导入的在前）
      skills.value = [...data.skills].sort((a, b) =>
        b.importedAt.localeCompare(a.importedAt),
      );
    } catch (e) {
      if (seq === listRequestSeq) {
        listError.value = requestErrorText(e, '加载技能列表失败');
      }
    } finally {
      if (seq === listRequestSeq) loading.value = false;
    }
  }

  // 上传技能包（multipart）
  // file: 用户选择的文件（.skill 或 .md）
  async function uploadSkill(file: File): Promise<SkillImportResult | null> {
    // store 本身也做互斥：多个入口（点击/拖拽）在视图守卫之外同时触发时，
    // 不能并发写 uploading / lastImportResult。
    if (uploading.value) return null;
    uploading.value = true;
    error.value = '';
    uploadProgress.value = 0;
    lastImportResult.value = null;
    lastImportWarnings.value = [];

    try {
      const formData = new FormData();
      formData.append('file', file);

      const res = await apiFetch(`${API_BASE}/skills/import`, {
        method: 'POST',
        body: formData,
        signal: requestSignal(UPLOAD_TIMEOUT_MS),
      });

      if (!res.ok) {
        const errBody = await res.json().catch(() => ({ error: '上传失败' }));
        throw new Error(errBody.error || `上传失败：${res.status}`);
      }

      const result: SkillImportResult = await res.json();
      lastImportResult.value = result;
      lastImportWarnings.value = result.warnings ?? [];

      // 上传成功后刷新列表
      await fetchSkills();
      uploadProgress.value = 100;
      return result;
    } catch (e) {
      error.value = requestErrorText(e, '上传技能失败', UPLOAD_TIMEOUT_MS);
      return null;
    } finally {
      uploading.value = false;
    }
  }

  // 查看技能详情
  async function fetchSkillDetail(id: string): Promise<SkillDetail | null> {
    const seq = ++detailRequestSeq;
    detailError.value = '';
    try {
      const res = await apiFetch(`${API_BASE}/skills/${encodeURIComponent(id)}`, {
        signal: requestSignal(),
      });
      if (seq !== detailRequestSeq) return null;
      if (!res.ok) {
        throw new Error(`获取技能详情失败：${res.status}`);
      }
      const detail: SkillDetail = await res.json();
      if (seq !== detailRequestSeq) return null;
      currentDetail.value = detail;
      return detail;
    } catch (e) {
      if (seq === detailRequestSeq) {
        detailError.value = requestErrorText(e, '获取技能详情失败');
      }
      return null;
    }
  }

  // 删除技能
  async function deleteSkill(id: string): Promise<boolean> {
    error.value = '';
    try {
      const res = await apiFetch(`${API_BASE}/skills/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        signal: requestSignal(),
      });
      if (!res.ok) {
        throw new Error(`删除技能失败：${res.status}`);
      }
      // 删除成功后从列表中移除
      skills.value = skills.value.filter((s) => s.id !== id);
      invalidateListResponses();
      // 如果当前查看的技能被删除，清空详情，并作废在途详情响应
      if (currentDetail.value?.id === id) {
        currentDetail.value = null;
        detailRequestSeq++;
      }
      return true;
    } catch (e) {
      error.value = requestErrorText(e, '删除技能失败');
      return false;
    }
  }

  // 清空错误状态
  function clearError(): void {
    error.value = '';
    listError.value = '';
  }

  // 清空当前详情
  function clearDetail(): void {
    detailRequestSeq++;
    currentDetail.value = null;
    detailError.value = '';
  }

  // 清空上传结果（关闭提示用）
  function clearImportResult(): void {
    lastImportResult.value = null;
    lastImportWarnings.value = [];
  }

  return {
    skills,
    currentDetail,
    loading,
    error,
    listError,
    detailError,
    uploading,
    uploadProgress,
    lastImportResult,
    lastImportWarnings,
    totalCount,
    totalSize,
    enabledCount,
    fetchSkills,
    uploadSkill,
    fetchSkillDetail,
    setSkillEnabled,
    deleteSkill,
    clearError,
    clearDetail,
    clearImportResult,
  };
});
