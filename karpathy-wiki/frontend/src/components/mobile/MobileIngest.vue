<script setup lang="ts">
// 移动端「投递采集」页（SRS FR-ING）。
// 复用 useCompileStore 的状态机（prepareCompile + handleEvent）维护进度/时间线/生成页面，
// 自行消费 /api/compile 的 SSE 流（经 apiFetch 注入 Bearer token）。
// 四种投递方式：链接(url) / 文字(text) / 文件(file) / 拍照(photo，图片 OCR 入库)。
import { ref, watch, onBeforeUnmount } from 'vue';
import { apiFetch, API_BASE } from '../../utils/apiBase';
import { useCompileStore } from '../../stores/compile';
import type { IngestPayload } from '../../types';

const store = useCompileStore();

type Mode = 'url' | 'text' | 'file' | 'photo';
const mode = ref<Mode>('url');

const urlInput = ref('');
const textInput = ref('');
const selectedFile = ref<File | null>(null);
// 拍照模式选中的图片：与文件模式分开存放，避免切换 Tab 时互相污染
const photoFile = ref<File | null>(null);
const formErr = ref('');

let abortCtl: AbortController | null = null;

const MAX_FILE_SIZE_MB = 10;
// 与桌面端 /config 的 batch.allowedExtensions 默认集合保持一致（含可转写的常见音频）
const ALLOWED_EXTENSIONS = [
  'md', 'txt', 'pdf', 'html', 'json', 'docx', 'xlsx', 'pptx', 'doc', 'xls',
  'mp3', 'wav', 'ogg', 'flac', 'm4a', 'aac', 'webm',
];
const ALLOWED_EXT = ALLOWED_EXTENSIONS.map((e) => `.${e}`).join(',');
// 拍照白名单与后端 ocr-convert.ts 的 OCR_SUPPORTED_MIME 保持一致
const PHOTO_EXTENSIONS = ['jpg', 'jpeg', 'png', 'gif', 'webp'];
const PHOTO_ACCEPT = 'image/jpeg,image/png,image/gif,image/webp';
// 图片缩略预览（Object URL），组件卸载或换图时释放
const photoPreview = ref('');

watch(mode, () => {
  formErr.value = '';
});

function extensionOf(name: string): string {
  return name.split('.').pop()?.toLowerCase() ?? '';
}

function validateFile(file: File): string {
  if (!ALLOWED_EXTENSIONS.includes(extensionOf(file.name))) return '不支持该文件类型，请查看下方支持列表';
  if (file.size > MAX_FILE_SIZE_MB * 1024 * 1024) return `文件大小超过 ${MAX_FILE_SIZE_MB}MB 上限`;
  return '';
}

function onFileChange(e: Event) {
  const target = e.target as HTMLInputElement;
  const file = target.files && target.files.length ? target.files[0] : null;
  formErr.value = '';
  if (!file) {
    selectedFile.value = null;
    return;
  }
  const err = validateFile(file);
  if (err) {
    selectedFile.value = null;
    formErr.value = err;
    // 清空原生 input，允许用户重新选择同一个文件
    target.value = '';
    return;
  }
  selectedFile.value = file;
}

/** 校验拍照图片：类型白名单 + 大小上限 */
function validatePhoto(file: File): string {
  if (!PHOTO_EXTENSIONS.includes(extensionOf(file.name))) return '仅支持 jpg / png / gif / webp 图片';
  if (file.size > MAX_FILE_SIZE_MB * 1024 * 1024) return `图片大小超过 ${MAX_FILE_SIZE_MB}MB 上限`;
  return '';
}

function onPhotoChange(e: Event) {
  const target = e.target as HTMLInputElement;
  const file = target.files && target.files.length ? target.files[0] : null;
  formErr.value = '';
  setPhoto(file, () => {
    // 校验失败时清空原生 input，允许用户重新拍摄同一张照片
    target.value = '';
  });
}

function setPhoto(file: File | null, onError?: () => void): void {
  // 释放旧预览的 Object URL，避免内存泄漏
  if (photoPreview.value) URL.revokeObjectURL(photoPreview.value);
  photoPreview.value = '';
  photoFile.value = null;
  if (!file) return;
  const err = validatePhoto(file);
  if (err) {
    formErr.value = err;
    onError?.();
    return;
  }
  photoFile.value = file;
  photoPreview.value = URL.createObjectURL(file);
}

/** 解析单行 SSE 并转发给 store */
function processSseLine(line: string, ev: string): string {
  if (line.startsWith('event: ')) {
    return line.slice(7).trim();
  }
  if (line.startsWith('data: ')) {
    try {
      store.handleEvent(ev, JSON.parse(line.slice(6)));
    } catch {
      // 跳过无法解析的行
    }
    return '';
  }
  return ev;
}

