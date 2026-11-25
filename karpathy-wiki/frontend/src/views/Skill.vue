<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount, nextTick, reactive } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { useSkillStore } from '../stores/skill';
// T02476（PRD X2/X8）：加载/空态统一走 StateBlock，加载文案一律中文省略号
import StateBlock from '../components/StateBlock.vue';
import { useIsMobile } from '../composables/useIsMobile';
import { apiErrorMessage } from '../utils/apiError';
import type { SkillMeta } from '../types';
import { buildContentOutline } from '../utils/skillMarkdown';

const store = useSkillStore();
// L2：窄屏走 mobile 皮肤，避免 StateBlock 的桌面 topic token 在移动端主题下失真
const { isMobile } = useIsMobile();
const stateBlockVariant = computed(() => (isMobile.value ? 'mobile' : 'desktop'));

// 视图模式：list 列表 / detail 详情
const viewMode = ref<'list' | 'detail'>('list');
// 详情请求独立 loading/error：此前用 currentDetail 为空判断，接口失败会永远停在骨架屏
const detailLoading = ref(false);
const detailError = ref('');
const detailSkillId = ref('');
// 33k 字长正文无法快速带走，提供一键复制全文，按钮原地给出结果反馈
const copyStatus = ref<'idle' | 'copying' | 'copied' | 'failed'>('idle');
let copyTimer: ReturnType<typeof setTimeout> | undefined;
let copySeq = 0;
// 同一技能的启用请求未返回前不接受第二次 change，避免两个 PATCH 乱序
const pendingEnabled = reactive(new Set<string>());
// 详情请求序号：返回/切换技能时作废在途响应，避免旧详情覆盖新详情
let detailSeq = 0;

// 长正文按标题跳转：只解析围栏代码块外的 1–3 级标题，避免把 shell 注释当成目录
const tocOpen = ref(false);
const skillContentRef = ref<HTMLElement | null>(null);

const contentOutline = computed(() => buildContentOutline(store.currentDetail?.content ?? ''));
const contentHeadings = computed(() => contentOutline.value.headings);
const contentHtml = computed(() => contentOutline.value.html);

function jumpToHeading(id: string): void {
  const anchor = skillContentRef.value?.querySelector<HTMLElement>(`[id="${id}"]`);
  if (anchor?.scrollIntoView) {
    anchor.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }
  tocOpen.value = false;
}

// 文件上传相关
const fileInput = ref<HTMLInputElement | null>(null);
const dragOver = ref(false);

// 搜索关键字
const searchKeyword = ref('');

// 格式筛选
const formatFilter = ref<'all' | 'zip' | 'md'>('all');

// 格式化文件大小
function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

