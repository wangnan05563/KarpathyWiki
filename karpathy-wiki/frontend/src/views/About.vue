<script setup lang="ts">
import { API_BASE, apiFetch } from '../utils/apiBase';
import { expectedSha256, sha256Hex, sha256Matches } from '../utils/update-hash';
import { updateOffKind, checkFailureLabel } from '../utils/updateStatus';
import { ref, onMounted, onBeforeUnmount, computed } from 'vue';
import { ElMessage } from 'element-plus';
import { CopyDocument, Refresh, Check, Top, Warning, Search } from '@element-plus/icons-vue';
// T01629：统一弹窗（居中对话框 / 遮罩 / 动效规格全站一致）
import AppModal from '../components/AppModal.vue';

// vite define 注入的构建变量（见 vite.config.ts），不联网、跟随打包构建
declare const __APP_VERSION__: string;
declare const __BUILD_DATE__: string;

// ===== 类型定义 =====
interface BuildInfo {
  version: string;
  buildDate: string;
  gitSha: string;
  node: string;
  platform: string;
}

// 检查更新状态机：idle → loading → (latest | newer | error)，newer 可进一步进入下载态。
// latest 3s 后自动回 idle；newer/error/download-error 为终态保持，让用户充分阅读。
// newer 携带 downloadUrl/sha256：downloadUrl 存在时走站内下载代理，否则回退打开 release 页。
type UpdateState =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'latest' }
  // T04568：未启用/未配置更新通道时不得显示「已是最新」；远端检查失败单独成态
  | { kind: 'disabled'; reason: 'disabled' | 'unconfigured' }
  // T05702：携带后端细分失败原因，按「配置/网络/HTTP/响应」给出准确文案
  | { kind: 'check-failed'; errorKind?: string; detail?: string }
  | { kind: 'newer'; url: string; latest: string; downloadUrl?: string; sha256?: string }
  | { kind: 'downloading'; percent: number; received: number; total: number }
  | { kind: 'download-error'; reason: 'network' | 'server' | 'hash' }
  | { kind: 'error'; reason: 'network' | 'server' };

interface MenuItem {
  key: string;
  label: string;
  href: string;
  external: boolean;
  // internal 类型点击触发 SPA 内跳转，由父组件处理
  internal?: boolean;
}

interface Dependency {
  name: string;
  version: string;
  license: string;
  repo: string;
}

// ===== 文案集中 =====
const TEXTS = {
  pageTitle: '关于',
  productName: 'Karpathy Wiki',
  h1Title: '关于 Karpathy Wiki',
  versionLabel: '版本',
  releasedOn: '发布于',
  copyHint: '复制完整版本号',
  copyAriaLabel: '复制版本号',
  copied: '已复制',
  copyFailed: '复制失败，请手动选择',
  updateIdle: '检查更新',
  updateLoading: '检查中…',
  updateLatest: '已是最新',
  updateDisabled: '未启用检查更新',
  updateUnconfigured: '未配置更新通道',
  updateDisabledHint:
    '当前配置未启用更新检查（升级安装不会继承新版默认值）：请在 api/config.json 的 update 段设置 enabled=true 并填写 githubRepo 后重启服务。',
  updateCheckFailed: '检查失败',
  updateNewer: '有新版本',
  install: '立即更新',
  installReady: '更新包已下载，请退出并安装新版本',
  updateDownloading: '更新下载中',
  updateDownloadFailed: '下载失败',
  updateDownloadHashError: '校验失败',
  updateErrorNetwork: '网络异常',
  updateErrorServer: '服务异常',
  updateRetry: '重试',
  updateAutoCheckHint: '每 5 分钟自动检查一次',
  footerCopyright: 'Karpathy Wiki',
  riskDisclaimer: '本工具仅供个人学习研究使用，详见 README 中的"风险免责"',
  menu: {
    terms: '用户协议',
    privacy: '隐私条款',
    licenses: '开源软件声明',
    help: '帮助文档',
    api: 'API 文档',
    contact: '联系我们',
    community: '官方社区',
    report: '报告问题',
  },
  licensesSearchPlaceholder: '搜索依赖名 / 许可证…',
  licensesTitle: '开源软件声明',
  licensesFooter: '以运行时实际安装为准',
  emptySearch: '未找到匹配的依赖',
};

