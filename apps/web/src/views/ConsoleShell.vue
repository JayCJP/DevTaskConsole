<script setup lang="ts">
/**
 * 控制台壳层视图。
 * 作为所有页面路由的父级，只创建一次：持有跨页共享状态（需求详情抽屉、提示条），
 * 通过 provide 下发给各子页面，因此切换路由不会丢失抽屉状态或停止全局轮询。
 */
import { computed } from 'vue'
import { useConsole } from '../composables/useConsole'
import { provideConsoleContext } from '../composables/useConsoleContext'
import RequirementDetailDrawer from '../components/RequirementDetailDrawer.vue'
import ActionToasts from '../components/ActionToasts.vue'

/** 创建唯一的控制台上下文并在整棵页面树中共享 */
const ctx = useConsole()
provideConsoleContext(ctx)

const {
  page,
  pageHeading,
  snapshotError,
  pageSnapshotAt,
  refreshCurrentPage,
  selectedRequirement,
  detailOpen,
  selectedBugs,
  selectedHarnessBugs,
  selectedQuestions,
  tapdAvailable,
  actionToastItems,
  cronNotices,
  dismissActionToast,
  dismissCronNotice,
} = ctx

/** 小熊 Agent 工作台采用铺满视口的三栏布局，隐藏通用大标题行避免挤压对话区高度 */
const isAgentPage = computed(() => page.value === 'agent')
</script>

<template>
  <section class="page-content" :class="{ 'page-content-agent': isAgentPage }">
    <div v-if="!isAgentPage" class="page-heading-row">
      <div>
        <h1>{{ pageHeading }}</h1>
      </div>
      <div class="heading-actions">
        <span v-if="pageSnapshotAt" class="freshness"
          >快照 {{ new Date(pageSnapshotAt).toLocaleTimeString() }}</span
        >
      </div>
    </div>

    <div v-if="snapshotError" class="notice notice-warning" role="status">
      <span class="notice-symbol">!</span>
      <div>
        <strong>数据暂不可用</strong>
        <p>{{ snapshotError }}</p>
        <p>此页只聚合展示上游系统状态，不会替代它们执行操作；修复上方原因后可重试。</p>
      </div>
      <el-button text @click="refreshCurrentPage()">重试</el-button>
    </div>

    <!-- 各页面内容由独立视图渲染 -->
    <RouterView />
  </section>

  <!-- 跨页共享：需求详情抽屉（切页不丢失） -->
  <RequirementDetailDrawer
    v-model="detailOpen"
    :requirement="selectedRequirement"
    :bugs="selectedBugs"
    :harness-bugs="selectedHarnessBugs"
    :questions="selectedQuestions"
    :tapd-available="tapdAvailable"
  />

  <!-- 短时提示条：不打断流程，超时自动消失 -->
  <ActionToasts
    :action-toast-items="actionToastItems"
    :cron-notices="cronNotices"
    @dismiss-action-toast="dismissActionToast($event)"
    @dismiss-cron-notice="dismissCronNotice($event)"
  />
</template>
