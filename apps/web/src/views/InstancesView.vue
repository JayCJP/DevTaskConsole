<script setup lang="ts">
/**
 * instances 页面视图。
 * 从 ConsolePage.vue 拆分而来，共享状态由 ConsoleShell 通过 provide 下发。
 */
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import type { InputInstance } from 'element-plus'
import { useConsoleContext } from '../composables/useConsoleContext'
import { parseJobOutput } from '../utils/job-output'
import { renderMarkdown } from '../utils/markdown'
import InstanceStoryCard from '../components/InstanceStoryCard.vue'
import JobDetailPanel from '../components/JobDetailPanel.vue'
const {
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
  jobOutput,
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
  resumableSessions,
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

/** 实时输出区域的 DOM 引用，用于内容更新后滚动到底部 */
const outputRef = ref<HTMLDivElement | null>(null)

/** 用户是否正在跟随实时输出底部：true 表示新内容到达时自动滚到底部 */
const followOutput = ref(true)

/** 实时输出容器的 ResizeObserver 实例，组件卸载时断开 */
let outputResizeObserver: ResizeObserver | null = null

/** 记录上一次观测到的内容高度，用于判断高度是否增长 */
let lastObservedHeight = 0

/** 标记由代码触发的滚动，避免 scroll 事件误判为用户主动上滑 */
let programmaticScroll = false

/** 从原始 SSE 输出中解析出用户/助手/系统消息列表 */
const parsedOutput = computed(() => parseJobOutput(jobOutput.value))

/**
 * 根据消息角色返回对应的样式类名。
 * @param role 消息角色（user / assistant / system）
 * @returns 角色对应的 class 字符串
 */
function jobOutputRoleClass(role: 'user' | 'assistant' | 'system'): string {
  if (role === 'user') return 'is-user'
  if (role === 'system') return 'is-system'
  return 'is-assistant'
}

/**
 * 根据消息角色返回角色显示名。
 * @param role 消息角色（user / assistant / system）
 * @returns 展示给用户的角色标签
 */
function jobOutputRoleLabel(role: 'user' | 'assistant' | 'system'): string {
  if (role === 'user') return '你'
  if (role === 'system') return '系统'
  return '助手'
}

/** 输出是否已暂停跟随底部，供状态条文案使用 */
const followPaused = computed(() => !followOutput.value)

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
 * 把实时输出滚动到底部，并标记为代码触发以免被 scroll 事件误判为用户上滑。
 */
function scrollOutputToBottom(): void {
  const el = outputRef.value
  if (!el) return
  programmaticScroll = true
  el.scrollTop = el.scrollHeight
  // rAF 后解除标记：此时 scroll 事件已随赋值同步派发完毕
  requestAnimationFrame(() => {
    programmaticScroll = false
  })
}

/**
 * 监听用户滚动意图：仅当用户主动向上滚动离开底部时才暂停跟随，
 * 滚回底部附近（40px 内）则自动恢复跟随。
 */
function handleOutputScroll(): void {
  if (programmaticScroll) return
  const el = outputRef.value
  if (!el) return
  const distanceToBottom = el.scrollHeight - el.scrollTop - el.clientHeight
  followOutput.value = distanceToBottom <= 40
}

/**
 * 从「已暂停」状态恢复跟随并立即滚到底部，供输出区状态条按钮调用。
 */
async function resumeFollow(): Promise<void> {
  followOutput.value = true
  await nextTick()
  scrollOutputToBottom()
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
 * 切换左侧实例时，右侧 job-output 是全新会话内容，强制恢复跟随并滚到底部。
 */
watch(selectedJob, async () => {
  followOutput.value = true
  renaming.value = false
  await nextTick()
  scrollOutputToBottom()
})

/**
 * 实时输出内容变化时滚动到底部。
 * 注意：SSE 文本写入与 DOM patch 由 nextTick 覆盖，
 * 而图片加载 / 富文本导致的高度变化由 ResizeObserver 兜底（见 onMounted）。
 */
watch(jobOutput, async () => {
  await nextTick()
  if (followOutput.value) scrollOutputToBottom()
})

/** 组件挂载后创建 ResizeObserver：内容高度增长且处于跟随状态时自动滚到底部 */
onMounted(() => {
  const el = outputRef.value
  if (!el) return
  lastObservedHeight = el.scrollHeight
  outputResizeObserver = new ResizeObserver(() => {
    const current = outputRef.value
    if (!current) return
    const height = current.scrollHeight
    const grew = height > lastObservedHeight
    lastObservedHeight = height
    if (grew && followOutput.value) scrollOutputToBottom()
  })
  outputResizeObserver.observe(el)
  el.addEventListener('scroll', handleOutputScroll, { passive: true })
})

/** 组件卸载时断开观察并移除监听，避免内存泄露 */
onUnmounted(() => {
  outputResizeObserver?.disconnect()
  outputResizeObserver = null
  outputRef.value?.removeEventListener('scroll', handleOutputScroll)
})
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
        <el-select v-model="jobStateFilter" size="small" aria-label="筛选子任务状态">
          <el-option label="全部子任务" value="all" />
          <el-option label="进行中" value="active" />
          <el-option label="已结束" value="done" />
          <el-option label="异常" value="failed" />
        </el-select>
        <span class="muted">每 20 秒自动刷新</span>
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
        正在加载快照…
      </div>
      <div v-else-if="!instanceGroups.length" class="empty-state">
        <strong>还没有工作区</strong>
        <p>先在「工作区」页新建工作区，项目下的 Story 才能启动实例。</p>
      </div>
      <p v-if="storyServiceError" class="mapping-error" role="alert">{{ storyServiceError }}</p>
    </section>
    <section class="surface instance-workspace">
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
                v-for="session in resumableSessions"
                :key="session.sessionId"
                :label="session.name || session.sessionId"
                :value="session.sessionId"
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
              <button v-else type="button" class="session-overview-title-btn" @click="startRename">
                {{ selectedJob.name }}
              </button>
            </h2>
            <div class="job-actions">
              <el-button size="small" :loading="jobActionLoading" @click="controlJob('stop')"
                >暂停</el-button
              ><el-button size="small" :loading="jobActionLoading" @click="controlJob('respawn')"
                >重启</el-button
              ><el-button
                size="small"
                type="danger"
                :loading="jobActionLoading"
                @click="controlJob('delete')"
                >删除</el-button
              >
            </div>
          </div>
          <div class="session-overview-meta">
            <span
              class="status-dot"
              :class="currentServiceDot"
              :aria-label="`服务状态：${currentServiceLabel}`"
            />
            <strong>{{ currentStory?.title }}</strong>
            <code v-if="currentStory">{{ currentStory.storyId }}</code>
            <code v-if="currentStory?.workspacePath" class="session-overview-path">{{
              currentStory.workspacePath
            }}</code>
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
          <p class="session-overview-state">
            <span class="tag" :class="currentJobClass">{{ currentJobLabel }}</span>
            <span>{{ selectedJob.state }}</span>
            <code>{{ selectedJob.id }}</code>
            <code>{{ currentJobSession }}</code>
          </p>
          <div class="session-overview-actions">
            <el-button
              v-if="currentService?.status !== 'running'"
              type="primary"
              :loading="startingStoryService === currentStory?.storyId"
              @click="currentStory && startStoryService(currentStory)"
            >
              启动 / 接管
            </el-button>
            <template v-else-if="currentStory">
              <el-button type="primary" @click="prepareJob(currentStory, 'run')"
                >需求开发</el-button
              >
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
            <span v-if="currentService?.status !== 'running'" class="muted"
              >服务未运行，请先启动</span
            >
            <el-button
              v-if="currentStory"
              type="danger"
              plain
              :disabled="currentService?.status !== 'stopped'"
              @click="removeStoryService(currentStory.storyId)"
            >
              删除映射
            </el-button>
          </div>
        </div>
        <JobDetailPanel
          :detail="jobDetail"
          :loading="jobDetailLoading"
          :error="jobDetailError"
          :pinned="selectedJobPinned"
          :pin-saving="jobPinSaving"
          @toggle-pin="toggleSelectedJobPin"
          @use-suggestion="useSuggestedReply"
        />
        <p v-if="jobPrefsError" class="mapping-error" role="alert">{{ jobPrefsError }}</p>
        <div class="output-follow-bar">
          <span v-if="!followPaused" class="muted">自动跟随中 · 上滑可暂停</span>
          <el-button v-else link size="small" @click="resumeFollow">已暂停 · 跳到底部</el-button>
        </div>
        <div ref="outputRef" class="job-output">
          <p v-if="!parsedOutput.length" class="job-output-empty">等待实时输出…</p>
          <div
            v-for="(msg, index) in parsedOutput"
            :key="index"
            class="job-output-msg"
            :class="jobOutputRoleClass(msg.role)"
          >
            <div class="job-output-msg-head">
              <span class="job-output-role">{{ jobOutputRoleLabel(msg.role) }}</span>
              <span v-if="msg.summary" class="job-output-summary">{{ msg.summary }}</span>
              <span class="job-output-time">{{ formatMessageTime(msg.timestamp) }}</span>
            </div>
            <div class="job-output-text" v-html="renderMarkdown(msg.text)"></div>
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