// 格式化时间
function formatDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  try {
    return d.toLocaleString('zh-CN', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

// 过滤后的技能列表
const filteredSkills = computed(() => {
  let list = store.skills;
  if (formatFilter.value !== 'all') {
    list = list.filter((s) => s.format === formatFilter.value);
  }
  if (searchKeyword.value.trim()) {
    const kw = searchKeyword.value.trim().toLowerCase();
    list = list.filter(
      (s) =>
        s.name.toLowerCase().includes(kw) ||
        s.id.toLowerCase().includes(kw) ||
        s.description.toLowerCase().includes(kw),
    );
  }
  return list;
});

// 是否处于筛选状态：空态按钮必须真正清掉格式筛选，不能只清关键词
const hasActiveFilters = computed(
  () => formatFilter.value !== 'all' || searchKeyword.value.trim() !== '',
);

const filteredEmptyDesc = computed(() =>
  formatFilter.value !== 'all'
    ? '当前格式筛选没有结果，清空筛选后可查看全部技能'
    : '换个关键词，或清空筛选查看全部技能',
);

function clearFilters(): void {
  searchKeyword.value = '';
  formatFilter.value = 'all';
}

// 错误态保留 HTTP 状态码便于定位，但不把原始 Error 文案直接抛给用户
const listErrorText = computed(() => {
  if (store.listError.startsWith('请求超时')) return '技能列表请求超时，请检查网络后重试';
  if (store.listError.startsWith('网络连接失败')) return '技能列表网络连接失败，请检查网络后重试';
  const status = /^加载技能列表失败：?(\d{3})$/.exec(store.listError)?.[1];
  return status ? `技能列表加载失败（${status}），请重试` : '技能列表加载失败，请重试';
});
const detailErrorText = computed(() => {
  if (detailError.value.startsWith('请求超时')) return '技能详情请求超时，请检查网络后重试';
  if (detailError.value.startsWith('网络连接失败')) return '技能详情网络连接失败，请检查网络后重试';
  const status = /^获取技能详情失败：?(\d{3})$/.exec(detailError.value)?.[1];
  return status ? `技能详情加载失败（${status}），请重试` : '技能详情加载失败，请重试';
});
// 操作型错误统一走 API 文案映射，避免错误条直接暴露后端英文
const operationErrorText = computed(() => (store.error ? apiErrorMessage('操作失败', store.error) : ''));

// 触发文件选择
function triggerFileSelect(): void {
  if (store.uploading) return;
  fileInput.value?.click();
}

// 校验文件扩展名
function isValidSkillFile(file: File): boolean {
  const name = file.name.toLowerCase();
  return name.endsWith('.skill') || name.endsWith('.md');
}

// 处理文件选择
async function handleFileSelect(e: Event): Promise<void> {
  const target = e.target as HTMLInputElement;
  if (!target.files || target.files.length === 0) return;
  const file = target.files[0];
  await uploadFile(file);
  // 清空 input 的 value 允许重复上传同名文件
  target.value = '';
}

// 处理拖拽放下
async function handleDrop(e: DragEvent): Promise<void> {
  dragOver.value = false;
  if (!e.dataTransfer?.files || e.dataTransfer.files.length === 0) return;
  const file = e.dataTransfer.files[0];
  await uploadFile(file);
}

// 上传文件
async function uploadFile(file: File): Promise<void> {
  if (store.uploading) return;
  if (!isValidSkillFile(file)) {
    ElMessage.warning('仅支持 .skill（ZIP 归档）或 .md（Markdown）文件');
    return;
  }
  if (file.size > 10 * 1024 * 1024) {
    ElMessage.warning('文件大小不能超过 10MB');
    return;
  }

  const result = await store.uploadSkill(file);
  if (result) {
    ElMessage.success(`技能 "${result.skill.name}" 导入成功`);
    if (store.listError) {
      ElMessage.warning('技能已导入，但列表刷新失败，请点击刷新重试');
    }
    if (result.warnings.length > 0) {
      // 有警告时用 MessageBox 展示详情
      await ElMessageBox.alert(
        result.warnings.map((w) => `• ${w}`).join('\n'),
        '导入完成（含警告）',
        { type: 'warning', confirmButtonText: '知道了' },
      ).catch(() => {});
    }
  } else if (store.error) {
    ElMessage.error(apiErrorMessage('技能导入失败', store.error));
  }
}

// 查看详情：区分进行中 / 失败 / 成功，失败时可原地重试而不是无限骨架屏
async function loadDetail(id: string): Promise<void> {
  const seq = ++detailSeq;
  detailLoading.value = true;
  detailError.value = '';
  const detail = await store.fetchSkillDetail(id);
  if (seq !== detailSeq) return;
  detailLoading.value = false;
  if (!detail) {
    detailError.value = store.detailError || '获取技能详情失败';
  }
}

// execCommand 兜底：Clipboard API 在无用户激活/权限受限时可能长时间 pending，不能把按钮卡在“复制中”
function copyViaTextarea(text: string): boolean {
  const area = document.createElement('textarea');
  try {
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.left = '-9999px';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    return typeof document.execCommand === 'function' && document.execCommand('copy');
  } catch {
    return false;
  } finally {
    area.remove();
  }
}

function scheduleCopyReset(): void {
  if (copyTimer) clearTimeout(copyTimer);
  copyTimer = setTimeout(() => {
    copyStatus.value = 'idle';
  }, 2000);
}

// 复制 SKILL.md 全文：优先 Clipboard API，超时或失败时退回 execCommand，避免无反馈/永久“复制中”
async function copySkillContent(): Promise<void> {
  if (copyStatus.value === 'copying') return;
  const detailId = store.currentDetail?.id;
  const text = store.currentDetail?.content ?? '';
  if (!text) {
    copyStatus.value = 'failed';
    scheduleCopyReset();
    return;
  }

  const seq = ++copySeq;
  copyStatus.value = 'copying';
  let copied = false;
  let clipboardTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (navigator.clipboard?.writeText) {
      await Promise.race([
        navigator.clipboard.writeText(text),
        new Promise<void>((_, reject) => {
          clipboardTimer = setTimeout(() => reject(new Error('clipboard timeout')), 2500);
        }),
      ]);
      copied = true;
    }
  } catch {
    copied = false;
  } finally {
    if (clipboardTimer) clearTimeout(clipboardTimer);
  }
  if (!copied) copied = copyViaTextarea(text);

  // 用户可能已经返回列表/打开另一条技能，旧复制结果不能改写新详情按钮。
  if (seq !== copySeq || store.currentDetail?.id !== detailId) return;
  copyStatus.value = copied ? 'copied' : 'failed';
  scheduleCopyReset();
}

async function viewDetail(skill: SkillMeta): Promise<void> {
  tocOpen.value = false;
  copyStatus.value = 'idle';
  viewMode.value = 'detail';
  detailSkillId.value = skill.id;
  await loadDetail(skill.id);
}

function retryDetail(): void {
  if (detailSkillId.value) void loadDetail(detailSkillId.value);
}

// 返回列表
function backToList(): void {
  detailSeq++;
  copySeq++;
  if (copyTimer) clearTimeout(copyTimer);
  viewMode.value = 'list';
  tocOpen.value = false;
  copyStatus.value = 'idle';
  detailLoading.value = false;
  detailError.value = '';
  detailSkillId.value = '';
  store.clearDetail();
}

// 删除技能
async function handleDelete(skill: SkillMeta): Promise<void> {
  try {
    await ElMessageBox.confirm(
      `确定要删除技能 "${skill.name}" 吗？此操作不可撤销。`,
      '删除确认',
      {
        type: 'warning',
        confirmButtonText: '删除',
        cancelButtonText: '取消',
        confirmButtonClass: 'el-button--danger',
      },
    );
  } catch {
    return; // 用户取消
  }

  const ok = await store.deleteSkill(skill.id);
  if (ok) {
    ElMessage.success(`技能 "${skill.name}" 已删除`);
  } else {
    ElMessage.error(apiErrorMessage('删除失败', store.error));
  }
}

// 刷新列表：失败时由 error-banner / 全屏错误态承接，不再叠加同文案 toast
async function refreshList(): Promise<void> {
  await store.fetchSkills();
}

// 切换启用状态（T02917）
// 为什么不做乐观更新：禁用要写回 SKILL.md，写盘失败时界面不能先显示「已禁用」；
// 统一等 PATCH 返回后用服务端元数据覆盖那一条。
async function toggleEnabled(skill: SkillMeta, next: boolean): Promise<void> {
  if (pendingEnabled.has(skill.id)) return;
  pendingEnabled.add(skill.id);
  try {
    const ok = await store.setSkillEnabled(skill.id, next);
    if (ok) {
      ElMessage.success(next ? `技能 "${skill.name}" 已启用` : `技能 "${skill.name}" 已禁用`);
    } else {
      ElMessage.error(apiErrorMessage('切换启用状态失败', store.error));
    }
  } finally {
    pendingEnabled.delete(skill.id);
  }
}

onMounted(() => {
  // 首次进入页面加载列表
  if (store.skills.length === 0) {
    store.fetchSkills();
  }
});

onBeforeUnmount(() => {
  // 页面被切走时，作废详情/复制结果并清掉反馈计时器
  detailSeq++;
  copySeq++;
  if (copyTimer) clearTimeout(copyTimer);
});
</script>

<template>
  <div class="skill-page" :class="{ 'is-detail': viewMode === 'detail' }">
    <div class="glass-card skill-card">
      <div class="card-deco"></div>

      <!-- 页头 -->
      <div class="skill-head">
        <div class="head-text">
          <h2 class="head-title grad-text">技能管理</h2>
          <p class="head-tip">导入 · 浏览 · 删除外部技能资源</p>
        </div>
        <div class="head-stats">
          <div class="stat-item">
            <span class="stat-value">{{ store.totalCount }}</span>
            <span class="stat-label">技能总数</span>
          </div>
          <!-- T02917：可用技能数随启用状态实时变化，禁用一项就少一项 -->
          <div class="stat-item">
            <span class="stat-value">{{ store.enabledCount }}</span>
            <span class="stat-label">可用技能</span>
          </div>
          <div class="stat-item">
            <span class="stat-value">{{ formatSize(store.totalSize) }}</span>
            <span class="stat-label">占用空间</span>
          </div>
        </div>
      </div>

      <!-- 列表视图 -->
      <div v-if="viewMode === 'list'" class="list-view">
        <!-- 上传区 -->
        <div
          class="upload-zone"
          :class="{ 'drag-over': dragOver, 'uploading': store.uploading }"
          role="button"
          tabindex="0"
          :aria-label="store.uploading ? '正在上传技能文件' : '导入技能：点击或拖拽 .skill 或 .md 文件，最大 10MB'"
          :aria-disabled="store.uploading"
          :aria-busy="store.uploading"
          @click="triggerFileSelect"
          @keydown.enter.prevent="triggerFileSelect"
          @keydown.space.prevent="triggerFileSelect"
          @dragover.prevent="dragOver = true"
          @dragleave.prevent="dragOver = false"
          @drop.prevent="handleDrop"
        >
          <input
            ref="fileInput"
            type="file"
            accept=".skill,.md"
            class="file-input"
            @change="handleFileSelect"
          />
          <div class="upload-icon">
            <svg width="40" height="40" viewBox="0 0 24 24" fill="none">
              <path
                d="M12 16V4M12 4l-4 4M12 4l4 4M4 16v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"
                stroke="currentColor"
                stroke-width="1.5"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
            </svg>
          </div>
          <div class="upload-text">
            <span class="upload-title">{{ store.uploading ? '正在上传...' : '点击或拖拽文件到此处' }}</span>
            <span class="upload-hint upload-hint-full">支持 .skill（ZIP 归档）和 .md（Markdown）格式，最大 10MB</span>
            <span class="upload-hint upload-hint-compact">支持 .skill / .md，最大 10MB</span>
          </div>
        </div>

        <!-- 工具栏 -->
        <div class="toolbar">
          <div class="toolbar-left">
            <input
              v-model="searchKeyword"
              type="search"
              class="search-input"
              aria-label="搜索技能名称、ID 或描述"
              placeholder="搜索技能名称、ID 或描述…"
            />
            <div class="format-filter" role="group" aria-label="按技能格式筛选">
              <button
                v-for="opt in [{ v: 'all', l: '全部' }, { v: 'zip', l: 'ZIP' }, { v: 'md', l: 'MD' }]"
                :key="opt.v"
                type="button"
                class="filter-btn"
                :class="{ active: formatFilter === opt.v }"
                :aria-pressed="formatFilter === opt.v"
                @click="formatFilter = opt.v as 'all' | 'zip' | 'md'"
              >
                {{ opt.l }}
              </button>
            </div>
          </div>
          <button
            type="button"
            class="refresh-btn"
            :disabled="store.loading"
            :aria-label="store.loading ? '正在刷新技能列表' : '刷新技能列表'"
            @click="refreshList"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
              <path
                d="M3 12a9 9 0 0 1 15-6.7L21 8M21 3v5h-5M21 12a9 9 0 0 1-15 6.7L3 16M3 21v-5h5"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
            </svg>
            <span>{{ store.loading ? '加载中' : '刷新' }}</span>
          </button>
        </div>

        <!-- 错误提示：已有列表时保留局部失败原因，首屏失败交给下方错误态 -->
        <div v-if="(store.error || store.listError) && store.skills.length > 0" class="error-banner">
          <span>{{ store.listError ? listErrorText : operationErrorText }}</span>
          <button type="button" class="close-btn" aria-label="关闭错误提示" @click="store.clearError()">×</button>
        </div>

        <!-- 技能列表 -->
        <div class="skills-list">
          <StateBlock
            v-if="store.loading && store.skills.length === 0"
            state="loading"
            :variant="stateBlockVariant"
            :skeleton-rows="4"
            loading-text="正在加载技能列表…"
          />
          <StateBlock
            v-else-if="store.listError && store.skills.length === 0"
            state="error"
            :variant="stateBlockVariant"
            :error-text="listErrorText"
            retry-label="重新加载"
            @retry="refreshList"
          />
          <StateBlock
            v-else-if="filteredSkills.length === 0 && store.skills.length === 0"
            state="empty"
            :variant="stateBlockVariant"
            empty-title="还没有导入技能"
            empty-desc="技能是 .skill 或 .md 文件，导入后即可在这里查看和调用"
          >
            <template #action>
              <el-button class="neon-btn" size="small" @click="triggerFileSelect">导入技能</el-button>
            </template>
          </StateBlock>
          <StateBlock
            v-else-if="filteredSkills.length === 0"
            state="empty"
            :variant="stateBlockVariant"
            empty-title="未找到匹配的技能"
            :empty-desc="filteredEmptyDesc"
          >
            <template #action>
              <el-button v-if="hasActiveFilters" class="neon-btn" size="small" @click="clearFilters">清空筛选</el-button>
            </template>
          </StateBlock>
          <div
            v-for="skill in filteredSkills"
            :key="skill.id"
            class="skill-item hover-glow"
            :class="{ 'is-disabled': !skill.enabled }"
          >
            <div class="skill-icon">
              <span class="format-badge" :class="`format-${skill.format}`">{{ skill.format.toUpperCase() }}</span>
            </div>
            <div
              class="skill-main"
              role="button"
              tabindex="0"
              :aria-label="`查看技能 ${skill.name} 的详情`"
              @click="viewDetail(skill)"
              @keydown.enter.prevent="viewDetail(skill)"
              @keydown.space.prevent="viewDetail(skill)"
            >
              <div class="skill-name-row">
                <span class="skill-name">{{ skill.name }}</span>
                <span v-if="skill.id !== skill.name" class="skill-id">{{ skill.id }}</span>
                <span class="status-badge skill-state-badge" :class="skill.enabled ? 'status-on' : 'status-off'">
                  {{ skill.enabled ? '启用' : '已禁用' }}
                </span>
                <!-- T04554：SKILL.md frontmatter 坏时描述会回落正文首段，不是作者声明 -->
                <span v-if="skill.metadataError" class="status-badge status-warn" :title="`元信息解析失败：${skill.metadataError}`">
                  元信息异常
                </span>
              </div>
              <div class="skill-desc">{{ skill.description || '（无描述）' }}</div>
              <div class="skill-meta" :title="`${formatDate(skill.importedAt)} · ${formatSize(skill.size)} · ${skill.entryFile}`">
                <span class="skill-meta-text">{{ formatDate(skill.importedAt) }} · {{ formatSize(skill.size) }} · {{ skill.entryFile }}</span>
              </div>
            </div>
            <div class="skill-actions">
              <el-switch
                class="enabled-switch"
                size="small"
                inline-prompt
                active-text="启"
                inactive-text="停"
                :model-value="skill.enabled"
                :disabled="pendingEnabled.has(skill.id)"
                :aria-label="`切换技能 ${skill.name} 启用状态`"
                @click.stop
                @change="(val: boolean) => toggleEnabled(skill, val)"
              />
              <button
                type="button"
                class="action-btn view-btn"
                title="查看详情"
                :aria-label="`查看技能 ${skill.name} 的详情`"
                @click.stop="viewDetail(skill)"
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
                  <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" stroke="currentColor" stroke-width="2"/>
                  <circle cx="12" cy="12" r="3" stroke="currentColor" stroke-width="2"/>
                </svg>
              </button>
              <button
                type="button"
                class="action-btn delete-btn"
                title="删除"
                :aria-label="`删除技能 ${skill.name}`"
                @click.stop="handleDelete(skill)"
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
                  <path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
                </svg>
              </button>
            </div>
          </div>
        </div>
      </div>

      <!-- 详情视图 -->
      <div v-else class="detail-view">
        <div class="detail-header">
          <button type="button" class="back-btn" @click="backToList">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
              <path d="M19 12H5M12 19l-7-7 7-7" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
            </svg>
            <span>返回列表</span>
          </button>
        </div>

        <StateBlock
          v-if="detailLoading"
          state="loading"
          :variant="stateBlockVariant"
          :skeleton-rows="3"
          loading-text="正在加载技能详情…"
        />
        <StateBlock
          v-else-if="detailError"
          state="error"
          :variant="stateBlockVariant"
          :error-text="detailErrorText"
          @retry="retryDetail"
        />
        <div v-else-if="store.currentDetail" class="detail-content">
          <div class="detail-title-row">
            <h3 class="detail-title">{{ store.currentDetail.name }}</h3>
            <span class="format-badge" :class="`format-${store.currentDetail.format}`">{{ store.currentDetail.format.toUpperCase() }}</span>
          </div>
          <div class="detail-meta">
            <span>ID: {{ store.currentDetail.id }}</span>
            <span class="dot">·</span>
            <span>{{ formatDate(store.currentDetail.importedAt) }}</span>
            <span class="dot">·</span>
            <span>{{ formatSize(store.currentDetail.size) }}</span>
            <span class="dot">·</span>
            <span>入口: {{ store.currentDetail.entryFile }}</span>
          </div>
          <p v-if="store.currentDetail.metadataError" class="detail-desc detail-warn">
            元信息解析失败，以下描述为正文首段回落：{{ store.currentDetail.metadataError }}
          </p>
          <p v-if="store.currentDetail.description" class="detail-desc">{{ store.currentDetail.description }}</p>

          <!-- 文件列表 -->
          <div v-if="store.currentDetail.files.length > 0" class="files-section">
            <h4 class="section-title">文件结构（{{ store.currentDetail.files.length }} 个文件）</h4>
            <div class="files-tree">
              <div v-for="file in store.currentDetail.files" :key="file" class="file-item">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
                  <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/>
                  <path d="M14 2v6h6" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/>
                </svg>
                <span>{{ file }}</span>
              </div>
            </div>
          </div>

          <!-- SKILL.md 内容 -->
          <div class="content-section">
            <div class="content-head">
              <h4 class="section-title">SKILL.md 内容</h4>
              <div class="content-actions">
                <button
                  v-if="contentHeadings.length"
                  type="button"
                  class="toc-toggle-btn"
                  :aria-expanded="tocOpen"
                  aria-controls="skill-content-toc"
                  @click="tocOpen = !tocOpen"
                >
                  目录 {{ contentHeadings.length }}
                </button>
                <button
                  type="button"
                  class="copy-content-btn"
                  :aria-label="copyStatus === 'copied' ? '全文已复制' : copyStatus === 'copying' ? '正在复制全文' : copyStatus === 'failed' ? '复制失败，重新复制全文' : '复制 SKILL.md 全文'"
                  @click="copySkillContent"
                >
                  {{ copyStatus === 'copied' ? '已复制' : copyStatus === 'copying' ? '复制中…' : copyStatus === 'failed' ? '复制失败' : '复制全文' }}
                </button>
                <span class="copy-status-sr" role="status" aria-live="polite">
                  {{ copyStatus === 'copied' ? '全文已复制' : copyStatus === 'failed' ? '全文复制失败' : '' }}
                </span>
              </div>
            </div>
            <div
              v-if="tocOpen && contentHeadings.length"
              id="skill-content-toc"
              class="content-toc"
              aria-label="SKILL.md 标题目录"
            >
              <button
                v-for="(heading, headingIndex) in contentHeadings"
                :key="heading.id"
                type="button"
                class="toc-item"
                :class="`toc-level-${heading.level}`"
                :title="heading.text"
                @click="jumpToHeading(heading.id)"
              >
                <span class="toc-index">{{ headingIndex + 1 }}</span>
                <span class="toc-text">{{ heading.text }}</span>
              </button>
            </div>
            <div ref="skillContentRef" class="skill-content" v-html="contentHtml"></div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.skill-page {
  height: 100%;
  display: flex;
  flex-direction: column;
}

.skill-card {
  flex: 1;
  display: flex;
  flex-direction: column;
  padding: 24px 28px;
  overflow: hidden;
}

.skill-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  padding-bottom: 16px;
  border-bottom: 1px solid var(--purple-readable);
  flex-shrink: 0;
}

