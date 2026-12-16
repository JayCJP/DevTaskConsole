<script setup lang="ts">
/**
 * instances 页面视图。
 * 从 ConsolePage.vue 拆分而来，共享状态由 ConsoleShell 通过 provide 下发。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { InputInstance } from 'element-plus'
import { ArrowDown, Check, CopyDocument } from '@element-plus/icons-vue'
import { BubbleList, Thinking } from 'vue-element-plus-x'
import { useConsoleContext } from '../composables/useConsoleContext'
import {
  buildJobThinkingLabel,
  isJobOutputActive,
  isJobOutputTerminal,
  mapJobOutputToBubbleItems,
} from '../utils/job-output-elx'
import { renderMarkdown } from '../utils/markdown'
import InstanceStoryCard from '../components/InstanceStoryCard.vue'
import JobDetailPanel from '../components/JobDetailPanel.vue'
const {
  loadInstances,
  jobs,
  emptyWorkspaceGuides,
  jobStateLabel,
  storyServiceError,
  currentStory,
  currentServiceLabel,
  currentPortLabel,
  serviceErrorOf,
  selectedJob,
  currentJobLabel,
  currentJobSession,
  jobPrefsError,
  jobMessages,
  jobVisibleFrom,
  JOB_MESSAGE_PAGE_SIZE,
  loadOlderMessages,
  storyTargetWorkspace,
  storyDraft,
  storyTapdBinding,
  storyCreateError,
  jobError,
  activeServiceEvents,
  hasServiceFailure,
  dismissServiceEvent,
  jobStateFilter,
  instanceGroups,
  selectEmptyWorkspace,
  storyServices,
  jobsByStory,
  isMainSessionSelected,
  hasSelectedJob,
  focusStory,
  isJobSelected,
  openJob,
  jobDotClass,
  snapshotLoaded,
  currentServiceDot,
  currentServiceClass,
  currentServiceUrl,
  currentService,
  startingStoryService,
  startStoryService,
  prepareJob,
  loadResumableSessions,
  clearResumableSessions,
  stopStoryService,
  removeStoryService,
  selectedStoryId,
  currentServiceRunning,
  jobName,
  jobPrompt,
  onPromptFileChange,
  imageUploading,
  jobActionLoading,
  createJob,
  selectedResumableSession,
  resumableLoading,
  resumableSessionOptions,
  resumeSession,
  currentJobClass,
  controlJob,
  renameDraft,
  renameJob,
  jobDetail,
  jobDetailLoading,
  jobDetailError,
  selectedJobPinned,
  jobPinSaving,
  toggleSelectedJobPin,
  useSuggestedReply,
  jobReply,
  onReplyFileChange,
  replyToJob,
  selectedEmptyGroupKey,
  cancelStoryCreate,
  storyCreating,
  submitStoryCreate,
} = useConsoleContext()

type BubbleListExposed = {
  scrollToBottom: (smooth?: boolean) => void
}

/** 实时输出气泡列表组件实例，用于切换实例或首屏流加载后滚到底部 */
const outputBubbleListRef = ref<BubbleListExposed | null>(null)

/** 已复制的消息键，用于展示短暂的复制成功反馈 */
const copiedMsgKey = ref('')
let copyResetTimer: ReturnType<typeof setTimeout> | undefined

onBeforeUnmount(() => {
  if (copyResetTimer !== undefined) clearTimeout(copyResetTimer)
})

/** 打开实例页即加载本页数据 */
onMounted(() => {
  void loadInstances()
})

/** 当前可见消息：对全量消息数组按游标做尾部切片，首屏只渲染最新一页 */
const parsedOutput = computed(() => jobMessages.value.slice(jobVisibleFrom.value))

/** 是否还有更早的消息可以加载（游标未回到开头） */
const hasOlderMessages = computed(() => jobVisibleFrom.value > 0)

/** 用户当前是否停留在最新一页（决定新消息到达时是否自动跟随） */
const isAtLatestPage = computed(
  () => jobVisibleFrom.value >= jobMessages.value.length - JOB_MESSAGE_PAGE_SIZE,
)

/** 回看历史时关闭自动滚动，避免新消息把视图强制拉到底部 */
const autoScrollEnabled = computed(() => isAtLatestPage.value)

/** 当前选中实例是否处于活跃执行/排队状态 */
const jobOutputActive = computed(() => isJobOutputActive(selectedJob.value, jobDetail.value))

