# 技能管理页面代码走查报告

> 审查日期：2026-11-24
> 审查范围：本会话涉及的 `Skill.vue`、`StateBlock.vue`、`MobileShell.vue`、`stores/skill.ts`、`utils/skillMarkdown.ts`、`utils/apiError.ts`，以及 8 个技能页测试文件、主题矩阵脚本和第九轮报告。未评审工作区中其他人修改的 `SingleFileProgressBar.vue`、`MobileIngest.vue`、`compile.ts`、`light-business.css` 等无关文件。
> 结论先行（审查时点）：功能主流程和大多数边界修复有效，但审查时**不能按 9.4/10、48/48 合并**。禁用态的对比度证据忽略了祖先 `opacity`，实际有多项低于 4.5:1；详情请求和开关操作存在并发竞态。建议先修 H1/H2，再重跑主题矩阵和并发用例。
>
> **修复后状态（第十轮 2026-11-24，最终复验 2026-11-25）**：H1/H2/H3、M1–M5、L1/L3/L4/L7 与 L2 已落地；L5 由 M3 覆盖，L6 补了移动 variant 用例。受影响 8 个测试文件 **64/64 通过**，跨页/共享组件回归 **125/125 本轮通过**，1440/375 主题矩阵重跑 **48/48（最低 5.16:1）**，移动原生 light/glass **6/6（最低 5.59:1）**。第十一轮重跑曾发现 glass 主题 L2 卡面/文字错配，已修复并复验。综合复评 **9.2 / 10**，详见第八节。

---

## 一、总体评价

| 维度 | 评价 | 说明 |
|---|---|---|
| 功能完整性 | 较好 | CRUD、筛选、空/错态、超时、TOC、复制、移动返回键等主路径均已落地；审查时 45/45，修复后专项 64/64，源码与测试 tsc 均 exit 0。 |
| 代码结构 | 中等偏上 | `error/listError/detailError` 分层、非乐观更新、转义后 `v-html` 都是正确方向；但详情/列表/开关缺少请求序列控制。 |
| 边界与并发 | 不足 | 详情快速切换、列表刷新/上传并发、连续点击开关、复制期间切页均存在旧请求覆盖新状态的风险。 |
| 可访问性 | 不达标 | 禁用行整体 `opacity: 0.6` 把名称、描述、元信息和状态徽标一起压暗；按真实合成值，多个主题低于 AA。 |
| 验证可信度 | 不足 | 52/53/54 矩阵只读 `getComputedStyle().color`，没有合成祖先 `opacity`，导致禁用态数值系统性偏高。 |
| 综合暂评 | **7.2 / 10** | 功能实现约 8.2；并发/可访问性约 6.0；验证证据约 5.0。修完 H1/H2 并重跑后可回到 8.8–9.2 区间。 |

**不建议把当前“9.4/10、48/48”作为验收结论。** 空态和错误态的矩阵仍然有效；禁用态的 16 个组合（8 主题 × 1440/375）至少有一项文本低于 4.5:1，54 的 6 个移动原生组合中的禁用态同样受影响。

---

## 二、高风险问题

### H1（最高优先级）：禁用行整体降透明度，实际对比度不达标，且矩阵测法漏算

**涉及代码**

`frontend/src/views/Skill.vue:1020`

```css
.skill-item.is-disabled .skill-icon,
.skill-item.is-disabled .skill-main {
  opacity: 0.6;
}
```

`skill-main` 内包含 `.skill-name`、`.skill-desc`、`.skill-meta-text` 和 `.skill-state-badge`。`opacity` 会先对整个子树做组透明度，再把结果合成到卡片背景上；`getComputedStyle(child).color` 返回的仍是未降透明的原始颜色。

**实际证据**

`53-theme-light-business-disabled-375.png` 中，徽标文字像素为 `rgb(109,109,110)`，徽标底为 `rgb(244,231,232)`，实算对比度 **4.27:1**，不是报告里的 14.38:1。原因正是 `#111` 叠加 0.6 透明度后变成 `rgb(109,109,110)`。

按同一合成方式重算：