.head-tag {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-dim);
  letter-spacing: 1px;
}

.head-title {
  font-size: 22px;
  font-weight: 700;
  margin: 4px 0 2px;
}

.head-tip {
  font-size: 12px;
  color: var(--text-soft);
}

.head-stats {
  display: flex;
  gap: 24px;
}

.stat-item {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
}

.stat-value {
  font-size: 20px;
  font-weight: 700;
  color: var(--text-bright);
  font-family: var(--font-mono);
}

.stat-label {
  font-size: 11px;
  color: var(--text-soft);
  margin-top: 2px;
}

/* 列表视图 */
.list-view {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding-top: 16px;
  overflow-y: auto;
  min-height: 0;
}

/* 上传区 */
.upload-zone {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 18px 24px;
  border: 2px dashed var(--purple-readable);
  border-radius: var(--radius-card, 14px);
  background: var(--bg-glass);
  cursor: pointer;
  transition: all 0.25s ease;
  flex-shrink: 0;
}

.upload-zone:hover,
.upload-zone.drag-over {
  border-color: var(--purple-readable);
  background: var(--accent-purple-a10);
}

.upload-zone.uploading {
  opacity: 0.6;
  pointer-events: none;
}

.file-input {
  display: none;
}

.upload-icon {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 56px;
  height: 56px;
  border-radius: 12px;
  background: var(--accent-purple-a15);
  color: var(--text-bright);
  flex-shrink: 0;
}