/** 当前选中实例是否已处于终结态 */
const jobOutputTerminal = computed(() => isJobOutputTerminal(selectedJob.value, jobDetail.value))

/** Element-Plus-X `Thinking` 指示器展示文案 */
const jobThinkingLabel = computed(() =>
  buildJobThinkingLabel(selectedJob.value, jobDetail.value, jobMessages.value.length > 0),
)

/** 映射到 Element-Plus-X `BubbleList` 的双侧气泡消息列表 */
const jobBubbleItems = computed(() =>
  mapJobOutputToBubbleItems(parsedOutput.value, { isActive: jobOutputActive.value }),
)

/** BubbleList 顶部边界状态：无更早消息时展示「没有更多」，否则空闲可触发上滚加载 */
const topStatus = computed(() =>
  hasOlderMessages.value
    ? { type: 'idle' as const }
    : { type: 'no-more' as const, text: '没有更早的消息' },
)

/**
 * 复制单条对话正文到剪贴板，并在按钮上显示短暂成功状态。
 */
async function copyJobMessageText(key: string, text: string): Promise<void> {
  if (!text) return
  try {
    await navigator.clipboard?.writeText(text)
    copiedMsgKey.value = key
    if (copyResetTimer !== undefined) clearTimeout(copyResetTimer)
    copyResetTimer = setTimeout(() => {
      if (copiedMsgKey.value === key) copiedMsgKey.value = ''
    }, 1800)
  } catch {
    // 剪贴板不可用时静默忽略
  }
}

/**
 * 根据消息角色返回对应的样式类名。
 * @param role 消息角色（user / assistant）
 * @returns 角色对应的 class 字符串
 */
function jobOutputRoleClass(role: 'user' | 'assistant'): string {
  return role === 'user' ? 'is-user' : 'is-assistant'
}

/**
 * 根据消息角色返回角色显示名。
 * @param role 消息角色（user / assistant）
 * @returns 展示给用户的角色标签
 */
function jobOutputRoleLabel(role: 'user' | 'assistant'): string {
  return role === 'user' ? '你' : '助手'
}

/**
 * 把消息时间戳格式化为 HH:mm:ss；无时间戳时返回空串。
 * @param timestamp 毫秒时间戳，或 null
 * @returns 形如 "15:19:11" 的时间字符串，或空串
 */
function formatMessageTime(timestamp: number | null): string {
  if (timestamp === null) return ''
  return new Date(timestamp).toLocaleTimeString('zh-CN', { hour12: false })
}

/**
 * 把实时输出气泡列表滚动到底部。
 */
function scrollOutputToBottom(): void {
  outputBubbleListRef.value?.scrollToBottom(false)
}

/**
 * 回复输入框快捷键：⌘/Ctrl+Enter 发送，避免与默认换行冲突。
 * @param event 键盘事件，命中快捷键时阻止默认换行并触发发送
 */
async function handleReplyKeydown(event: KeyboardEvent): Promise<void> {
  if (!(event.metaKey || event.ctrlKey) || event.key !== 'Enter') return
  event.preventDefault()
  if (jobActionLoading.value) return
  try {
    await replyToJob()
  } catch {
    // 发送失败已由 replyToJob 内部写入 jobError 并提示，这里无需重复处理
  }
}

/** 标题是否处于重命名编辑态；默认只读，点击标题才进入编辑 */
const renaming = ref(false)

/** 进入编辑态时的输入框引用，用于自动聚焦 */
const renameInputRef = ref<InputInstance | null>(null)

/**
 * 进入重命名编辑态，并确保草稿与当前名称一致。
 */
async function startRename(): Promise<void> {
  if (!selectedJob.value) return
  renameDraft.value = selectedJob.value.name
  renaming.value = true
  await nextTick()
  renameInputRef.value?.focus()
}

/**
 * 取消重命名：草稿复原为当前名称并退出编辑态。
 */
function cancelRename(): void {
  renameDraft.value = selectedJob.value?.name ?? ''
  renaming.value = false
}

/**
 * 保存重命名：成功后退出编辑态，失败由 renameJob 写入 jobError。
 */
async function saveRename(): Promise<void> {
  try {
    await renameJob()
    // renameJob 失败时把原因写入 jobError（内部已 catch），此时保留编辑态让用户修正
    if (!jobError.value) renaming.value = false
  } catch {
    // 兜底：renameJob 内部异常时同样保留编辑态
  }
}