| 主题 | 1440 禁用名称 | 1440 禁用元信息 | 1440 禁用徽标 | 375 禁用元信息 | 375 禁用徽标 |
|---|---:|---:|---:|---:|---:|
| light-business | 4.94 | **2.66** | **4.34** | **2.50** | **4.27** |
| product | 7.17 | **3.37** | 6.81 | **2.50** | **4.19** |
| dark | 5.63 | **3.13** | 5.13 | **3.39** | 5.66 |
| portfolio | 4.52 | **2.71** | **3.97** | **2.50** | **4.25** |
| macaron | **3.35** | **2.49** | **3.21** | **2.50** | 4.66 |
| enterprise | 4.69 | **2.88** | **4.23** | **2.50** | **4.38** |
| ecommerce | 4.51 | **2.41** | **4.11** | **2.50** | **4.43** |
| creative | 6.21 | **3.01** | 5.83 | **2.50** | **4.18** |

粗体为低于 4.5:1。即使只按 1440/375 的 48 组合统计，**16 个禁用组合全部有至少一项不达标**；`54` 的 mobile light/glass 禁用态也因为同一层 `opacity` 而失效。原报告中的“禁用名称 7.94–15.72、元信息 5.22–6.68、徽标 7.39–13.62”是未叠加透明度的源码色，不是屏幕实际色。

**影响与触发**

- 任意禁用技能在桌面或移动列表中出现。
- 用户需要读名称、导入时间、格式、大小等信息来决定是否重新启用；这些信息被整体压暗到 2.5–3.4:1，实际不可读。
- 状态徽标“已禁用”是状态语义，不属于可忽略的装饰文本；在当前实现下不能按 AA 验收。

**修复建议**

不要对承载文本的 `.skill-main` 使用组透明度。只弱化非文本图标，文本改用明确的禁用态 token：

```css
.skill-item.is-disabled .skill-icon {
  opacity: .55;
}

/* 不再降低文本整体透明度 */
.skill-item.is-disabled .skill-main {
  opacity: 1;
}

.skill-item.is-disabled .skill-name {
  color: var(--text-base);
}

.skill-item.is-disabled .skill-desc,
.skill-item.is-disabled .skill-meta-text {
  color: var(--text-soft);
}

.skill-item.is-disabled .skill-state-badge {
  color: var(--text-base);
}
```

如果希望保留“灰掉”的视觉，可以加轻微去饱和或虚线边框，但不要降低文本组透明度。修复后至少重跑：

- 1440/375 各 8 主题 × 禁用态的截图；
- 54 的 light/glass 禁用态；
- 名称、描述、元信息、徽标的**实际像素**或含 `opacity` 合成的对比度。

矩阵脚本也应加保护：

```js
function opacityChain(el) {
  let o = 1;
  let p = el;
  while (p) {
    o *= parseFloat(getComputedStyle(p).opacity || '1');
    p = p.parentElement;
  }
  return o;
}
// 若 opacityChain(textNode) < 1，不能直接用 getComputedStyle().color 计算，
// 应走截图取样或逐层合成。
```

`state-block.test.ts` 目前只锁源码字符串，无法捕获这类级联错误；建议增加一条“文本祖先不得有 opacity < 1”的实际渲染断言。

---

### H2（高）：详情请求没有序列控制，慢请求会覆盖后打开的技能

**涉及代码**

`Skill.vue:273`：

```ts
async function loadDetail(id: string): Promise<void> {
  detailLoading.value = true;
  detailError.value = '';
  const detail = await store.fetchSkillDetail(id);
  detailLoading.value = false;
  if (!detail) {
    detailError.value = store.detailError || '获取技能详情失败';
  }
}
```

`stores/skill.ts:157` 的 `fetchSkillDetail` 直接写全局 `currentDetail`/`detailError`，没有请求序号或 AbortController。

**触发场景**

1. 点击技能 A，详情请求未返回；
2. 返回列表，立即点击技能 B；
3. A 的响应晚于 B 返回；
4. A 覆盖 `currentDetail` 和 `detailError`，页面显示 B 的标题却展示 A 的内容，或 B 已成功却被 A 的错误态盖住；
5. `detailLoading=false` 也可能由 A 先执行，提前结束 B 的加载骨架。

**影响**