/** 从 SSE 流中逐块读取并转发事件 */
async function readSseStream(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const decoder = new TextDecoder();
  let buf = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    let ev = '';
    for (const line of lines) {
      ev = processSseLine(line, ev);
    }
  }
}

/** 处理非 AbortError 的异常 */
function handleCompileError(err: unknown) {
  if ((err as Error).name !== 'AbortError') {
    store.handleEvent('error', { message: (err as Error).message });
  }
}

// 消费 /api/compile 的 SSE 流，逐事件转发给 store.handleEvent（单文件模式：progress/page/done/error）
async function runCompile(payload: IngestPayload) {
  store.prepareCompile(payload);
  formErr.value = '';
  abortCtl = new AbortController();

  try {
    const init: RequestInit = { method: 'POST', signal: abortCtl.signal };
    // FormData 让浏览器自动设置 multipart boundary；JSON 由 apiFetch 自动补 Content-Type
    init.body = payload instanceof FormData ? payload : JSON.stringify(payload);

    const res = await apiFetch(`${API_BASE}/compile`, init);
    if (!res.ok) {
      const msg = await res.text().catch(() => '');
      store.handleEvent('error', { message: `HTTP ${res.status}: ${msg || res.statusText}` });
      return;
    }
    const reader = res.body?.getReader();
    if (!reader) {
      store.handleEvent('error', { message: '无法读取响应流' });
      return;
    }

    await readSseStream(reader);
  } catch (err) {
    handleCompileError(err);
  } finally {
    abortCtl = null;
  }
}

/** 文件模式提交：先判空，再走扩展名/大小校验（保留 onFileChange 给出的精确原因，避免被覆盖） */
function submitFile(): void {
  if (!selectedFile.value) {
    if (!formErr.value) formErr.value = '请选择文件';
    return;
  }
  formErr.value = '';
  const err = validateFile(selectedFile.value);
  if (err) {
    formErr.value = err;
    return;
  }
  const fd = new FormData();
  fd.append('file', selectedFile.value, selectedFile.value.name);
  void runCompile(fd);
}

/** 拍照模式提交：图片经 multipart 上传，后端走 OCR 转 Markdown 后编译入库 */
function submitPhoto(): void {
  if (!photoFile.value) {
    if (!formErr.value) formErr.value = '请拍摄或选择一张图片';
    return;
  }
  formErr.value = '';
  const err = validatePhoto(photoFile.value);
  if (err) {
    formErr.value = err;
    return;
  }
  const fd = new FormData();
  fd.append('file', photoFile.value, photoFile.value.name);
  void runCompile(fd);
}

/** URL / 纯文本模式提交：先 trim 再判空与 URL 格式 */
function submitTextual(kind: 'url' | 'text'): void {
  formErr.value = '';
  if (kind === 'url') {
    const c = urlInput.value.trim();
    if (!c) {
      formErr.value = '请输入链接';
      return;
    }
    if (!/^https?:\/\/[^\s]+$/i.test(c)) {
      formErr.value = '链接必须以 http:// 或 https:// 开头';
      return;
    }
    void runCompile({ type: 'url', content: c });
    return;
  }
  const c = textInput.value.trim();
  if (!c) {
    formErr.value = '请输入内容';
    return;
  }
  void runCompile({ type: 'text', content: c });
}

function submit() {
  if (store.isCompiling) return;
  if (mode.value === 'file') {
    submitFile();
    return;
  }
  if (mode.value === 'photo') {
    submitPhoto();
    return;
  }
  submitTextual(mode.value === 'url' ? 'url' : 'text');
}

function cancel() {
  abortCtl?.abort();
  store.cancelCompile();
}

function resetAll() {
  store.reset();
  urlInput.value = '';
  textInput.value = '';
  selectedFile.value = null;
  setPhoto(null);
}

onBeforeUnmount(() => {
  // 释放拍照预览的 Object URL
  if (photoPreview.value) URL.revokeObjectURL(photoPreview.value);
});

// 已生成页面点击 → 跳转到浏览页查看（复用 MobileShell 监听的 karpathy:jump-vault 事件）
function openPage(path: string) {
  window.dispatchEvent(new CustomEvent('karpathy:jump-vault', { detail: { path } }));
}
</script>