// ===== 兜底值 =====
const FALLBACK_INFO: BuildInfo = {
  version: '--',
  buildDate: '--',
  gitSha: 'unknown',
  node: '--',
  platform: '--',
};

// ===== 8 项菜单（参考闲鱼 §5.1）=====
const MENU_ITEMS: MenuItem[] = [
  // GitHub 仓库主页作为用户协议入口（暂用占位，部署时改）
  { key: 'terms', label: TEXTS.menu.terms, href: 'https://github.com/karpathy/karpathy.github.io', external: true },
  { key: 'privacy', label: TEXTS.menu.privacy, href: 'https://github.com/karpathy/karpathy.github.io', external: true },
  // licenses 触发 Modal，不走链接
  { key: 'licenses', label: TEXTS.menu.licenses, href: '#licenses', external: false },
  // help 为 SPA 内链，由父组件 App.vue 监听 custom event 切换视图
  { key: 'help', label: TEXTS.menu.help, href: '#help', external: false, internal: true },
  // 本项目无 OpenAPI Swagger，API 文档链接到 GitHub README
  { key: 'api', label: TEXTS.menu.api, href: 'https://github.com/karpathy/karpathy.github.io', external: true },
  { key: 'contact', label: TEXTS.menu.contact, href: 'mailto:noreply@karpathy.wiki', external: true },
  { key: 'community', label: TEXTS.menu.community, href: 'https://github.com/karpathy/karpathy.github.io/discussions', external: true },
  { key: 'report', label: TEXTS.menu.report, href: 'https://github.com/karpathy/karpathy.github.io/issues/new', external: true },
];

// ===== 静态依赖清单（首版手动维护，P2 接入 license-checker 自动生成）=====
// 数据来源：frontend/package.json + api/package.json
const FRONTEND_DEPS: Dependency[] = [
  { name: '@element-plus/icons-vue', version: '^2.3.0', license: 'MIT', repo: 'https://github.com/element-plus/element-plus-icons' },
  { name: 'element-plus', version: '^2.6.0', license: 'MIT', repo: 'https://github.com/element-plus/element-plus' },
  { name: 'markdown-it', version: '^14.1.0', license: 'MIT', repo: 'https://github.com/markdown-it/markdown-it' },
  { name: 'pinia', version: '^2.1.0', license: 'MIT', repo: 'https://github.com/vuejs/pinia' },
  { name: 'vis-data', version: '^8.0.4', license: 'Apache-2.0', repo: 'https://github.com/visjs/vis-network' },
  { name: 'vis-network', version: '^10.1.0', license: 'Apache-2.0/MIT', repo: 'https://github.com/visjs/vis-network' },
  { name: 'vue', version: '^3.4.0', license: 'MIT', repo: 'https://github.com/vuejs/core' },
  { name: '@vitejs/plugin-vue', version: '^5.0.0', license: 'MIT', repo: 'https://github.com/vitejs/vite-plugin-vue' },
  { name: 'typescript', version: '^5.4.0', license: 'Apache-2.0', repo: 'https://github.com/microsoft/TypeScript' },
  { name: 'vite', version: '^5.1.0', license: 'MIT', repo: 'https://github.com/vitejs/vite' },
  { name: 'vue-tsc', version: '^2.0.0', license: 'MIT', repo: 'https://github.com/vuejs/language-tools' },
];