- 用户看到错误的技能正文、文件列表或错误提示；
- 重试可能继续以错误 id 请求；
- 与复制全文、TOC 组合时会把上一技能内容复制/跳转，属于数据正确性问题。

**修复建议**

视图层和 store 层都加请求序列；返回时只允许最新请求落地：

```ts
let detailSeq = 0;

async function loadDetail(id: string): Promise<void> {
  const seq = ++detailSeq;
  detailLoading.value = true;
  detailError.value = '';
  const detail = await store.fetchSkillDetail(id);
  if (seq !== detailSeq) return; // 旧请求直接丢弃
  detailLoading.value = false;
  if (!detail) {
    detailError.value = store.detailError || '获取技能详情失败';
  }
}

function backToList(): void {
  detailSeq++; // 让所有在途详情请求失效
  // 原有清理逻辑...
}
```

store 层同样建议加 `detailSeq`，并在 `fetchSkillDetail` 返回前检查；更彻底的做法是给 `fetchSkillDetail(id, signal)` 传入可取消的 `AbortController`，同时保留 10 秒超时信号。不要只依赖 `detailSkillId` 字符串，它只能表示“最后点击了谁”，不能表示“哪个响应还应该被接受”。

---

### H3（高）：启用开关没有请求互斥，快速连续点击会造成最终状态与服务端不一致

**涉及代码**

`Skill.vue:386` 的 `toggleEnabled` 直接调用 `store.setSkillEnabled`；`stores/skill.ts:71` 的 PATCH 没有 pending 状态、请求序号或队列。开关不是 `v-model`，服务端返回前用户可以再次触发 `change`。

**触发场景**

- 网络 200–800ms，快速点击同一开关两次；
- 第一次 `enabled=true`、第二次 `enabled=false`；
- 两个 PATCH 乱序到达，store 用最后返回的响应覆盖本地；界面可能显示与服务端最终落盘状态相反；
- 第二次失败时，第一次成功的状态也可能被错误覆盖。

**影响**

- 技能启用状态与 `SKILL.md` 实际状态不一致；
- 计数“可用技能”与列表状态矛盾；
- 用户无法通过再次点击判断真实状态，需要刷新。

**修复建议**

在 store 或视图层按 id 做互斥，请求未完成时禁用该行开关：

```ts
const pendingEnabled = reactive(new Set<string>());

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
```

模板：

```vue
<el-switch
  :model-value="skill.enabled"
  :disabled="pendingEnabled.has(skill.id)"
  @change="(v) => toggleEnabled(skill, v)"
/>
```

如果产品要求“最后一次点击获胜”，则不要禁用，而是在 store 内按 id 串行化 PATCH，并丢弃已经过期的响应；无论哪种，都不能让两个请求自由并行写同一个状态。

---

## 三、中风险问题

### M1：上传缺少超时、取消与网络错误翻译

**涉及代码**

`stores/skill.ts:119-154`：

```ts
const res = await apiFetch(`${API_BASE}/skills/import`, {
  method: 'POST',
  body: formData,
});
...
} catch (e) {
  error.value = e instanceof Error ? e.message : '上传技能失败';
```

列表、详情、启停、删除都用了 `requestSignal()`，上传没有；上传 catch 也没有走 `requestErrorText`。

**影响**

- 后端或网络黑洞时 `uploading=true` 永久保持，上传区一直“正在上传”，无法恢复；
- 离线或浏览器网络错误时 `store.error` 是 `Failed to fetch`，页面错误条显示英文；
- `Skill.vue` 再用 `apiErrorMessage` 映射 `Failed to fetch` 为“后端服务未运行”，在手机断网时会给出错误诊断；
- 10MB 文件在慢网络下可能需要较长时间，不能简单复用 10 秒超时，应该使用更长的上传专用超时并提供取消。

**修复建议**

```ts
const UPLOAD_TIMEOUT_MS = 60_000;

function requestSignal(timeoutMs = REQUEST_TIMEOUT_MS): AbortSignal | undefined {
  // 原实现...
}

async function uploadSkill(file: File): Promise<SkillImportResult | null> {
  // ...
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPLOAD_TIMEOUT_MS);
  try {
    const res = await apiFetch(`${API_BASE}/skills/import`, {
      method: 'POST',
      body: formData,
      signal: controller.signal,
    });
    // ...
  } catch (e) {
    error.value = requestErrorText(e, '上传技能失败');
    return null;
  } finally {
    clearTimeout(timer);
    uploading.value = false;
  }
}
```