.upload-text {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.upload-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--text-bright);
}

.upload-hint {
  font-size: 12px;
  color: var(--text-soft);
}

/* 窄屏用短文案，避免“格 式”被折成两行；桌面保留完整格式说明 */
.upload-hint-compact {
  display: none;
}

/* 工具栏 */
.toolbar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  flex-shrink: 0;
}

.toolbar-left {
  display: flex;
  align-items: center;
  gap: 10px;
  flex: 1;
}

.search-input {
  flex: 1;
  max-width: 320px;
  padding: 7px 12px;
  border: 1px solid var(--purple-readable);
  border-radius: 8px;
  background: var(--bg-glass);
  color: var(--text-bright);
  font-size: 13px;
  outline: none;
  transition: border-color 0.2s ease;
}

/* 占位符必须显式跟随主题 token：浏览器默认 placeholder 为半透明黑，
   在 product/dark/creative 深色主题下几乎不可读。 */
.search-input::placeholder {
  color: var(--text-soft);
  opacity: 1;
}

.search-input:focus {
  border-color: var(--purple-readable);
}

.format-filter {
  display: flex;
  gap: 4px;
  padding: 3px;
  background: var(--bg-glass);
  border-radius: 8px;
  border: 1px solid var(--purple-readable);
}

.filter-btn {
  padding: 4px 12px;
  border: none;
  background: transparent;
  color: var(--text-soft);
  font-size: 12px;
  border-radius: 6px;
  cursor: pointer;
  transition: all 0.2s ease;
}