const BACKEND_DEPS: Dependency[] = [
  { name: 'fastify', version: '^4.26.0', license: 'MIT', repo: 'https://github.com/fastify/fastify' },
  { name: '@fastify/multipart', version: '^8.1.0', license: 'MIT', repo: 'https://github.com/fastify/fastify-multipart' },
  { name: '@fastify/static', version: '^7.0.0', license: 'MIT', repo: 'https://github.com/fastify/fastify-static' },
  { name: '@fastify/cors', version: '^9.0.0', license: 'MIT', repo: 'https://github.com/fastify/fastify-cors' },
  { name: '@fastify/helmet', version: '^11.0.0', license: 'MIT', repo: 'https://github.com/fastify/fastify-helmet' },
  { name: '@fastify/rate-limit', version: '^9.0.0', license: 'MIT', repo: 'https://github.com/fastify/fastify-rate-limit' },
  { name: 'gray-matter', version: '^4.0.3', license: 'MIT', repo: 'https://github.com/jonschlinkert/gray-matter' },
  { name: 'tsx', version: '^4.7.0', license: 'MIT', repo: 'https://github.com/privatenumber/tsx' },
];

// 全部依赖按字母序排序
const ALL_DEPS: Dependency[] = [...FRONTEND_DEPS, ...BACKEND_DEPS].sort((a, b) =>
  a.name.toLowerCase().localeCompare(b.name.toLowerCase()),
);

// ===== 状态 =====
const info = ref<BuildInfo>(FALLBACK_INFO);
const licensesOpen = ref(false);
const search = ref('');
const updateState = ref<UpdateState>({ kind: 'idle' });

// 自动检查与 idle 回退的 timer 句柄
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let autoCheckTimer: ReturnType<typeof setInterval> | null = null;
let mountDelayTimer: ReturnType<typeof setTimeout> | null = null;
let isChecking = false;

// 搜索过滤依赖列表
const filteredDeps = computed(() => {
  const kw = search.value.trim().toLowerCase();
  if (!kw) return ALL_DEPS;
  return ALL_DEPS.filter(
    (d) => d.name.toLowerCase().includes(kw) || d.license.toLowerCase().includes(kw),
  );
});

// T05702：检查失败时按后端细分原因显示准确文案（404 不再是「远端不可达」）
const checkFailedLabel = computed(() => {
  const s = updateState.value;
  return s.kind === 'check-failed' ? checkFailureLabel(s.errorKind, s.detail) : '';
});
const checkFailedTip = computed(() => {
  const s = updateState.value;
  if (s.kind !== 'check-failed') return '';
  const base = checkFailureLabel(s.errorKind, s.detail);
  return s.detail ? `${base}（${s.detail}），可重试` : `${base}，可重试`;
});

// ===== API 调用 =====
async function loadInfo() {
  try {
    const res = await apiFetch(`${API_BASE}/about`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    info.value = {
      // 版本号优先用构建时注入的版本（跟随打包构建），后端 /about 仅兜底。
      // 为什么优先前端注入：保证 About 页显示的版本与实际发版产物一致，
      // 后端 version 可能因 api/package.json 与前端不同步而漂移。
      version: (typeof __APP_VERSION__ !== 'undefined' && __APP_VERSION__) || data.version || '--',
      buildDate: (typeof __BUILD_DATE__ !== 'undefined' && __BUILD_DATE__) || data.build_date || '--',
      gitSha: data.git_sha || 'unknown',
      node: data.node || '--',
      platform: data.platform || '--',
    };
  } catch {
    // 失败用 FALLBACK 兜底，不阻塞列表渲染
  }
}

// 网络错误判定：fetch 抛 TypeError 通常为网络中断
function isNetworkError(e: unknown): boolean {
  if (e instanceof TypeError) return true;
  return false;
}

/** 3s 后把 latest 回退成 idle，让按钮恢复可点击；仅在仍是 latest 时回退，避免覆盖 newer/error 终态 */
function scheduleIdleReset(): void {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (updateState.value.kind === 'latest') updateState.value = { kind: 'idle' };
  }, 3000);
}