同时在 `uploadFile` 入口加 `if (store.uploading) return;`，避免拖拽/程序化选择在已有上传时再开第二个请求。

---

### M2：列表刷新与上传后的自动刷新可能交叉，旧响应覆盖新列表

**涉及代码**

`stores/skill.ts:96-115` 的 `fetchSkills` 只有布尔 `loading`，没有请求序号；`uploadSkill` 成功后 `await fetchSkills()`；`onMounted` 还可能同时发起首次列表请求。

**触发场景**

- 页面首次加载尚未返回时，用户上传文件并成功；
- 上传成功后触发第二次列表请求；
- 首次响应晚于第二次返回，旧列表覆盖包含新导入技能的新列表；
- 最终 `loading` 由先完成者置为 false，界面提前结束 loading。

**修复建议**

同 H2 使用 `listSeq` 或 AbortController；只有最新 seq 可以写 `skills` 和 `listError`，`loading` 用请求计数或 seq 控制：

```ts
let listSeq = 0;

async function fetchSkills(): Promise<void> {
  const seq = ++listSeq;
  loading.value = true;
  // ...
  if (seq !== listSeq) return;
  skills.value = [...data.skills].sort(...);
}
```

上传成功后的刷新失败也应单独提示“导入成功但列表刷新失败”，不要只留下成功 toast 和一条列表错误条。

---

### M3：复制全文存在重复点击、切页后状态串台和隐藏 textarea 泄漏

**涉及代码**

`Skill.vue:303-328` 没有复制请求序号，也没有 `copying` 互斥；`copyViaTextarea` 的 `removeChild` 不在 `finally` 中。

**触发场景与影响**

- 双击复制按钮会并发两次 `writeText`，两个结果/两个 2 秒计时器互相覆盖；
- 在 A 的复制 Promise 未完成时返回并打开 B，A 完成后把 B 的按钮显示成“已复制”；
- `document.execCommand` 抛异常时隐藏 textarea 不会移除，反复失败会积累 DOM 节点；
- 组件卸载后 `copyTimer` 仍会写已卸载组件的 ref；
- 复制失败没有 `aria-live`，屏幕阅读器通常不会主动播报按钮文字变化。

**修复建议**

```ts
let copySeq = 0;

async function copySkillContent(): Promise<void> {
  if (copyStatus.value === 'copying') return;
  const seq = ++copySeq;
  const detailId = store.currentDetail?.id;
  const text = store.currentDetail?.content ?? '';
  // ...
  if (seq !== copySeq || store.currentDetail?.id !== detailId) return;
  copyStatus.value = copied ? 'copied' : 'failed';
}
```

`copyViaTextarea`：

```ts
const area = document.createElement('textarea');
try {
  // append/select/execCommand
} finally {
  area.remove();
}
```

组件卸载：

```ts
onBeforeUnmount(() => {
  copySeq++;
  if (copyTimer) clearTimeout(copyTimer);
});
```

复制结果增加：

```vue
<span role="status" aria-live="polite" class="sr-only">
  {{ copyStatus === 'copied' ? '已复制全文' : copyStatus === 'failed' ? '复制失败' : '' }}
</span>
```

空正文复制失败也应启动一次重置计时，不要永久停留在“复制失败”。

---

### M4：共享样式改动扩大了回归面，但验证只覆盖技能页

**涉及代码**

- `StateBlock.vue:91,112` 把全站共享组件的正文/标题颜色改为 `--text-soft` / `--text-bright`；
- `MobileShell.vue:203-217` 的 `.mobile-root.theme-light .mobile-feature` 会作用于**所有功能入口视图**，不只 Skill；
- `--border-glass` 被设置为完整边框声明 `1px solid var(--m-border)`，代码库中另有组件把该变量当颜色使用。

`StateBlock` 在 16 个文件中被引用，包括 `Graph.vue`、`Progress.vue`、`Ingest.vue`、`Users.vue`、`Browse.vue` 等。当前只验证了 Skill 页的 8 主题矩阵；如果某个页面在浅色卡片上使用 `--text-bright`，或某个功能页依赖原来的深色玻璃面，可能出现未发现的回退。