.filter-btn.active {
  background: var(--accent-purple-a30);
  color: var(--text-bright);
  font-weight: 600;
}

.refresh-btn {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 7px 14px;
  border: 1px solid var(--purple-readable);
  border-radius: 8px;
  background: var(--bg-glass);
  color: var(--text-soft);
  font-size: 12px;
  cursor: pointer;
  transition: all 0.2s ease;
  flex-shrink: 0;
}

.refresh-btn:hover:not(:disabled) {
  border-color: var(--purple-readable);
  color: var(--text-bright);
}

.refresh-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

/* 错误提示 */
.error-banner {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 8px 14px;
  background: var(--accent-pink-a15);
  border: 1px solid var(--pink-readable);
  border-radius: 8px;
  color: var(--text-bright);
  font-size: 13px;
  flex-shrink: 0;
}

.close-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 24px;
  min-height: 24px;
  background: none;
  border: none;
  color: var(--text-soft);
  font-size: 18px;
  cursor: pointer;
  padding: 0;
  line-height: 1;
}

/* 技能列表 */
.skills-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  flex: 1;
  overflow-y: auto;
  min-height: 0;
}

.skill-item {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 12px 16px;
  background: var(--bg-glass);
  border: 1px solid var(--purple-readable);
  border-radius: 10px;
  transition: all 0.2s ease;
}