/** 把检查结果落到 updateState：有新版本 → newer；否则按 updateOffKind 区分未启用/检查失败/最新 */
function applyUpdatePayload(data: Record<string, any>): void {
  if (data.has_update) {
    updateState.value = {
      kind: 'newer',
      url: data.release_url || '',
      latest: data.latest || '',
      // 后端启用远端 manifest 时才携带 downloadUrl/sha256；未携带则回退"打开 release 页"
      downloadUrl: data.download_url || '',
      sha256: data.sha256 || '',
    };
    return;
  }
  // T04568：本地分支不是「已是最新」。未启用时保持常显提示，避免用户误以为
  // 已检查过且最新；远端回退单独提示检查失败（旧行为同样会误显示「已是最新」）。
  const off = updateOffKind(data.source, data.reason);
  if (off === 'check-failed') {
    updateState.value = {
      kind: 'check-failed',
      errorKind: typeof data.error_kind === 'string' ? data.error_kind : undefined,
      detail: typeof data.error_detail === 'string' ? data.error_detail : '',
    };
    return;
  }
  if (off) {
    updateState.value = { kind: 'disabled', reason: off };
    return;
  }
  updateState.value = { kind: 'latest' };
  scheduleIdleReset();
}

// 检查更新：自动/手动共用，避免重复代码
async function performCheck() {
  if (isChecking) return; // 防止自动+手动并发
  isChecking = true;
  updateState.value = { kind: 'loading' };
  try {
    const res = await apiFetch(`${API_BASE}/about/check-update`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    applyUpdatePayload(await res.json());
  } catch (e) {
    updateState.value = { kind: 'error', reason: isNetworkError(e) ? 'network' : 'server' };
  } finally {
    isChecking = false;
  }
}

// 手动检查：用户点击「检查更新」按钮
async function handleCheck() {
  await performCheck();
}

// 复制版本号到剪贴板
async function handleCopy() {
  try {
    await navigator.clipboard.writeText(info.value.version);
    ElMessage.success(TEXTS.copied);
  } catch {
    ElMessage.warning(TEXTS.copyFailed);
  }
}

// 菜单项点击：licenses 触发 Modal，help 触发 SPA 内跳转
function handleMenuClick(item: MenuItem, e: MouseEvent) {
  if (item.key === 'licenses') {
    e.preventDefault();
    licensesOpen.value = true;
  } else if (item.internal && item.key === 'help') {
    e.preventDefault();
    // 派发自定义事件，由 App.vue 监听切换到 Help 视图
    globalThis.dispatchEvent(new CustomEvent('karpathy:navigate', { detail: 'help' }));
  }
}

// 打开新版本 release 页面（newer 状态无 downloadUrl 时回退动作）
function openReleaseUrl(url: string) {
  if (url) {
    globalThis.open(url, '_blank', 'noopener,noreferrer');
  }
}

// 触发浏览器把 Blob 保存为文件。
function saveBlob(blob: Blob, name: string) {
  const objectUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = objectUrl;
  a.download = name;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  // 延迟回收 object URL，确保下载已开始
  setTimeout(() => {
    try { URL.revokeObjectURL(objectUrl); } catch { /* ignore */ }
  }, 1500);
}

// 通过下载代理拉取更新包：流式读取 + 实时进度 → sha256 校验 → 触发保存安装包。
// 为什么经后端代理：下载目标由后端 manifest 白名单决定，前端不透传任意 URL（规避 SSRF）。
async function handleUpdate() {
  const st = updateState.value;
  if (st.kind !== 'newer') return;
  try {
    const res = await apiFetch(`${API_BASE}/about/download-update`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    if (!res.body) throw new Error('empty response body');

    const total = Number(res.headers.get('content-length') || 0);
    const reader = res.body.getReader();
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let received = 0;
    updateState.value = { kind: 'downloading', percent: 0, received, total };

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      // 拷贝进独立的 ArrayBuffer-backed 数组：reader 返回类型可能是 SharedArrayBuffer 视图，
      //   直接 push 不满足 BlobPart 的类型约束；拷贝一份确保 Blob 构造通过且语义安全。
      chunks.push(new Uint8Array(value));
      received += value.length;
      updateState.value = {
        kind: 'downloading',
        percent: total > 0 ? Math.min(100, Math.round((received / total) * 100)) : 0,
        received,
        total,
      };
    }

    const blob = new Blob(chunks);
    // T04567：优先用响应头里的摘要——它是本次下载对应的 manifest 值，比 5 分钟缓存的
    // check-update 值更新；两者都空（旧资产无 digest）才跳过，保持「声明了才校验」语义。
    // 不匹配则丢弃整包并提示，避免安装损坏/被篡改的更新。
    const declared = expectedSha256(res.headers.get('x-update-sha256'), st.sha256);
    if (declared) {
      const actual = await sha256Hex(blob);
      if (!sha256Matches(actual, declared)) {
        updateState.value = { kind: 'download-error', reason: 'hash' };
        return;
      }
    }

    saveBlob(blob, `karpathy-wiki-${st.latest || 'update'}.bin`);
    ElMessage.success(TEXTS.installReady);
    updateState.value = { kind: 'idle' };
  } catch (e) {
    updateState.value = { kind: 'download-error', reason: isNetworkError(e) ? 'network' : 'server' };
  }
}

onMounted(() => {
  loadInfo();
  // 5s 后发起首次自动检查
  mountDelayTimer = setTimeout(() => {
    performCheck();
  }, 5000);
  // 启动 5 分钟定期检查（与后端缓存对齐）
  autoCheckTimer = setInterval(() => {
    performCheck();
  }, 5 * 60 * 1000);
});

onBeforeUnmount(() => {
  // 卸载时清理所有 timer，避免内存泄漏与对已卸载组件调用 setState
  if (mountDelayTimer) clearTimeout(mountDelayTimer);
  if (autoCheckTimer) clearInterval(autoCheckTimer);
  if (idleTimer) clearTimeout(idleTimer);
});
</script>

<template>
  <div class="about-page">
    <div class="glass-card about-card">
      <div class="card-deco"></div>

      <div class="about-head">
        <div class="head-text">
          <h2 class="head-title grad-text">{{ TEXTS.h1Title }}</h2>
          <p class="head-tip">版本信息 · 系统元数据 · 文档资源</p>
        </div>
      </div>

      <!-- 品牌卡：版本号 + 发布日期 + Git SHA + 检查更新 -->
      <div class="brand-card hover-glow">
        <div class="brand-left">
          <div class="brand-logo">KW</div>
          <div class="brand-info">
            <div class="version-row">
              <span class="version-label">{{ TEXTS.versionLabel }}:</span>
              <span class="version-value">{{ info.version }}</span>
              <el-tooltip :content="TEXTS.copyHint" placement="top">
                <button
                  class="icon-btn"
                  :aria-label="TEXTS.copyAriaLabel"
                  @click="handleCopy"
                >
                  <el-icon><CopyDocument /></el-icon>
                </button>
              </el-tooltip>
            </div>
            <div class="meta-row">
              <span class="meta-text">{{ TEXTS.releasedOn }} {{ info.buildDate }}</span>
              <span v-if="info.gitSha && info.gitSha !== 'unknown'" class="meta-sha">@{{ info.gitSha }}</span>
            </div>
            <div class="meta-row">
              <span class="meta-dim">Node {{ info.node }} · {{ info.platform }}</span>
            </div>
          </div>
        </div>

        <!-- 检查更新按钮：七态渲染（新增未启用/未配置、检查失败） -->
        <div class="update-btn-wrap">
          <el-tooltip
            v-if="updateState.kind === 'idle'"
            :content="TEXTS.updateAutoCheckHint"
            placement="top"
          >
            <el-button type="primary" :icon="Refresh" @click="handleCheck">
              {{ TEXTS.updateIdle }}
            </el-button>
          </el-tooltip>

          <el-button v-else-if="updateState.kind === 'loading'" loading>
            {{ TEXTS.updateLoading }}
          </el-button>

          <el-button v-else-if="updateState.kind === 'latest'" type="success" :icon="Check" disabled>
            {{ TEXTS.updateLatest }}
          </el-button>

          <!-- 未启用/未配置更新通道：常显提示，不能伪装成「已是最新」 -->
          <el-button
            v-else-if="updateState.kind === 'disabled'"
            type="warning"
            :icon="Warning"
            disabled
          >
            {{ updateState.reason === 'unconfigured' ? TEXTS.updateUnconfigured : TEXTS.updateDisabled }}
          </el-button>

          <el-button
            v-else-if="updateState.kind === 'check-failed'"
            type="danger"
            :data-tip="checkFailedTip"
            :icon="Warning"
            @click="handleCheck"
          >
            {{ checkFailedLabel }} · {{ TEXTS.updateRetry }}
          </el-button>

          <!-- 有新版本：优先一键下载更新包（有 downloadUrl），否则回退打开 release 页 -->
          <el-button
            v-else-if="updateState.kind === 'newer'"
            type="primary"
            data-tip="一键下载更新包"
            :icon="Top"
            @click="updateState.downloadUrl ? handleUpdate() : openReleaseUrl(updateState.url)"
          >
            {{ updateState.downloadUrl ? TEXTS.install : TEXTS.updateNewer }} ({{ updateState.latest }})
          </el-button>

          <!-- 下载中：进度条实时反映拉取进度 -->
          <div v-else-if="updateState.kind === 'downloading'" class="update-downloading">
            <el-icon class="downloading-icon"><Top /></el-icon>
            <el-progress
              :percentage="updateState.percent"
              :stroke-width="10"
              class="downloading-bar"
            />
            <span class="downloading-label">
              {{ TEXTS.updateDownloading }} {{ updateState.percent }}%
            </span>
          </div>

          <!-- 下载失败 / sha256 校验失败：可重试 -->
          <el-button
            v-else-if="updateState.kind === 'download-error'"
            type="danger"
            data-tip="重新下载更新包"
            :icon="Warning"
            @click="handleUpdate"
          >
            {{ updateState.reason === 'hash' ? TEXTS.updateDownloadHashError : TEXTS.updateDownloadFailed }}
            · {{ TEXTS.updateRetry }}
          </el-button>

          <el-button
            v-else
            type="danger"
            data-tip="重试检查更新"
            :icon="Warning"
            @click="handleCheck"
          >
            {{ updateState.reason === 'network' ? TEXTS.updateErrorNetwork : TEXTS.updateErrorServer }} · {{ TEXTS.updateRetry }}
          </el-button>

          <!-- 未启用时给出可操作说明（配置文件位置与字段），而不是仅一个灰按钮 -->
          <div v-if="updateState.kind === 'disabled'" class="update-off-hint">
            {{ TEXTS.updateDisabledHint }}
          </div>
        </div>
      </div>

      <!-- 外部链接列表 -->
      <div class="menu-list">
        <a
          v-for="(item, idx) in MENU_ITEMS"
          :key="item.key"
          :href="item.href"
          :target="item.external ? '_blank' : undefined"
          :rel="item.external ? 'noopener noreferrer' : undefined"
          class="menu-item hover-glow"
          :class="{ 'last-item': idx === MENU_ITEMS.length - 1 }"
          @click="handleMenuClick(item, $event)"
        >
          <span class="menu-label">{{ item.label }}</span>
          <el-icon class="menu-arrow" aria-hidden="true">
            <Top />
          </el-icon>
        </a>
      </div>

      <!-- 底部版权 -->
      <div class="about-footer">
        <el-tooltip :content="TEXTS.riskDisclaimer" placement="top">
          <span class="footer-text">© {{ new Date().getFullYear() }} {{ TEXTS.footerCopyright }}</span>
        </el-tooltip>
      </div>
    </div>

    <!-- 开源软件声明 Modal -->
    <AppModal
      v-model="licensesOpen"
      :title="TEXTS.licensesTitle"
      width="720"
    >
      <el-input
        v-model="search"
        :placeholder="TEXTS.licensesSearchPlaceholder"
        :prefix-icon="Search"
        clearable
        style="margin-bottom: 16px"
      />
      <div class="licenses-list">
        <div v-if="filteredDeps.length === 0" class="empty-hint">
          {{ TEXTS.emptySearch }}
        </div>
        <div v-for="d in filteredDeps" :key="d.name" class="license-item">
          <a
            :href="d.repo"
            target="_blank"
            rel="noopener noreferrer"
            class="license-name"
          >
            {{ d.name }}
            <span class="license-version">@{{ d.version }}</span>
          </a>
          <el-tag size="small" type="info" class="license-tag">{{ d.license }}</el-tag>
        </div>
      </div>
      <template #footer>
        <span class="dialog-footer-hint">{{ TEXTS.licensesFooter }}</span>
      </template>
    </AppModal>
  </div>
</template>

<style scoped>
.about-page {
  display: flex;
  flex-direction: column;
}

.about-card {
  position: relative;
  padding: 24px 28px;
  overflow: hidden;
  max-width: 820px;
  margin: 0 auto;
  width: 100%;
}

.card-deco {
  position: absolute;
  bottom: -50px;
  right: -40px;
  width: 220px;
  height: 220px;
  background: var(--grad-aurora);
  filter: blur(60px);
  opacity: 0.25;
  transform: rotate(18deg);
  border-radius: 50%;
  pointer-events: none;
  z-index: 0;
}

.about-head {
  position: relative;
  z-index: 1;
  margin-bottom: 20px;
}

.head-tag {
  display: inline-block;
  font-family: var(--font-mono);
  font-size: 11px;
  letter-spacing: 0.18em;
  color: var(--accent-readable, var(--neon-cyan));
  text-transform: uppercase;
  margin-bottom: 2px;
}

.head-title {
  margin: 0 0 2px;
  font-family: var(--font-display);
  font-size: 22px;
  font-weight: 900;
  letter-spacing: 0.02em;
}

.head-tip {
  margin: 0;
  color: var(--text-soft);
  font-size: 12px;
  font-family: var(--font-mono);
}

/* 品牌卡 */
.brand-card {
  position: relative;
  z-index: 1;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
  padding: 18px 22px;
  background: var(--bg-scene);
  border: 1px solid var(--purple-readable);
  border-radius: var(--radius-card);
  margin-bottom: 20px;
  transition: all 0.3s ease;
}

.brand-left {
  display: flex;
  align-items: center;
  gap: 14px;
  flex: 1;
  min-width: 0;
}

.brand-logo {
  width: 48px;
  height: 48px;
  border-radius: 12px;
  /* T04472 #7：品牌标「KW」是文字（按 4.5 判），压 --grad-aurora 实测 8/8 主题不达 AA（最差 1.34） */
  background: var(--on-aurora-bg);
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--on-aurora-fg);
  font-family: var(--font-display);
  font-size: 18px;
  font-weight: 900;
  letter-spacing: 0.05em;
  box-shadow: 0 0 18px var(--accent-purple-a40);
  flex-shrink: 0;
}

