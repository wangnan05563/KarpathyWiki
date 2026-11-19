<script setup lang="ts">
// 配置中心左侧分组导航（T02467 / PRD §10 C2+C3 / REQ-033+REQ-034）
// ------------------------------------------------------------------
// 替掉原来「11 个 tab 单行平铺」的两条硬伤：
//   C2 溢出被截断（实测最后一项只显示「Prom」）→ 竖排分组导航，11 项全可见、无需横向滚动；
//   C3 无权限 tab 靠 v-if 直接消失，非管理员「刚才那个 tab 怎么没了」无从解释
//      → 锁定项保留、置灰 + 「仅管理员」标注，点击发出 locked 事件由页面给说明。
// 组件只做渲染与选择，分组/锁定判定全在 utils/configTabs.ts（可单测）。
import type { ConfigNavGroup, ConfigTabMeta } from '../utils/configTabs';

const props = defineProps<{
  modelValue: string;
  groups: ConfigNavGroup[];
  /** T02918：有未保存改动的页签名。只读标记——本组件不落盘、不发请求。 */
  dirtyTabs?: string[];
}>();

const emit = defineEmits<{
  (e: 'update:modelValue', name: string): void;
  (e: 'select', name: string): void;
  (e: 'locked', tab: ConfigTabMeta & { locked: boolean }): void;
}>();

function pick(item: ConfigTabMeta & { locked: boolean }): void {
  if (item.locked) {
    emit('locked', item);
    return;
  }
  if (item.name !== props.modelValue) emit('select', item.name);
  emit('update:modelValue', item.name);
}

function isDirtyTab(name: string): boolean {
  return (props.dirtyTabs ?? []).includes(name);
}

function tabTip(item: ConfigTabMeta & { locked: boolean }): string {
  const base = item.locked ? `${item.label} - 仅管理员可修改` : `${item.label} - ${item.desc}`;
  return isDirtyTab(item.name) ? `${base} - 有未保存改动` : base;
}
</script>

<template>
  <nav class="config-nav" aria-label="配置分组">
    <section v-for="group in groups" :key="group.key" class="nav-group">
      <h3 class="nav-group-title">{{ group.label }}</h3>
      <p class="nav-group-desc">{{ group.desc }}</p>
      <ul class="nav-list" role="tablist" aria-orientation="vertical">
        <li v-for="item in group.items" :key="item.name">
          <button
            type="button"
            class="nav-item"
            :class="{ 'is-active': item.name === modelValue, 'is-locked': item.locked }"
            role="tab"
            :aria-selected="item.name === modelValue"
            :aria-disabled="item.locked ? true : undefined"
            :data-tip="tabTip(item)"
            @click="pick(item)"
          >
            <span class="nav-label">{{ item.label }}</span>
            <!-- T02918：只读标记。看到圆点 ≠ 已保存，也不触发任何写盘。 -->
            <span
              v-if="isDirtyTab(item.name)"
              class="nav-dirty"
              role="img"
              :aria-label="`${item.label}：有未保存改动`"
              data-testid="nav-dirty"
            ></span>
            <span v-if="item.locked" class="nav-lock">仅管理员</span>
          </button>
        </li>
      </ul>
    </section>
  </nav>
</template>

<style scoped>
.config-nav {
  /* 176px 时「SCHEMA 规范 + 仅管理员」会把页签名挤成两行；190px 仍只占内容区 ~2%，
     换来非管理员导航 12 项全部单行。 */
  width: 190px;
  flex: 0 0 190px;
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding-right: 12px;
}
.nav-group-title {
  margin: 0 0 2px;
  font-size: 11px;
  letter-spacing: 0.08em;
  color: var(--text-muted, #6b7280);
  text-transform: uppercase;
}
.nav-group-desc {
  margin: 0 0 6px;
  font-size: 11px;
  line-height: 1.5;
  color: var(--text-dim);
}
.nav-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.nav-item {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 6px 10px;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: var(--text-base);
  font-size: 13px;
  text-align: left;
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease;
}
.nav-item:hover {
  background: rgba(21, 84, 209, 0.06);
}
.nav-item.is-active {
  /* T04509：青 tint 面上的字面蓝 #1554d1 在深底主题只剩 2.23 → 走青徽章面配对 */
  background: var(--on-badge-cyan-bg);
  border-color: rgba(21, 84, 209, 0.28);
  color: var(--on-badge-cyan-fg);
  font-weight: 600;
}
.nav-item.is-locked {
  color: var(--text-dim);
  cursor: not-allowed;
}
.nav-item.is-locked:hover {
  background: rgba(154, 163, 175, 0.08);
}
.nav-lock {
  font-size: 10px;
  line-height: 14px;
  padding: 0 5px;
  border-radius: 999px;
  color: var(--on-badge-amber-fg);
  background: var(--on-badge-amber-bg);
  border: 1px solid rgba(217, 154, 24, 0.28);
  white-space: nowrap;
}
/* T02918：未保存标记——占位小圆点，与「仅管理员」并排不挤掉页签名 */
.nav-label {
  flex: 1;
  min-width: 0;
  white-space: nowrap;
}
.nav-dirty {
  flex: 0 0 auto;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #d99a18;
  box-shadow: 0 0 0 2px rgba(217, 154, 24, 0.18);
}
/* T02916：与 Config.vue 的 .config-layout 同档判定——901-1100 是侧栏壳，
   内容列已被主导航占掉 244px，二级导航再占一列会让表单比 ≤900 时更窄。 */
@media (max-width: 1100px) {
  .config-nav {
    width: auto;
    flex: none;
    flex-direction: row;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px 10px;
    padding-right: 0;
    padding-bottom: 2px;
  }
  /* 12 个页签不能各自竖着堆成 400px 高的「导航山」：
     组内页签改成同行排布，组标题作为轻量分隔，组说明交给 tooltip/页头承担。 */
  .nav-group {
    display: flex;
    flex-direction: row;
    align-items: center;
    flex-wrap: wrap;
    gap: 4px 8px;
  }
  .nav-group + .nav-group {
    padding-left: 10px;
    border-left: 1px solid var(--border-glass);
  }
  .nav-group-title {
    margin: 0;
    flex: none;
    text-transform: none;
    letter-spacing: 0.04em;
  }
  /* 「AI 服务」「系统」这两个组名与同名页签相邻，纯文字会读成重复项；
     加 // 前缀把组标题与页签区分开（与页内 section-desc 的语法一致）。 */
  .nav-group-title::before {
    content: '// ';
    opacity: 0.7;
  }
  .nav-group-desc {
    display: none;
  }
  .nav-list {
    flex-direction: row;
    flex-wrap: wrap;
    gap: 4px;
  }
  .nav-item {
    width: auto;
    padding: 5px 9px;
    font-size: 12px;
  }
  .nav-label {
    flex: none;
  }
}
</style>