> 复验状态见第八节：MobileShell 已收敛为 `.mobile-feature--skill`；`StateBlock` 已补 125 项跨页/共享组件回归。运行时空/错态截图仍未逐页补拍。

**建议**

1. 若本次目标只是 Skill：把 MobileShell 的玻璃面收敛加一个页面级类名（例如 `mobile-feature--skill`），不要默认改所有功能页；或者至少为 Cleanup、DataClean、Health 各补一组 light/glass 截图。
2. 对 `StateBlock` 的全局 token 变更，至少跑 `Graph`、`Progress`、`Ingest`、`Users` 的空/错态浅色主题截图；否则把改动收敛为 `tone` prop 或页面级变量。
3. `--border-glass` 保持全站唯一语义：要么始终是完整 `border` 声明，要么拆成 `--border-glass-color`；不要把完整声明传给 `border-color`/`border-left` 的“颜色”位置。

---

### M5：详情/列表错误条仍可能显示原始英文错误

**涉及代码**

`Skill.vue:519-520` 直接渲染 `store.listError || store.error`；而 `uploadSkill` 的 catch 仍写入原始 `e.message`（M1）。因此上传网络失败时会同时出现中文 toast 和英文错误条，或错误条把“Failed to fetch”原样暴露。

**建议**

- store 的所有操作统一使用 `requestErrorText` 写 `error`；
- 错误条展示前统一走 `apiErrorMessage` 或预先构造的用户文案；
- 不要只修 `listError`，操作型 `error` 也要统一。

---

## 四、低风险与规范性问题

### L1：TOC 解析对未闭合 frontmatter、HTML 注释、Setext 标题不稳健

`buildContentOutline` 只判断第一行 `---`，然后一直 `inFrontmatter=true` 直到下一个 `---`。如果 SKILL.md 的 frontmatter 缺少闭合行，后面的所有标题都会被吞掉，目录为空；HTML 注释中的 `#` 也可能被误识别。当前真实样本通过，但这是输入边界问题。

建议：

```ts
function findFrontmatterEnd(lines: string[]): number {
  if (lines[0]?.trim() !== '---') return -1;
  for (let i = 1; i < Math.min(lines.length, 40); i++) {
    if (lines[i].trim() === '---') return i;
  }
  return -1; // 不闭合就不按 frontmatter 处理
}
```

同时增加 `<!-- ... -->` 状态，或改用成熟的 Markdown parser 提取 heading；如果要支持 Setext 标题，再补 `===`/`---` 下划线规则和测试。

### L2：移动端没有使用 `StateBlock` 的 `variant="mobile"`

`Skill.vue` 的四个 `StateBlock` 都没有传 `variant`，所以移动端仍使用桌面 padding/字号；如果设计要求移动状态块走 `--m-text` / `--m-text-2` 皮肤，应显式传 `variant="mobile"`。注意一旦传了，`.state-block.is-mobile .state-title` 会覆盖错误态的 `--danger-readable` 红色，需要另行调整错误态优先级。

### L3：可点击的 `.skill-main` 不是键盘可操作元素

`Skill.vue:568` 的 `<div class="skill-main" @click="viewDetail(skill)">` 没有 `role`、`tabindex` 或键盘处理。侧边“查看”按钮提供了替代路径，但主标题区域本身对键盘用户不可达。可改为：

```vue
<div
  class="skill-main"
  role="button"
  tabindex="0"
  @click="viewDetail(skill)"
  @keydown.enter.prevent="viewDetail(skill)"
  @keydown.space.prevent="viewDetail(skill)"
>
```

### L4：`formatDate` 的 try/catch 基本无效

`new Date(iso)` 对非法字符串返回 Invalid Date，不会抛异常；当前 catch 不会触发，页面可能显示 `Invalid Date`。应显式检查：

```ts
const d = new Date(iso);
if (Number.isNaN(d.getTime())) return iso;
```

### L5：定时器、复制失败态和 textarea 清理不完整

`copyTimer` 无 `onBeforeUnmount` 清理；空正文路径直接设置 `failed` 后不重置；`copyViaTextarea` 的移除不在 `finally`。这些是低概率资源/状态问题，已在 M3 给出修正。