<template>
  <div class="mi-root">
    <!-- 页面标题 -->
    <h1 class="mi-title">投递资料</h1>

    <!-- 方式切换 -->
    <div class="mi-seg" role="tablist">
      <button
        :class="{ on: mode === 'url' }"
        role="tab"
        :aria-selected="mode === 'url'"
        @click="mode = 'url'"
      >
        链接
      </button>
      <button
        :class="{ on: mode === 'text' }"
        role="tab"
        :aria-selected="mode === 'text'"
        @click="mode = 'text'"
      >
        文字
      </button>
      <button
        :class="{ on: mode === 'file' }"
        role="tab"
        :aria-selected="mode === 'file'"
        @click="mode = 'file'"
      >
        文件
      </button>
      <button
        :class="{ on: mode === 'photo' }"
        role="tab"
        :aria-selected="mode === 'photo'"
        @click="mode = 'photo'"
      >
        拍照
      </button>
    </div>

    <!-- 表单（非编译中展示） -->
    <div v-if="!store.isCompiling && !store.isDone" class="mi-form">
      <label v-if="mode === 'url'" class="mi-field">
        <span class="mi-label">网页链接</span>
        <input
          v-model="urlInput"
          class="mi-input"
          type="url"
          inputmode="url"
          placeholder="https://…"
        />
      </label>

      <label v-else-if="mode === 'text'" class="mi-field">
        <span class="mi-label">粘贴文字 / 网页片段</span>
        <textarea
          v-model="textInput"
          class="mi-textarea"
          rows="6"
          placeholder="把要入库的内容粘贴到这里…"
        />
      </label>

      <label v-else-if="mode === 'file'" class="mi-field">
        <span class="mi-label">选择文件</span>
        <input
          class="mi-file"
          type="file"
          :accept="ALLOWED_EXT"
          @change="onFileChange"
        />
        <span v-if="selectedFile" class="mi-file-name">{{ selectedFile.name }}</span>
        <span v-else class="mi-hint">支持 md / txt / pdf / html / json / Office 文档及常见音频，单文件 ≤ {{ MAX_FILE_SIZE_MB }}MB</span>
      </label>

      <!-- 拍照模式（SRS FR-ING-01）：capture 让手机直接唤起相机，桌面浏览器退化为文件选择。
           图片经后端 OCR 转写为 Markdown 后编译入库；未配置 OCR 视觉模型时后端会提示无法识别。 -->
      <div v-else class="mi-field">
        <span class="mi-label">拍摄或选择图片</span>
        <label class="mi-photo-pick">
          <input
            class="mi-photo-input"
            type="file"
            :accept="PHOTO_ACCEPT"
            capture="environment"
            @change="onPhotoChange"
          />
          <template v-if="photoPreview">
            <img class="mi-photo-preview" :src="photoPreview" alt="待投递照片预览" />
            <span class="mi-photo-repick">点击重新拍摄或选择</span>
          </template>
          <template v-else>
            <svg class="mi-photo-placeholder" viewBox="0 0 24 24" width="32" height="32" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
              <circle cx="12" cy="13" r="4" />
            </svg>
            <span class="mi-photo-placeholder-text">点击拍照</span>
          </template>
        </label>
        <span class="mi-hint">照片经 OCR 转写为文字后编译入库；识别依赖配置中心的 OCR 视觉模型，单张 ≤ {{ MAX_FILE_SIZE_MB }}MB</span>
      </div>

      <p v-if="formErr" class="mi-form-err" role="alert" aria-live="polite">{{ formErr }}</p>

      <button class="mi-submit" @click="submit">投递入库</button>
    </div>

    <!-- 进度面板（编译中） -->
    <div v-else-if="store.isCompiling" class="mi-progress">
      <div class="mi-step">
        <span class="mi-spinner" />
        {{ store.stepLabel(store.currentStep) || '处理中…' }}
      </div>
      <div class="mi-bar">
        <div class="mi-bar-fill" :style="{ width: store.progressPercentage + '%' }" />
      </div>
      <p class="mi-pct">{{ store.progressPercentage }}%</p>
      <ul class="mi-timeline">
        <li v-for="(t, i) in store.timeline" :key="i" class="mi-tl-item">
          <span class="mi-tl-dot" :class="'st-' + t.status" />
          <span class="mi-tl-msg">{{ t.message || store.stepLabel(t.step) }}</span>
        </li>
      </ul>
      <button class="mi-cancel" @click="cancel">取消投递</button>
    </div>

    <!-- 结果面板（完成/错误/取消） -->
    <div v-else class="mi-result">
      <div
        class="mi-result-head"
        :class="{ ok: store.isDone && !store.errorMessage, err: !!store.errorMessage, cancel: store.isCancelled }"
      >
        <template v-if="store.isCancelled">已取消投递</template>
        <template v-else-if="store.errorMessage">投递失败</template>
        <template v-else>投递完成</template>
      </div>

      <p v-if="store.doneMessage" class="mi-done-msg">{{ store.doneMessage }}</p>
      <p v-if="store.errorMessage" class="mi-err-msg">{{ store.errorMessage }}</p>

      <div v-if="store.generatedPages.length" class="mi-pages">
        <p class="mi-pages-title">已生成页面</p>
        <button
          v-for="(p, i) in store.generatedPages"
          :key="i"
          class="mi-page"
          @click="openPage(p.path)"
        >
          <span class="mi-page-icon">
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8">
              <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
              <polyline points="14 2 14 8 20 8" />
              <line x1="16" y1="13" x2="8" y2="13" />
              <line x1="16" y1="17" x2="8" y2="17" />
              <polyline points="10 9 9 9 8 9" />
            </svg>
          </span>
          <span class="mi-page-title">{{ p.title }}</span>
          <span class="mi-page-go">查看</span>
        </button>
      </div>

      <button class="mi-again" @click="resetAll">再投一篇</button>
    </div>
  </div>