.brand-info {
  flex: 1;
  min-width: 0;
}

.version-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.version-label {
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--text-dim);
  letter-spacing: 0.05em;
}

.version-value {
  font-family: var(--font-display);
  font-size: 18px;
  font-weight: 700;
  color: var(--text-bright);
  letter-spacing: 0.03em;
}

.icon-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border: 1px solid var(--purple-readable);
  background: var(--bg-glass);
  color: var(--text-soft);
  border-radius: 8px;
  cursor: pointer;
  transition: all 0.3s ease;
  padding: 0;
}

.icon-btn:hover {
  border-color: var(--accent-readable, var(--neon-cyan));
  color: var(--accent-readable, var(--neon-cyan));
  box-shadow: var(--glow-cyan);
}

.meta-row {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 4px;
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--text-soft);
}

.meta-sha {
  font-family: var(--font-mono);
  color: var(--purple-readable, var(--neon-purple));
}

.meta-dim {
  color: var(--text-dim);
  font-size: 11px;
}

.update-btn-wrap {
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 6px;
}

/* T04568：未启用更新检查时的说明，窄屏换行而不是把版本信息挤走 */
.update-off-hint {
  max-width: 320px;
  font-size: 11px;
  line-height: 1.5;
  color: var(--text-soft);
  text-align: right;
}