### L6：测试覆盖仍偏向“源码字符串”而非真实渲染

- `state-block.test.ts` 只检查源文件是否包含 token 字符串，无法发现 `opacity` 造成的实际对比度问题；
- `skill-ui-resilience.test.ts` 的复制测试使用立即 resolve 的 mock，没有覆盖 2.5 秒超时、`execCommand` 兜底、重复点击；
- `skill-enabled-ui.test.ts` 注释写“整行降透明度”，实际测试只断言 `is-disabled` class，未验证真实透明度；
- `contrast-sweep-mobile.test.ts` 的静态 CSS 审计不包含 `Skill.vue` / `StateBlock.vue`；
- 52/53/54 矩阵脚本都没有把祖先 opacity 合成进对比度。

建议至少补：禁用态实际渲染对比度、详情 A/B 乱序、连续 PATCH、上传网络失败/超时、复制超时/重复点击、未闭合 frontmatter 和代码围栏内标题。

### L7：构建产物修复不应反向提交

`release/harness/package.json` 的临时补建解决了 `tsx` 找不到 `Harness` 的问题，但 `release` 是构建输出；清理/重建后会再次丢失。应在 `copy-dist`/harness 打包脚本，或 `wiki-harness` 的构建产物模板中固定 `{"type":"module"}`，不要把 `release` 目录当源码修复提交。

---

## 五、逐文件审查摘要

| 文件 | 做得好的部分 | 主要问题 |
|---|---|---|
| `Skill.vue` | 详情 loading/error 分离；TOC 转义安全；复制全文/反馈；同名 ID 隐藏；375/320 触控和密度修复；移动 StateBlock variant 已接入 | 禁用态组透明度（H1）；详情请求竞态（H2）；开关竞态（H3）；复制竞态（M3）；点击主区域键盘不可达（L3）；TOC 边界（L1） |
| `StateBlock.vue` | 浅色主题空态 token 可读性修复方向正确；移动 `is-mobile` 有独立皮肤 | 改动全局共享组件但只验证 Skill；`Skill.vue` 没使用 mobile variant；错误态移动覆盖有优先级风险 |
| `stores/skill.ts` | 10 秒超时、超时/网络错误中文化、非乐观更新、错误分层 | 上传无超时且 raw error（M1）；列表/详情无请求序号（H2/M2）；开关无互斥（H3）；上传成功但列表刷新失败被吞 |
| `MobileShell.vue` | 移动浅色壳的玻璃面变量收敛，product/creative 危险色处理方向正确 | 选择器作用于所有功能页（M4）；`--border-glass` 完整声明语义需防误用；缺少其他功能页回归 |
| `state-block.test.ts` 等测试 | 64/64 通过，覆盖主路径、并发、边界与移动 variant | 运行时空/错态逐页截图仍未补拍；52/53/54 已于第十一轮重拍 |
| 52/53/54 矩阵脚本 | 真实页面 + 真实 store 数据，逐主题截图，思路可靠 | 对比度计算只取 computed color；忽略 opacity，导致禁用态系统性误报 |
| 第九轮报告 | 结构完整、证据路径清晰、修复记录可追踪 | 9.4/10 与 48/48、6/6 的禁用态结论不成立；应先修正再作为验收依据 |

---

## 六、建议的修复顺序（按优先级）

### 高（合并前必须处理）

1. **H1** 去掉 `.skill-main` 组透明度，改用禁用态可读 token；重跑 1440/375/54 禁用态实际像素对比度，并修正报告中的 48/48、6/6 口径。
2. **H2** 详情请求加 seq/AbortController；覆盖 A→B 快速切换、返回后重试、旧错误覆盖新内容。
3. **H3** 开关按 id 互斥或串行化；覆盖连续点击和乱序响应。
4. **M1** 上传加 60 秒级超时/取消与 `requestErrorText`；补离线、后端挂起、10MB 文件用例。

### 中（合并前建议处理）

