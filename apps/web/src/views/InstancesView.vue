<script setup lang="ts">
/**
 * instances 页面视图。
 * 从 ConsolePage.vue 拆分而来，共享状态由 ConsoleShell 通过 provide 下发。
 */
import { computed, nextTick, onUnmounted, ref, watch } from 'vue'
import type { UploadFile } from 'element-plus'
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
/** 回复区容器引用：通过它定位 Element Plus textarea，避免依赖组件实例类型 */
const replyBoxRef = ref<HTMLDivElement | null>(null)
/** 重命名输入框是否展开：默认收起，避免常驻一行占位 */
const renaming = ref(false)

/** 用户是否正在跟随实时输出底部：true 表示新内容到达时自动滚到底部 */
const followOutput = ref(true)

/** 实时输出容器的 ResizeObserver 实例，容器卸载时断开 */
let outputResizeObserver: ResizeObserver | null = null
/** 当前已绑定滚动监听的输出容器；选中 Job 之前它并不存在 */
let observedOutput: HTMLDivElement | null = null

/** 记录上一次观测到的内容高度，用于判断高度是否增长 */
let lastObservedHeight = 0

/** 标记由代码触发的滚动，避免 scroll 事件误判为用户主动上滑 */
let programmaticScroll = false

/** 从原始 SSE 输出中解析出用户/助手对话列表 */
const parsedOutput = computed(() => parseJobOutput(jobOutput.value))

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

/** 用户点「回到最新」时恢复跟随并立即滚到底部 */
async function returnToLatest(): Promise<void> {
  followOutput.value = true
  await nextTick()
  scrollOutputToBottom()
}

/** 把焦点放到回复框末尾，供建议填入与文件上传后直接编辑 */
function focusReply(): void {
  const textarea = replyBoxRef.value?.querySelector<HTMLTextAreaElement>('textarea')
  if (!textarea) return
  textarea.focus()
  const end = textarea.value.length
  textarea.setSelectionRange(end, end)
}

/** 填入建议回复后聚焦输入框末尾 */
async function applySuggestion(text: string): Promise<void> {
  useSuggestedReply(text)
  await nextTick()
  focusReply()
}

/** 上传引用插入完成后聚焦输入框末尾 */
async function handleReplyUpload(uploadFile: UploadFile): Promise<void> {
  await onReplyFileChange(uploadFile)
  await nextTick()
  focusReply()
}

/** Ctrl/Cmd + Enter 发送；单独 Enter 保留换行语义 */
function submitReplyFromKeyboard(event: KeyboardEvent): void {
  if (!(event.target instanceof HTMLTextAreaElement)) return
  if (event.key !== 'Enter' || (!event.ctrlKey && !event.metaKey)) return
  event.preventDefault()
  if (jobActionLoading.value) return
  void replyToJob()
}

function startRename(): void {
  renaming.value = true
}

function cancelRename(): void {
  renaming.value = false
  renameDraft.value = selectedJob.value?.name ?? ''
}

async function submitRename(): Promise<void> {
  if (jobActionLoading.value) return
  await renameJob()
}

/**
 * 切换左侧实例时，右侧 job-output 是全新会话内容，强制恢复跟随并滚到底部。
 */
watch(selectedJob, async () => {
  renaming.value = false
  followOutput.value = true
  await nextTick()
  scrollOutputToBottom()
})

/**
 * 实时输出内容变化时滚动到底部。
 * 注意：SSE 文本写入与 DOM patch 由 nextTick 覆盖，
 * 而图片加载 / 富文本导致的高度变化由 ResizeObserver 兜底（见 outputRef 监听）。
 */
watch(jobOutput, async () => {
  await nextTick()
  if (followOutput.value) scrollOutputToBottom()
})

/** 断开当前输出容器的观察与滚动监听 */
function detachOutputObserver(): void {
  outputResizeObserver?.disconnect()
  outputResizeObserver = null
  observedOutput?.removeEventListener('scroll', handleOutputScroll)
  observedOutput = null
}

/** 输出容器出现后创建 ResizeObserver：高度增长且处于跟随状态时自动滚到底部 */
function attachOutputObserver(el: HTMLDivElement): void {
  detachOutputObserver()
  observedOutput = el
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
}

// 输出容器只在选中 Job 后渲染，必须在 ref 出现时再绑定，不能只在组件挂载时绑定一次
watch(outputRef, (el) => (el ? attachOutputObserver(el) : detachOutputObserver()), {
  flush: 'post',
})