/**
 * 处理实例操作下拉菜单的指令。
 * @param command 菜单项指令：pin 切换置顶、stop 暂停、respawn 重启、delete 删除
 */
async function handleJobCommand(command: string): Promise<void> {
  try {
    if (command === 'pin') {
      await toggleSelectedJobPin()
    } else if (command === 'stop' || command === 'respawn' || command === 'delete') {
      await controlJob(command)
    }
  } catch {
    // 各操作内部已写入 jobError / jobPrefsError，这里仅兜底避免未捕获异常
  }
}

/**
 * 切换左侧实例时，右侧 job-output 是全新会话内容，复位编辑与复制态并滚到底部。
 */
watch(
  () => selectedJob.value?.id,
  async () => {
    renaming.value = false
    copiedMsgKey.value = ''
    await nextTick()
    scrollOutputToBottom()
  },
)

/**
 * 实时输出首次从空变成有消息时，BubbleList 刚挂载，主动滚到底部对齐最新输出；
 * 后续流式增量与用户上翻阅读由 BubbleList 内置 autoScroll 接管，避免打断向上翻看历史。
 */
watch(parsedOutput, async (messages, previous) => {
  if (previous.length === 0 && messages.length > 0) {
    await nextTick()
    scrollOutputToBottom()
  }
})

/**
 * 左侧切换实例（Story）时刷新「恢复已有会话」列表。
 * 原逻辑只在点「恢复会话」按钮时加载，导致切换后仍显示上一个实例的会话。
 * 这里监听当前 Story 变化：先清空旧列表避免串数据，再按该 Story 重新拉取（仅服务在运行时）。
 */
watch(
  () => currentStory.value?.storyId,
  async (storyId) => {
    // 先清掉上一个实例的会话，避免服务未运行时残留旧数据造成串数据
    clearResumableSessions()
    if (!storyId || !currentStory.value || !currentServiceRunning.value) return
    await loadResumableSessions(currentStory.value)
  },
)
</script>