5. **M2** 列表请求加 seq/AbortController，处理首屏与上传后刷新交叉。
6. **M3** 复制加互斥/seq/卸载清理/textarea finally/aria-live。
7. **M4** 收敛 MobileShell/StateBlock 改动范围，或补其他页面回归矩阵。
8. **M5** 统一错误条文案，禁止原始英文错误进入 UI。
9. **L6** 补实际渲染和并发测试，修正主题矩阵算法。

### 低（可排到后续迭代）

10. **L1** 修 TOC frontmatter/HTML 注释/Setext 边界。
11. **L2** 明确移动端 StateBlock variant 设计。
12. **L3** 给 `.skill-main` 增加键盘语义。
13. **L4** 修 `formatDate` 非法日期。
14. **L7** 把 harness 构建修复落到构建脚本，不提交 release 产物。

---

## 七、结论

本次代码改动在主流程、错误恢复、移动布局、长正文目录和复制体验上完成了大量有效工作，工程门禁和构建状态也正常；但当前版本存在一个被验证方法掩盖的**可访问性回归**（禁用行实际对比度）和两类**请求竞态**（详情、开关）。因此：

- **不建议按 9.4/10 或 48/48 直接合并**；
- 修复 H1/H2/H3/M1 后，预计可回到 8.8–9.2 区间；
- 原报告中的“禁用名称/元信息/徽标均 AA”必须重算，不能继续作为验收证据。

---

## 八、修复复验（第十轮，2026-11-24）

已按第六节的顺序完成本轮修复：

| 项 | 落地内容 | 复验 |
| --- | --- | --- |
| H1 | 删除 `.skill-item.is-disabled .skill-main` 的 `opacity: 0.6`，仅保留 `.skill-icon` 弱化；文本恢复独立着色 | 1440/375 禁用态名称/元信息/徽标全部 AA，最低 5.22:1 |
| H2 | 视图 `detailSeq` + store `detailRequestSeq`；`backToList` / `clearDetail` / 删除详情作废在途请求 | 新增 A/B 详情竞态用例通过 |
| H3 | `pendingEnabled` Set；切换期间 `:disabled`，重复 `change` 丢弃 | 连续 change 只发一次 PATCH |
| M1 | 上传 60 秒超时、中文网络错误、视图 + store 双 `uploading` 互斥；刷新失败提示“已导入但列表刷新失败” | 上传网络失败用例通过 |
| M2 | 列表 `listRequestSeq`；启停/删除成功后作废在途列表快照并收起 loading | 旧列表晚到不覆盖新状态、loading 不卡死 |
| M3 | 复制 `copySeq`、互斥、详情 id 校验、卸载清理、textarea `finally` 移除、`aria-live` | 切页/空正文/失败态不再串状态 |
| M4 | `MobileShell` 选择器收敛为 `.mobile-feature--skill`，不再影响 Cleanup/DataClean/Health | Skill 之外功能页样式未变 |
| M5 | 错误条走 `operationErrorText`；`apiError.ts` 网络正则扩到 `Load failed` 等 | 已有列表刷新失败显示中文状态文案 |
| L1 | TOC 解析抽到 `utils/skillMarkdown.ts`；覆盖未闭合 frontmatter、围栏、HTML 注释、Setext、CRLF、XSS 转义 | 8 个单测通过 |
| L3/L4/L7 | `.skill-main` 增加 `role=button`、`tabindex=0`、Enter/Space 与 focus ring；`formatDate` 校验非法日期；`copy-dist.mjs` 构建时补写 `release/harness/package.json` | CDP 真机 Enter/Space 均进入详情视图；源码契约与构建脚本修复生效 |
| L2 | `Skill.vue` 引入 `useIsMobile`，6 个 `StateBlock` 全部传 `stateBlockVariant`；`StateBlock.vue` 增加移动错误态高特异性 `--m-danger` 覆盖；`MobileShell.vue` 把 `.mobile-root .mobile-feature--skill` 的桌面玻璃面/文本 token 收敛到 `--m-*`；移动错误态重试按钮内联 `--m-surface/--m-primary` 覆盖主题 `!important` | 新增 2 项测试，`state-block` 13/13、`mobile-feature-entries` 11/11；真实 Chrome：glass 空态标题 13.23、描述 9.20、错误标题 5.74、重试 5.59、禁用名称 11.06、元信息 7.69、徽标 10.00；6/6 AA，最低 5.59 |