.skill-item:hover {
  border-color: var(--purple-readable);
  background: var(--accent-purple-a08);
}

/* T02917 已禁用：只弱化图标，文本区不做组透明度。
   组 opacity 会把名称、描述、元信息和状态徽标一起合成到卡片底，
   实际对比度会被压到 AA 以下；禁用状态由图标、徽标和开关共同表达。 */
.skill-item.is-disabled .skill-icon {
  opacity: 0.6;
}

.skill-item.is-disabled:hover {
  border-color: var(--purple-readable);
  background: var(--bg-glass);
}

/* 键盘焦点：主题下按钮/输入默认边框与 hover 同色，仅靠颜色变化不可见 */
.skill-page button:focus-visible,
.skill-page .search-input:focus-visible,
.skill-page .upload-zone:focus-visible,
.skill-page .skill-main:focus-visible {
  outline: 2px solid var(--purple-readable);
  outline-offset: 2px;
}

/* T02917 启用状态标识：文字 + 颜色双通道，不依赖单一色相 */
.status-badge {
  flex-shrink: 0;
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 4px;
  font-family: var(--font-mono);
}

.status-badge.status-on {
  background: var(--accent-cyan-a20);
  color: var(--text-bright);
}

.status-badge.status-off {
  background: var(--accent-pink-a15);
  color: var(--text-base, var(--text-soft));
}

/* T04554：SKILL.md frontmatter 解析失败 */
.status-badge.status-warn {
  background: var(--accent-pink-a15);
  color: var(--pink-readable, var(--neon-pink));
  cursor: help;
}

.skill-icon {
  flex-shrink: 0;
}

.format-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 40px;
  padding: 4px 8px;
  border-radius: 6px;
  font-size: 11px;
  font-weight: 700;
  font-family: var(--font-mono);
  letter-spacing: 0.5px;
}

.format-badge.format-zip {
  background: var(--accent-cyan-a20);
  color: var(--text-bright);
}

.format-badge.format-md {
  background: var(--accent-pink-a20);
  color: var(--text-bright);
}

.skill-main {
  flex: 1;
  min-width: 0;
  cursor: pointer;
}

.skill-name-row {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 2px;
}