<template>
  <div v-if="activeServiceEvents.length" class="service-event-bar" role="status">
    <div
      v-for="event in activeServiceEvents"
      :key="event.id"
      class="service-event"
      :class="{ 'is-error': event.level === 'error', 'is-warning': event.level === 'warning' }"
    >
      <span class="status-dot" :class="hasServiceFailure ? 'is-error' : 'is-active'" />
      <span
        ><strong>{{ event.storyId }}</strong> · {{ event.message }}</span
      >
      <small class="muted">{{ new Date(event.createdAt).toLocaleTimeString() }}</small>
      <el-button link size="small" @click="dismissServiceEvent(event.id)">关闭</el-button>
    </div>
  </div>
  <div class="split-layout">
    <section class="surface split-list">
      <div class="section-heading">
        <div>
          <h2>CodeBuddy 实例</h2>
          <p>主会话进入 Story 总览；定时 Job 子任务进入执行详情</p>
        </div>
        <span class="count-pill">{{ jobs.length }}</span>
      </div>
      <div class="instance-filter">
        <el-select v-model="jobStateFilter" size="small" aria-label="筛选 CodeBuddy 实例状态">
          <el-option label="全部" value="all" />
          <el-option label="运行中" value="running" />
          <el-option label="非运行中" value="other" />
        </el-select>
        <span class="muted">每 3 分钟自动刷新</span>
      </div>
      <div v-for="group in instanceGroups" :key="group.key" class="workspace-block">
        <div class="workspace-block-head">
          <div class="workspace-main">
            <strong>{{ group.name }}</strong><small
              ><code>{{ group.path }}</code></small
            >
          </div>
          <el-button
            v-if="!group.stories.length"
            class="workspace-create-story"
            type="primary"
            size="small"
            plain
            @click="selectEmptyWorkspace(group)"
            >新建 Story</el-button
          >
        </div>
        <article class="project-block">
          <div class="project-head">
            <strong>{{ group.project?.name ?? '未声明项目' }}</strong>
            <code v-if="group.project?.branch">{{ group.project?.branch }}</code>
            <small class="muted">{{ group.stories.length }} 个 Story</small>
          </div>
          <div v-if="!group.stories.length" class="project-empty">
            <span>{{ emptyWorkspaceGuides[group.key] }}</span>
          </div>
          <template v-for="requirement in group.stories" :key="requirement.storyId">
            <div class="story-group">
              <InstanceStoryCard
                :story-id="requirement.storyId"
                :title="requirement.title"
                :workspace-path="requirement.workspacePath"
                :service="storyServices[requirement.storyId]"
                :job-count="jobsByStory(requirement.storyId).length"
                :active="isMainSessionSelected(requirement.storyId)"
                :contains-active="hasSelectedJob(requirement.storyId)"
                :error="serviceErrorOf(requirement.storyId)"
                @focus="focusStory(requirement.storyId)"
              />
              <div
                v-if="jobsByStory(requirement.storyId).length"
                class="instance-job-list"
                :aria-label="`${requirement.title} 的定时 Job 子任务`"
              >
                <button
                  v-for="job in jobsByStory(requirement.storyId)"
                  :key="`${job.storyId}:${job.id}`"
                  class="simple-list-row instance-job-row"
                  :class="{ 'is-selected': isJobSelected(job) }"
                  type="button"
                  :aria-pressed="isJobSelected(job)"
                  :aria-label="`打开定时 Job 子任务：${job.name}`"
                  @click="openJob(job)"
                >
                  <span class="status-dot" :class="jobDotClass(job)" />
                  <span class="instance-job-text">
                    <strong>{{ job.name }}</strong>
                    <small>{{ job.id }}</small>
                  </span>
                  <code class="instance-job-state">{{ jobStateLabel(job) }}</code>
                </button>
              </div>
            </div>
          </template>
        </article>
      </div>
      <div v-if="!instanceGroups.length && !snapshotLoaded" class="empty-compact">
        正在加载数据…
      </div>
      <div v-else-if="!instanceGroups.length" class="empty-state">
        <strong>还没有工作区</strong>
        <p>先在「工作区」页新建工作区，项目下的 Story 才能启动实例。</p>
      </div>
      <p v-if="storyServiceError" class="mapping-error" role="alert">{{ storyServiceError }}</p>
    </section>
    <section class="surface instance-workspace" :class="{ 'is-job-selected': !!selectedJob }">
      <!-- 当前上下文：未选中 Job 时单独展示；选中 Job 时信息已并入会话概览卡 -->
      <div
        v-if="currentStory && !selectedJob"
        class="instance-context"
        aria-label="当前 Story 上下文"
      >
        <span
          class="status-dot"
          :class="currentServiceDot"
          :aria-label="`服务状态：${currentServiceLabel}`"
        />
        <div class="instance-context-main">
          <strong>{{ currentStory.title }}</strong>
          <small
            ><code>{{ currentStory.storyId }}</code> ·
            {{ currentStory.workspacePath || '未关联工作区' }}</small
          >
        </div>
        <span class="tag" :class="currentServiceClass">{{ currentServiceLabel }}</span>
        <code class="service-port">{{ currentPortLabel }}</code>
        <a
          v-if="currentServiceUrl"
          class="instance-open"
          :href="currentServiceUrl"
          target="_blank"
          rel="noreferrer"
          title="在新窗口打开该 Story 的 CodeBuddy 实例页面"
        >
          打开服务页 ↗
        </a>
      </div>
      <!-- 服务操作：未选中 Job 的各分支沿用独立工具条；选中 Job 时并入会话概览卡 -->
      <div v-if="currentStory && !selectedJob" class="instance-toolbar">
        <el-button
          v-if="currentService?.status !== 'running'"
          type="primary"
          :loading="startingStoryService === currentStory.storyId"
          @click="startStoryService(currentStory)"
        >
          启动 / 接管
        </el-button>
        <template v-else>
          <el-button type="primary" @click="prepareJob(currentStory, 'run')">需求开发</el-button>
          <el-button type="warning" plain @click="prepareJob(currentStory, 'fixbugs')"
            >Bug 修复</el-button
          >
          <el-button @click="loadResumableSessions(currentStory)">恢复会话</el-button>
          <el-button
            plain
            :loading="startingStoryService === currentStory.storyId"
            @click="stopStoryService(currentStory.storyId)"
          >
            停止服务
          </el-button>
        </template>
        <el-button
          type="danger"
          plain
          :disabled="currentService?.status !== 'stopped'"
          @click="removeStoryService(currentStory.storyId)"
        >
          删除映射
        </el-button>
      </div>
      <p
        v-if="currentStory && serviceErrorOf(currentStory.storyId)"
        class="mapping-error"
        role="alert"
      >
        {{ serviceErrorOf(currentStory.storyId) }}
      </p>
      <template v-if="selectedStoryId && !selectedJob">
        <h2>新建执行轮次</h2>
        <p class="muted">
          服务已按 Story 复用，这里创建的是该服务内的一个执行轮次（独立
          Job/session），不会再启动一台服务。
        </p>
        <p v-if="!currentServiceRunning" class="muted">
          该 Story 的服务尚未运行，请先点上方「启动 / 接管」，再创建轮次。
        </p>
        <div class="instance-form">
          <label class="instance-field">
            <span>实例名称</span>
            <el-input v-model="jobName" placeholder="例如：需求开发 · 第 1 轮" />
          </label>
          <label class="instance-field">
            <span>提示词</span>
            <el-input
              v-model="jobPrompt"
              type="textarea"
              :rows="5"
              placeholder="发送给 CodeBuddy 的提示词"
            />
          </label>
          <div class="instance-upload">
            <el-upload :auto-upload="false" :show-file-list="false" :on-change="onPromptFileChange">
              <el-button size="small" :loading="imageUploading">上传文件并插入提示词</el-button>
            </el-upload>
            <span class="muted">文件写入 Story 项目的 .docs/&lt;storyId&gt;/ 目录</span>
          </div>
          <div class="instance-form-actions">
            <el-button
              type="primary"
              :loading="jobActionLoading"
              :disabled="!jobPrompt.trim() || !jobName.trim() || !currentServiceRunning"
              @click="createJob"
              >创建轮次</el-button
            >
          </div>
        </div>
        <div class="instance-resume">
          <h3>恢复已有会话</h3>
          <p class="muted">继续该 Story 的历史会话，而不是新开一轮。</p>
          <div class="job-rename">
            <el-select
              v-model="selectedResumableSession"
              :loading="resumableLoading"
              placeholder="选择可恢复会话"
            >
              <el-option
                v-for="session in resumableSessionOptions"
                :key="session.sessionId"
                :label="session.label"
                :value="session.sessionId"
                :title="session.summary"
              /> </el-select
            ><el-button
              :loading="jobActionLoading"
              :disabled="!selectedResumableSession || !currentServiceRunning"
              @click="resumeSession"
              >恢复</el-button
            >
          </div>
        </div>
      </template>
      <template v-else-if="selectedJob">
        <!-- 会话概览卡：Story 上下文、服务操作与当前 Job 信息合并为一张卡，减少纵向占用 -->
        <div class="session-overview" aria-label="当前会话概览">
          <div class="session-overview-head">
            <h2 class="session-overview-title">
              <template v-if="renaming">
                <el-input
                  ref="renameInputRef"
                  v-model="renameDraft"
                  size="small"
                  class="session-overview-rename-input"
                  placeholder="实例名称"
                  @keydown.enter="saveRename"
                  @keydown.esc="cancelRename"
                />
                <el-button size="small" :loading="jobActionLoading" @click="saveRename"
                  >保存</el-button
                >
                <el-button size="small" text @click="cancelRename">取消</el-button>
              </template>
              <button
                v-else
                type="button"
                class="session-overview-title-btn"
                :title="selectedJob.name"
                @click="startRename"
              >
                {{ selectedJob.name }}
              </button>
            </h2>
            <!-- 操作收敛到一个下拉菜单，避免标题行按钮过多 -->
            <el-dropdown class="job-actions" trigger="click" @command="handleJobCommand">
              <el-button size="small" text aria-label="实例操作">···</el-button>
              <template #dropdown>
                <el-dropdown-menu>
                  <el-dropdown-item command="pin" :disabled="jobPinSaving">
                    {{ selectedJobPinned ? '取消置顶' : '置顶' }}
                  </el-dropdown-item>
                  <el-dropdown-item command="stop" :disabled="jobActionLoading"
                    >暂停</el-dropdown-item
                  >
                  <el-dropdown-item command="respawn" :disabled="jobActionLoading"
                    >重启</el-dropdown-item
                  >
                  <el-dropdown-item command="delete" :disabled="jobActionLoading" divided>
                    删除
                  </el-dropdown-item>
                </el-dropdown-menu>
              </template>
            </el-dropdown>
          </div>
          <div class="session-overview-info-row">
            <div class="session-overview-meta">
              <span
                class="status-dot"
                :class="currentServiceDot"
                :aria-label="`服务状态：${currentServiceLabel}`"
              />
              <strong
                :title="
                  currentStory
                    ? `${currentStory.storyId} · ${currentStory.workspacePath || '未关联工作区'}`
                    : undefined
                "
                >{{ currentStory?.title }}</strong
              >
              <code class="service-port">{{ currentPortLabel }}</code>
              <a
                v-if="currentServiceUrl"
                class="instance-open"
                :href="currentServiceUrl"
                target="_blank"
                rel="noreferrer"
                title="在新窗口打开该 Story 的 CodeBuddy 实例页面"
              >
                打开服务页 ↗
              </a>
            </div>
            <div class="session-overview-state">
              <span class="tag" :class="currentJobClass">{{ currentJobLabel }}</span>
              <code v-if="currentJobSession" :title="`Job ${selectedJob.id}`">{{
                currentJobSession
              }}</code>
            </div>
          </div>
          <!-- 实例详情压缩为单行条目，占用原服务操作按钮区的位置 -->
          <JobDetailPanel
            compact
            :detail="jobDetail"
            :loading="jobDetailLoading"
            :error="jobDetailError"
            :pinned="selectedJobPinned"
            :pin-saving="jobPinSaving"
            @toggle-pin="toggleSelectedJobPin"
            @use-suggestion="useSuggestedReply"
          />
        </div>
        <p v-if="jobPrefsError" class="mapping-error" role="alert">{{ jobPrefsError }}</p>
        <div class="job-output" aria-label="实例实时输出">
          <div v-if="!parsedOutput.length" class="job-output-empty">
            <Thinking
              v-if="jobOutputActive"
              status="thinking"
              :disabled="true"
              :model-value="false"
              button-width="fit-content"
              max-width="100%"
              class="job-output-thinking"
            >
              <template #label>
                <span>{{ jobThinkingLabel }}</span>
              </template>
            </Thinking>
            <Thinking
              v-else-if="selectedJob?.state === 'failed'"
              status="error"
              :disabled="true"
              :model-value="false"
              button-width="fit-content"
              max-width="100%"
              class="job-output-thinking"
            >
              <template #label>
                <span>实例执行异常，暂无输出</span>
              </template>
            </Thinking>
            <p v-else class="job-output-empty-text">
              {{ jobOutputTerminal ? '实例已结束，暂无对话输出' : '等待实时输出…' }}
            </p>
          </div>
          <div v-else class="job-output-scroll-wrap">
            <div v-if="hasOlderMessages" class="job-output-load-older">
              <button type="button" class="job-output-load-older-btn" @click="loadOlderMessages">
                加载更早消息
              </button>
            </div>
            <BubbleList
              ref="outputBubbleListRef"
              class="job-output-bubble-list"
              :list="jobBubbleItems"
              :auto-scroll="autoScrollEnabled"
              :show-back-button="true"
              :back-button-threshold="64"
              :back-button-position="{ right: '14px', bottom: '12px' }"
              :load-more-top-threshold="40"
              :top-status="topStatus"
              max-height="100%"
              @load-more-top="loadOlderMessages"
            >
              <template #avatar="{ item }">
                <span
                  class="job-output-avatar"
                  :class="item.message ? jobOutputRoleClass(item.message.role) : 'is-assistant'"
                  aria-hidden="true"
                >
                  {{ item.message?.role === 'user' ? '你' : '助' }}
                </span>
              </template>

              <template #header="{ item }">
                <div
                  v-if="item.message"
                  class="job-output-msg-head"
                  :class="jobOutputRoleClass(item.message.role)"
                >
                  <span class="job-output-role">{{ jobOutputRoleLabel(item.message.role) }}</span>
                  <span v-if="item.message.summary" class="job-output-summary">{{
                    item.message.summary
                  }}</span>
                  <button
                    v-if="item.message.text"
                    type="button"
                    class="job-output-copy-btn"
                    :title="copiedMsgKey === item.key ? '已复制消息内容' : '复制消息内容'"
                    @click="copyJobMessageText(item.key, item.message.text)"
                  >
                    <el-icon>
                      <Check v-if="copiedMsgKey === item.key" />
                      <CopyDocument v-else />
                    </el-icon>
                    <span>{{ copiedMsgKey === item.key ? '已复制' : '复制' }}</span>
                  </button>
                  <span class="job-output-time">{{
                    formatMessageTime(item.message.timestamp)
                  }}</span>
                </div>
              </template>

              <template #loading>
                <Thinking
                  status="thinking"
                  :disabled="true"
                  :model-value="false"
                  button-width="fit-content"
                  max-width="100%"
                  class="job-output-thinking"
                >
                  <template #label>
                    <span>{{ jobThinkingLabel }}</span>
                  </template>
                </Thinking>
              </template>

              <template #content="{ item }">
                <!-- eslint-disable vue/no-v-html -->
                <div
                  v-if="item.message"
                  class="job-output-text"
                  v-html="renderMarkdown(item.message.text)"
                />
                <!-- eslint-enable vue/no-v-html -->
              </template>

              <template #backToBottom="{ scrollToBottom }">
                <button
                  type="button"
                  class="job-output-scroll-bottom-btn"
                  @click="scrollToBottom(true)"
                >
                  <el-icon><ArrowDown /></el-icon>
                  <span>回到底部</span>
                </button>
              </template>
            </BubbleList>
          </div>
        </div>
        <div class="instance-reply">
          <el-input
            v-model="jobReply"
            type="textarea"
            :rows="3"
            placeholder="回复实例（不执行 bash），⌘/Ctrl+Enter 发送"
            @keydown="handleReplyKeydown"
          />
          <div class="reply-actions-row">
            <div class="instance-upload">
              <el-upload
                :auto-upload="false"
                :show-file-list="false"
                :on-change="onReplyFileChange"
              >
                <el-button size="small" :loading="imageUploading">上传文件并插入回复</el-button>
              </el-upload>
              <span class="muted">文件写入 Story 项目的 .docs/&lt;storyId&gt;/ 目录</span>
            </div>
            <div class="instance-form-actions">
              <el-button
                type="primary"
                :loading="jobActionLoading"
                :disabled="!jobReply.trim() || jobActionLoading"
                @click="replyToJob"
                >发送</el-button
              >
            </div>
          </div>
        </div>
      </template>
      <template v-else-if="selectedEmptyGroupKey">
        <p class="eyebrow">NEW STORY</p>
        <h2>新建 Story 骨架</h2>
        <p class="muted">
          在「{{ storyTargetWorkspace.name }}」的第一个项目下创建最小 Story。创建后即可启动
          CodeBuddy 实例，在对话中执行 /start {{ storyDraft.storyId || '\u003cstoryId\u003e' }} 由
          Harness 补全需求。
        </p>
        <div class="instance-field story-tapd-binding">
          <span>已关联 TAPD 需求</span>
          <template v-if="storyTapdBinding.state === 'pending'">
            <span class="muted">正在查询工作区的 TAPD 关联…</span>
          </template>
          <template v-else-if="storyTapdBinding.state === 'bound'">
            <span class="tapd-bound-hint"
              >已关联需求 #{{ storyTapdBinding.storyIdInTapd }}（{{
                storyTapdBinding.title
              }}）</span
            >
          </template>
          <template v-else>
            <span class="muted">该工作区暂未关联 TAPD 需求，将创建不关联 TAPD 的骨架。</span>
          </template>
        </div>
        <div class="instance-form">
          <label class="instance-field">
            <span>Story ID</span>
            <el-input v-model="storyDraft.storyId" placeholder="如 customer-service-onboarding" />
          </label>
          <label class="instance-field">
            <span>Story 标题</span>
            <el-input v-model="storyDraft.title" placeholder="一句话描述这个 Story 要做什么" />
          </label>
        </div>
        <p v-if="storyCreateError" class="mapping-error" role="alert">{{ storyCreateError }}</p>
        <div class="instance-form-actions">
          <el-button @click="cancelStoryCreate()">取消</el-button>
          <el-button
            type="primary"
            :loading="storyCreating"
            :disabled="storyTapdBinding.state === 'pending'"
            @click="submitStoryCreate()"
            >创建 Story</el-button
          >
        </div>
      </template>
      <template v-else>
        <p class="eyebrow">SESSION OUTPUT</p>
        <h2>选择一个实例</h2>
        <p class="muted">
          从左侧点选某个 Story 下的实例即可查看它的实时输出；同一 Story 共用一台服务与端口，每轮
          run/fixbugs 是独立 Job/session。
        </p>
        <div class="terminal-placeholder">等待实例选择<span>_</span></div>
      </template>
      <p v-if="jobError" class="mapping-error" role="alert">{{ jobError }}</p>
    </section>
  </div>
</template>