复验证据：

- **测试**：`skill-markdown` 8、`skill-request-races` 4、`skill-disabled-a11y` 3、`skill-ui-resilience` 12、`skill-enabled-ui` 5、`state-block` 13、`mobile-feature-entries` 11、`contrast-sweep-mobile` 8，合计 **64/64 通过**。
- **类型检查**：`vue-tsc --noEmit` exit 0；`vue-tsc -p tsconfig.test.json --noEmit` exit 0。
- **主题矩阵**：1440 24 组合 + 375 24 组合重跑，**48/48**，最低 **5.16:1**（375 `dark` 错误态标题；1440 最低 5.22:1）；移动原生 light/glass **6/6**，最低 **5.59:1**。第十一轮重跑先发现 glass 下 L2 的“白卡白字”和“深卡深字”，修复卡面/文本 token 与主题按钮 `!important` 覆盖后复跑通过。
- **证据文件**：`52-theme-states-1440.json`、`53-theme-states-375.json`、`54-mobile-themes-375.json`，以及修复后的 `52/53/54` PNG。
- **构建**：最终 `vite build` exit 0，**2m17s**、3788 模块，输出 `release/spa/public`；仅有既有 Element Plus 动态导入与 chunk size 告警，无类型/编译错误。`vue-tsc --noEmit` 与 `vue-tsc -p tsconfig.test.json --noEmit` 均 exit 0。

仍保留的风险与未决项：

1. `StateBlock.vue` 的 `--text-soft` / `--text-bright` 回退仍是全局共享组件改动，影响 16 个引用页面。已补已有对比度用例的跨页回归：`state-block` 13、`contrast-sweep-cleanup` 11、`contrast-sweep-config` 16、`contrast-sweep-dashboard-users` 12、`contrast-sweep-tunnel-ingest` 12、`contrast-sweep-mobile` 8、`contrast-sweep-index` 53，合计 **125/125 本轮通过**。完整 `contrast-sweep-browse-graph-progress` / `contrast-sweep-dataclean-health` 在干净提交 HEAD 的独立临时工作树中 **29/29 通过**；当前工作区因他人未提交 `Progress.vue` +1、`Graph.vue` +14 显示 27/29，不属于本次提交。`DataClean.vue` 原有 3 处漏登已补齐并通过 **14/14**。运行时空/错态截图仍未逐页补拍。
2. `Skill.vue` 的 StateBlock 移动 variant 已补齐（6 处全部接入），并在 `StateBlock.vue` 增加移动错误态高特异性覆盖；第十一轮 54 重跑发现 glass 主题卡面/文字错配（空态 1.09/1.56、错误标题 2.50；卡面转深后禁用文本 1.30–1.87），已通过 `.mobile-root .mobile-feature--skill` token 收敛与重试按钮内联覆盖修复，6/6 复跑通过。补丁前 `Skill.vue` 曾因编辑 I/O 错误被截为 0 字节，已按 HEAD 基线重放 90 次 Edit 记录恢复（89 成功、0 失败，最终 1,706 行 / 45,335 字节），恢复后源码/测试 tsc 均 exit 0、专项 64/64；本轮最终 build exit 0（2m17s）。
3. `.skill-main` 的 Enter 已用 CDP 键盘事件在真实详情页验证；Space 已用 CDP 验证能进入 `skill-page is-detail`，但当时 API/Vite 已停服，详情内容显示错误态，真实内容加载仍由上一轮 Enter 证据覆盖。
4. 本次源码、测试和两份报告已提交为 `336e245`；工作区仍有其他人修改的 `Graph.vue`、`Progress.vue`、`Ingest.vue`，不应混入本次提交。

**复评结论：9.2 / 10。** 原审查发现的 P0/P1 级竞态与禁用态可访问性回归已修复，L2 移动 StateBlock variant 及 glass 卡面/文字回归已关闭；主流程、错误恢复、主题矩阵、125 项跨页/共享组件回归和专项 64/64 测试可作为合并评审依据。本次改动已从他人工作区变更中拆出并提交 `336e245`；合入前仍建议补拍运行时空/错态逐页截图；最终生产构建已在本轮复跑（`vite build` exit 0）。