</template>

<style scoped>
.mi-root {
  padding: 16px;
  font-family: var(--font-body);
  display: flex;
  flex-direction: column;
  gap: 16px;
  color: var(--m-text, #111111);
}

.mi-title {
  margin: 0;
  font-size: 20px;
  font-weight: 700;
  color: var(--m-text, #111111);
  line-height: 1.2;
}

/* 方式切换 */
.mi-seg {
  display: flex;
  background: var(--m-surface, #f5f6f8);
  border: 1px solid var(--m-border, #ececee);
  border-radius: 10px;
  padding: 3px;
  gap: 3px;
}
.mi-seg button {
  flex: 1;
  border: none;
  background: transparent;
  color: var(--m-muted, #777777);
  font-size: 14px;
  font-weight: 600;
  padding: 8px 0;
  border-radius: 8px;
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease;
  font-family: var(--font-body);
}
.mi-seg button.on {
  background: var(--m-primary, #0f4c81);
  color: var(--m-on-primary, #ffffff);
}

/* 表单 */
.mi-form {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.mi-field {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.mi-label {
  font-size: 13px;
  font-weight: 600;
  color: var(--m-muted, #777777);
}
.mi-input,
.mi-textarea {
  width: 100%;
  border: 1px solid var(--m-border, #ececee);
  background: var(--m-surface, #f5f6f8);
  color: var(--m-text, #111111);
  border-radius: 10px;
  padding: 11px 12px;
  font-size: 14px;
  font-family: var(--font-body);
  outline: none;
  box-sizing: border-box;
}
.mi-textarea {
  resize: vertical;
  line-height: 1.6;
}
.mi-input::placeholder,
.mi-textarea::placeholder {
  color: var(--m-text-3, #666b73);
}
.mi-input:focus,
.mi-textarea:focus {
  border-color: var(--m-primary, #0f4c81);
  background: var(--m-surface, #ffffff);
}
.mi-file {
  width: 100%;
  font-size: 13px;
  color: var(--m-muted, #777777);
}
.mi-file-name {
  font-size: 13px;
  color: var(--m-primary, #0f4c81);
  word-break: break-all;
}
.mi-hint {
  font-size: 12px;
  color: var(--m-muted, #777777);
}

/* 拍照模式：可点击的大块选择区，未选图时显示占位图标，选中后显示缩略图 */
.mi-photo-pick {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  min-height: 160px;
  border: 1px dashed var(--m-border, #ececee);
  border-radius: 10px;
  background: var(--m-surface, #f5f6f8);
  padding: 14px;
  cursor: pointer;
  text-align: center;
}
.mi-photo-pick:active {
  background: var(--m-surface, #ffffff);
}
/* 原生 input 隐藏但保留可聚焦性（label 点击即触发），不 display:none 以免键盘/读屏失焦 */
.mi-photo-input {
  position: absolute;
  width: 1px;
  height: 1px;
  opacity: 0;
  overflow: hidden;
}
.mi-photo-placeholder {
  color: var(--m-muted, #777777);
}
.mi-photo-placeholder-text {
  font-size: 14px;
  font-weight: 600;
  color: var(--m-primary, #0f4c81);
}
.mi-photo-preview {
  max-width: 100%;
  max-height: 240px;
  border-radius: 8px;
  object-fit: contain;
}
.mi-photo-repick {
  font-size: 12px;
  color: var(--m-muted, #777777);
}
.mi-form-err {
  color: var(--m-danger, #c62828);
  font-size: 12px;
  margin: 0;
}
.mi-submit {
  margin-top: 4px;
  height: 44px;
  border: none;
  border-radius: 10px;
  background: var(--m-primary, #0f4c81);
  color: var(--m-on-primary, #ffffff);
  font-size: 15px;
  font-weight: 700;
  cursor: pointer;
  letter-spacing: 0.5px;
}
.mi-submit:active {
  opacity: 0.92;
}

/* 进度 */
.mi-progress {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.mi-step {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 14px;
  font-weight: 600;
  color: var(--m-text, #111111);
}
.mi-spinner {
  width: 16px;
  height: 16px;
  border: 2px solid var(--m-border, #ececee);
  border-top-color: var(--m-primary, #0f4c81);
  border-radius: 50%;
  animation: mi-spin 0.8s linear infinite;
}
@keyframes mi-spin {
  to { transform: rotate(360deg); }
}
.mi-bar {
  height: 6px;
  border-radius: 999px;
  background: var(--m-border, #ececee);
  overflow: hidden;
}
.mi-bar-fill {
  height: 100%;
  background: var(--m-primary, #0f4c81);
  transition: width 0.4s ease;
}
.mi-pct {
  margin: 0;
  font-size: 12px;
  color: var(--m-muted, #777777);
  text-align: right;
}
.mi-timeline {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 40vh;
  overflow-y: auto;
}
.mi-tl-item {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  font-size: 13px;
  color: var(--m-muted, #777777);
}
.mi-tl-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  margin-top: 5px;
  flex-shrink: 0;
  background: var(--m-border, #ececee);
}
.mi-tl-dot.st-done {
  background: var(--m-primary, #0f4c81);
}
.mi-tl-dot.st-running {
  background: var(--m-warning-fg, #8a5200);
}
.mi-tl-dot.st-error {
  background: var(--m-danger, #c62828);
}
.mi-cancel {
  margin-top: 4px;
  height: 40px;
  border: 1px solid var(--m-border, #ececee);
  background: var(--m-surface, #ffffff);
  color: var(--m-muted, #777777);
  border-radius: 10px;
  font-size: 14px;
  font-weight: 600;
  cursor: pointer;
}
.mi-cancel:active {
  background: var(--m-surface, #f5f6f8);
}

/* 结果 */
.mi-result {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.mi-result-head {
  font-size: 16px;
  font-weight: 700;
  text-align: center;
  padding: 14px;
  border-radius: 10px;
  background: var(--m-surface, #f5f6f8);
  border: 1px solid var(--m-border, #ececee);
  color: var(--m-text, #111111);
}
.mi-result-head.ok {
  color: var(--m-primary, #0f4c81);
  background: var(--m-primary-soft, rgba(15, 76, 129, 0.06));
  border-color: var(--m-primary-border, rgba(15, 76, 129, 0.18));
}
.mi-result-head.err {
  color: var(--m-danger, #c62828);
  background: var(--m-danger-soft, rgba(198, 40, 40, 0.08));
  border-color: var(--m-danger-border, rgba(198, 40, 40, 0.35));
}
.mi-result-head.cancel {
  color: var(--m-muted, #777777);
}
.mi-done-msg,
.mi-err-msg {
  margin: 0;
  font-size: 13px;
  color: var(--m-muted, #777777);
  text-align: center;
}
.mi-err-msg {
  color: var(--m-danger, #c62828);
}
.mi-pages {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.mi-pages-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--m-muted, #777777);
  margin: 0;
}
.mi-page {
  display: flex;
  align-items: center;
  gap: 10px;
  border: 1px solid var(--m-border, #ececee);
  background: var(--m-surface, #f5f6f8);
  border-radius: 10px;
  padding: 10px 12px;
  cursor: pointer;
  text-align: left;
  font-family: var(--font-body);
  color: var(--m-text, #111111);
}
.mi-page:active {
  border-color: var(--m-primary, #0f4c81);
}
.mi-page-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border-radius: 50%;
  background: var(--m-surface, #ffffff);
  color: var(--m-primary, #0f4c81);
  flex-shrink: 0;
}
.mi-page-title {
  flex: 1;
  min-width: 0;
  font-size: 14px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mi-page-go {
  font-size: 12px;
  color: var(--m-primary, #0f4c81);
  flex-shrink: 0;
  font-weight: 600;
}
.mi-again {
  margin-top: 2px;
  height: 44px;
  border: none;
  border-radius: 10px;
  background: var(--m-primary, #0f4c81);
  color: var(--m-on-primary, #ffffff);
  font-size: 15px;
  font-weight: 700;
  cursor: pointer;
  letter-spacing: 0.5px;
}
.mi-again:active {
  opacity: 0.92;
}
</style>