/* 下载中进度条：固定最小宽度避免按钮区在百分比变化时抖动 */
.update-downloading {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 200px;
  padding: 4px 0;
}

.downloading-icon {
  color: var(--accent-readable, var(--neon-cyan));
  transform: rotate(45deg);
}

.downloading-bar {
  flex: 1;
  min-width: 0;
}

.downloading-label {
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--text-soft);
  white-space: nowrap;
}

/* 菜单列表 */
.menu-list {
  position: relative;
  z-index: 1;
  background: var(--bg-scene);
  border: 1px solid var(--purple-readable);
  border-radius: var(--radius-card);
  overflow: hidden;
  margin-bottom: 16px;
}

.menu-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 14px 18px;
  text-decoration: none;
  color: inherit;
  border-bottom: 1px solid var(--purple-readable);
  transition: background-color 120ms cubic-bezier(0.2, 0, 0, 1);
  cursor: pointer;
}

.menu-item.last-item {
  border-bottom: none;
}

.menu-item:hover {
  background: var(--accent-purple-a08);
}

.menu-label {
  font-size: 14px;
  color: var(--text-base);
  font-family: var(--font-body);
  letter-spacing: 0.02em;
}

.menu-arrow {
  font-size: 12px;
  color: var(--text-dim);
  transform: rotate(45deg);
  transition: color 0.2s ease;
}