.skill-name {
  font-size: 14px;
  font-weight: 600;
  color: var(--text-bright);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.skill-id {
  font-size: 11px;
  font-family: var(--font-mono);
  color: var(--text-soft);
  padding: 1px 6px;
  background: var(--accent-purple-a10);
  border-radius: 4px;
}

.skill-desc {
  font-size: 12px;
  color: var(--text-soft);
  margin-bottom: 4px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.skill-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: 11px;
  color: var(--text-soft);
}

.skill-meta-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dot {
  color: var(--text-dim);
}

.skill-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

/* T02917：开关与两个图标按钮之间留一点距离，避免误触删除 */
.enabled-switch {
  margin-right: 6px;
}

.action-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  border: 1px solid var(--purple-readable);
  background: var(--bg-glass);
  color: var(--text-soft);
  border-radius: 6px;
  cursor: pointer;
  transition: all 0.2s ease;
}

.action-btn:hover {
  border-color: var(--purple-readable);
  color: var(--text-bright);
}

.delete-btn:hover {
  border-color: var(--pink-readable);
  color: var(--pink-readable, var(--accent-pink, #e85a71));
  background: var(--accent-pink-a10);
}

/* 详情视图 */
.detail-view {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding-top: 16px;
  overflow: hidden;
  min-height: 0;
}

.detail-header {
  flex-shrink: 0;
}

.back-btn {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border: 1px solid var(--purple-readable);
  background: var(--bg-glass);
  color: var(--text-soft);
  border-radius: 8px;
  font-size: 12px;
  cursor: pointer;
  transition: all 0.2s ease;
}

.back-btn:hover {
  border-color: var(--purple-readable);
  color: var(--text-bright);
}

.detail-content {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 16px;
  overflow-y: auto;
  min-height: 0;
}

.detail-title-row {
  display: flex;
  align-items: center;
  gap: 12px;
}

.detail-title {
  font-size: 18px;
  font-weight: 700;
  color: var(--text-bright);
  margin: 0;
}

.detail-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: var(--text-soft);
  flex-wrap: wrap;
}

.detail-desc {
  font-size: 13px;
  color: var(--text-soft);
  padding: 10px 14px;
  background: var(--accent-purple-a08);
  border-radius: 8px;
  margin: 0;
}

/* T04554：frontmatter 坏头的说明与回落描述区分开 */
.detail-desc.detail-warn {
  color: var(--pink-readable, var(--neon-pink));
  background: var(--accent-pink-a08);
  border: 1px solid var(--pink-readable, var(--neon-pink));
  word-break: break-all;
}

.files-section,
.content-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.content-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.content-head .section-title {
  flex: 1;
}

.content-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.toc-toggle-btn {
  flex-shrink: 0;
  min-height: 32px;
  padding: 4px 10px;
  border: 1px solid var(--purple-readable);
  border-radius: 8px;
  background: var(--bg-glass);
  color: var(--text-soft);
  font-family: var(--font-mono);
  font-size: 12px;
  cursor: pointer;
  touch-action: manipulation;
}

.toc-toggle-btn:hover {
  color: var(--text-bright);
}

.toc-toggle-btn:focus-visible,
.toc-item:focus-visible {
  outline: 2px solid var(--purple-readable);
  outline-offset: 2px;
}

.toc-toggle-btn[aria-expanded='true'] {
  color: var(--text-bright);
  border-color: var(--purple-readable);
}

.content-toc {
  max-height: 240px;
  overflow-y: auto;
  margin: 8px 0;
  padding: 6px;
  border: 1px solid var(--purple-readable);
  border-radius: 8px;
  background: var(--bg-glass);
}

.toc-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-height: 32px;
  padding: 4px 8px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--text-soft);
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.4;
  text-align: left;
  cursor: pointer;
  touch-action: manipulation;
}

.toc-item:hover {
  background: var(--bg-hover, rgba(128, 128, 128, 0.08));
  color: var(--text-bright);
}

.toc-item.toc-level-2 {
  padding-left: 18px;
}

.toc-item.toc-level-3 {
  padding-left: 30px;
}

.toc-index {
  flex-shrink: 0;
  min-width: 24px;
  color: var(--text-dim);
  font-size: 11px;
}

.toc-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.copy-content-btn {
  flex-shrink: 0;
  min-height: 32px;
  padding: 4px 10px;
  border: 1px solid var(--purple-readable);
  border-radius: 8px;
  background: var(--bg-glass);
  color: var(--text-soft);
  font-family: var(--font-mono);
  font-size: 12px;
  cursor: pointer;
  touch-action: manipulation;
}

.copy-content-btn:hover {
  color: var(--text-bright);
}

.copy-content-btn:focus-visible {
  outline: 2px solid var(--purple-readable);
  outline-offset: 2px;
}

.copy-status-sr {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: -1px;
  padding: 0;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
  border: 0;
}

.section-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-bright);
  margin: 0;
  padding-bottom: 4px;
  border-bottom: 1px solid var(--purple-readable);
}

.files-tree {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 10px 14px;
  background: var(--bg-glass);
  border-radius: 8px;
  border: 1px solid var(--purple-readable);
}

.file-item {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  font-family: var(--font-mono);
  color: var(--text-soft);
}