/** 组件卸载时断开观察并移除监听，避免内存泄露 */
onUnmounted(detachOutputObserver)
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
                  <small>定时 Job · {{ job.id }}</small>
                </span>
                <code class="instance-job-state">{{ jobStateLabel(job) }}</code>
              </button>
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
      <!-- 当前上下文：多个服务同时运行时，右侧始终标明「在看哪个 Story / 哪台服务」 -->
      <div
        v-if="currentStory"
        class="instance-context"
        :class="{ 'is-compact': selectedJob }"
        aria-label="当前 Story 上下文"
      >
        <span
          class="status-dot"
          :class="currentServiceDot"
          :aria-label="`服务状态：${currentServiceLabel}`"
        />
        <div class="instance-context-main">
          <p v-if="!selectedJob" class="eyebrow">CURRENT STORY</p>
          <strong>{{ currentStory.title }}</strong>
          <small v-if="selectedJob"
            ><code>{{ currentStory.storyId }}</code></small
          >
          <small v-else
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
      <!-- 服务与实例操作统一放在右侧：左侧列表只负责「选中哪个 Story」，避免卡片被按钮挤满 -->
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
        <p class="eyebrow">NEW STORY ROUND</p>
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
        <div
          class="job-heading"
          :title="`Job ID：${selectedJob.id} · sessionId：${currentJobSession}`"
        >
          <div class="job-heading-title">
            <h2>{{ selectedJob.name }}</h2>
            <span class="tag" :class="currentJobClass">{{ currentJobLabel }}</span>
          </div>
          <div class="job-actions">
            <el-button size="small" :loading="jobActionLoading" @click="controlJob('stop')"
              >暂停</el-button
            >
            <el-button
              size="small"
              type="primary"
              :loading="jobActionLoading"
              @click="controlJob('respawn')"
              >重启</el-button
            >
            <el-button size="small" :loading="jobActionLoading" @click="startRename"
              >重命名</el-button
            >
            <el-button size="small" :loading="jobPinSaving" @click="toggleSelectedJobPin">{{
              selectedJobPinned ? '取消置顶' : '置顶'
            }}</el-button>
            <a
              v-if="jobDetail?.webUrl"
              class="job-open-link"
              :href="jobDetail.webUrl"
              target="_blank"
              rel="noreferrer"
              >打开原页面 ↗</a
            >
            <el-button
              size="small"
              type="danger"
              plain
              :loading="jobActionLoading"
              @click="controlJob('delete')"
              >删除</el-button
            >
          </div>
        </div>
        <div v-if="renaming" class="job-rename">
          <el-input
            v-model="renameDraft"
            size="small"
            aria-label="新的实例名称"
            placeholder="实例名称"
            @keydown.enter.prevent="submitRename"
            @keydown.esc="cancelRename"
          />
          <el-button size="small" type="primary" :loading="jobActionLoading" @click="submitRename"
            >保存</el-button
          >
          <el-button size="small" @click="cancelRename">取消</el-button>
        </div>
        <JobDetailPanel
          :detail="jobDetail"
          :loading="jobDetailLoading"
          :error="jobDetailError"
          @use-suggestion="applySuggestion"
        />
        <p v-if="jobPrefsError" class="mapping-error" role="alert">{{ jobPrefsError }}</p>
        <div class="job-output-follow-slot">
          <div v-if="!followOutput" class="job-output-follow" role="status">
            <span>已暂停跟随，新输出不再自动滚动</span>
            <el-button link size="small" @click="returnToLatest">回到最新</el-button>
          </div>
        </div>
        <div ref="outputRef" class="job-output">
          <p v-if="!parsedOutput.length" class="job-output-empty">等待实时输出…</p>
          <div
            v-for="(msg, index) in parsedOutput"
            :key="index"
            class="job-output-msg"
            :class="msg.role === 'user' ? 'is-user' : 'is-assistant'"
          >
            <div class="job-output-msg-head">
              <span class="job-output-role">{{ msg.role === 'user' ? '你' : '助手' }}</span>
              <span class="job-output-time">{{ formatMessageTime(msg.timestamp) }}</span>
            </div>
            <div class="job-output-text" v-html="renderMarkdown(msg.text)"></div>
          </div>
        </div>
        <div ref="replyBoxRef" class="instance-reply" @keydown="submitReplyFromKeyboard">
          <label class="instance-field">
            <span>回复当前 Job（不执行 bash） · Ctrl/Cmd + Enter 发送，Enter 换行</span>
            <el-input
              v-model="jobReply"
              type="textarea"
              :rows="3"
              aria-label="回复当前 Job（不执行 bash）"
              placeholder="输入回复；Ctrl/Cmd + Enter 发送，Enter 换行"
            />
          </label>
          <div class="instance-upload">
            <el-upload :auto-upload="false" :show-file-list="false" :on-change="handleReplyUpload">
              <el-button size="small" :loading="imageUploading">上传文件并插入回复</el-button>
            </el-upload>
            <span class="muted">文件写入 Story 项目的 .docs/&lt;storyId&gt;/ 目录</span>
          </div>
          <div class="instance-form-actions">
            <el-button
              type="primary"
              :loading="jobActionLoading"
              :disabled="!jobReply.trim()"
              @click="replyToJob"
              >发送</el-button
            >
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