.menu-item:hover .menu-arrow {
  color: var(--accent-readable, var(--neon-cyan));
}

/* 底部版权 */
.about-footer {
  position: relative;
  z-index: 1;
  text-align: center;
  padding-top: 8px;
}

.footer-text {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-dim);
  letter-spacing: 0.05em;
  cursor: help;
}

/* 开源声明 Modal 内部 */
.licenses-list {
  max-height: 60vh;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.empty-hint {
  text-align: center;
  padding: 32px 0;
  color: var(--text-soft);
  font-size: 13px;
}

.license-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 8px 12px;
  border-radius: 8px;
  transition: background 0.2s ease;
}

.license-item:hover {
  background: var(--accent-purple-a08);
}

.license-name {
  color: var(--text-base);
  text-decoration: none;
  font-size: 13px;
  font-family: var(--font-mono);
}

.license-name:hover {
  color: var(--accent-readable, var(--neon-cyan));
}

.license-version {
  color: var(--text-soft);
  margin-left: 6px;
  font-size: 12px;
}

.license-tag {
  font-family: var(--font-mono);
}

.dialog-footer-hint {
  font-size: 12px;
  color: var(--text-soft);
  font-family: var(--font-mono);
}

/* 响应式：小屏堆叠 */
@media (max-width: 768px) {
  .brand-card {
    flex-direction: column;
    align-items: stretch;
  }

  .update-btn-wrap {
    width: 100%;
  }

  .update-btn-wrap :deep(.el-button) {
    width: 100%;
  }
}
</style>