.skill-content {
  padding: 14px 16px;
  background: var(--bg-glass);
  border-radius: 8px;
  border: 1px solid var(--purple-readable);
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.6;
  color: var(--text-soft);
  white-space: pre-wrap;
  word-break: break-word;
  margin: 0;
}

/* 移动端：本页由 MobileShell「我的 → 功能入口」全宽挂载，桌面内的横排
   工具栏/三列卡片在 375px 会挤出屏幕，必须在这里收敛为两行布局。
   断点取 breakpoints.ts 的 portable(768)，与 useIsMobile 的 MobileShell 切换同源。 */
@media (max-width: 768px) {
  .skill-page {
    height: auto;
    min-height: calc(100dvh - 108px);
  }

  /* 详情页已由 MobileShell 顶栏显示页名，隐藏重复的大标题与统计，把高度留给文件树/正文 */
  .skill-page.is-detail .skill-head {
    display: none;
  }

  .skill-card {
    flex: 1;
    padding: 16px;
    border-radius: 12px;
  }

  /* MobileShell 顶栏已经显示“技能管理”，列表页不再重复大标题；统计保留 */
  .skill-page:not(.is-detail) .head-title,
  .skill-page:not(.is-detail) .head-tip {
    display: none;
  }

  .skill-page:not(.is-detail) .skill-head {
    padding-bottom: 10px;
  }

  .skill-head {
    flex-direction: column;
    align-items: stretch;
    gap: 10px;
    padding-bottom: 12px;
  }

  .head-stats {
    width: 100%;
    gap: 8px;
    justify-content: space-between;
  }

  .stat-item {
    min-width: 0;
    align-items: flex-start;
  }

  .stat-label {
    white-space: nowrap;
  }

  .upload-zone {
    padding: 14px 16px;
    gap: 12px;
  }

  .upload-icon {
    width: 44px;
    height: 44px;
    border-radius: 10px;
  }

  .upload-hint {
    line-height: 1.5;
  }

  .upload-hint-full {
    display: none;
  }

  .upload-hint-compact {
    display: inline;
  }

  .toolbar {
    align-items: flex-start;
    flex-wrap: wrap;
    gap: 8px;
  }

  .toolbar-left {
    flex-wrap: wrap;
    gap: 8px;
    min-width: 0;
  }

  .search-input {
    flex: 1 1 100%;
    width: 100%;
    max-width: none;
    min-height: 44px;
    box-sizing: border-box;
  }

  .format-filter {
    flex-shrink: 0;
  }

  .filter-btn {
    min-height: 44px;
    padding: 10px 12px;
  }

  /* 小号 el-switch 本体仅 30×24，用外层 44×44 触控盒承载；视觉内核尺寸不变 */
  .enabled-switch {
    min-width: 44px;
    min-height: 44px;
    padding: 0 4px;
    box-sizing: border-box;
  }

  .close-btn {
    min-width: 44px;
    min-height: 44px;
  }

  .refresh-btn {
    min-height: 44px;
    padding: 0 14px;
    margin-left: auto;
  }

  .list-view,
  .skills-list {
    overflow-x: hidden;
  }

  .skill-item {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    grid-template-areas:
      'icon main'
      'actions actions';
    gap: 8px 10px;
    padding: 12px;
    align-items: start;
  }

  .skill-icon {
    grid-area: icon;
  }

  .skill-main {
    grid-area: main;
    min-width: 0;
  }

  .skill-actions {
    grid-area: actions;
    justify-content: flex-end;
    gap: 8px;
    padding-top: 2px;
  }

  .action-btn {
    width: 44px;
    height: 44px;
  }

  .skill-name-row {
    position: relative;
    padding-right: 50px;
    flex-wrap: wrap;
    gap: 6px;
  }

  .skill-state-badge {
    position: absolute;
    top: 0;
    right: 0;
  }

  .skill-name {
    min-width: 0;
    max-width: 100%;
    white-space: normal;
    overflow-wrap: anywhere;
  }

  .skill-id {
    max-width: 100%;
    overflow-wrap: anywhere;
  }

  .skill-desc {
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    overflow: hidden;
    white-space: normal;
    line-height: 1.5;
  }

  .skill-meta {
    display: block;
    width: 100%;
    line-height: 1.5;
  }

  .skill-meta-text {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .detail-view {
    gap: 10px;
    padding-top: 12px;
  }

  .detail-content {
    gap: 12px;
  }

  .detail-title-row {
    flex-wrap: wrap;
  }

  .detail-title {
    overflow-wrap: anywhere;
  }

  .detail-meta {
    gap: 4px 8px;
  }

  .file-item {
    overflow-wrap: anywhere;
  }

  .skill-content {
    max-height: 42vh;
    overflow-y: auto;
    padding: 12px;
  }

  .copy-content-btn {
    min-height: 44px;
    min-width: 44px;
    padding: 6px 12px;
  }

  .toc-toggle-btn {
    min-height: 44px;
    min-width: 44px;
    padding: 6px 10px;
  }

  .content-head {
    gap: 8px;
  }

  .content-actions {
    gap: 6px;
  }

  .content-toc {
    max-height: 220px;
  }

  .toc-item {
    min-height: 44px;
  }

  .files-tree {
    padding: 8px 12px;
  }

  .back-btn {
    min-height: 44px;
  }
}
</style>
