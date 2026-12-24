import { computed, nextTick, ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import {
  buildEnvironmentSpecs,
  type BuildEnvironment,
  type WorkspaceMergeRequestCreateItem,
  type WorkspaceSummary,
} from '@devtask/shared'
import { collectOpenableUrls } from '../utils/open-urls'
import ReleasesView from './ReleasesView.vue'

const selectedBuildEnvRef = ref<BuildEnvironment>('dev')
const buildAllowedRef = ref(true)
const buildBlockReasonRef = ref('')
const buildingAppsRef = ref<string[]>([])
const workspacesRef = ref<WorkspaceSummary[]>([])
const requestWorkspacesBuildMock = vi.fn(() => true)
const releaseMrDialogOpenRef = ref(false)
const releaseMrDialogItemsRef = ref<WorkspaceMergeRequestCreateItem[]>([])
const releaseMrBlockedCountRef = ref(0)
const releaseMrOpenableUrlsRef = computed(() => collectOpenableUrls(releaseMrDialogItemsRef.value))
const openAllReleaseMrsMock = vi.fn()
const notifyMock = vi.fn()

vi.mock('../utils/clipboard', () => ({
  copyToClipboard: vi.fn(async () => true),
}))

vi.mock('../composables/useConsoleContext', () => ({
  useConsoleContext: () => ({
    loadReleaseGate: vi.fn(async () => undefined),
    releaseGatePhase: ref(undefined),
    buildBlockReason: buildBlockReasonRef,
    branchOfEnv: (env: BuildEnvironment) => buildEnvironmentSpecs[env].branch,
    selectedBuildEnv: selectedBuildEnvRef,
    buildOtherOf: (env: BuildEnvironment) => buildEnvironmentSpecs[env].buildOther,
    envSpecOf: (env: BuildEnvironment) => buildEnvironmentSpecs[env],
    buildEnvironments: [
      'dev',
      'test',
      'pre',
      'pre-txnj',
      'prod-txnj',
      'prod',
    ] as BuildEnvironment[],
    selectBuildEnv: (env: BuildEnvironment) => {
      selectedBuildEnvRef.value = env
    },
    buildAllowed: buildAllowedRef,
    buildingApps: buildingAppsRef,
    workspaces: workspacesRef,
    workspacesLoading: ref(false),
    workspacesError: ref(''),
    refreshWorkspacesAndBoard: vi.fn(async () => undefined),
    formatWorkspaceTime: () => '',
    buildConfirmItems: ref([]),
    buildOutcomes: ref([]),
    requestWorkspaceBuild: vi.fn(),
    requestWorkspacesBuild: requestWorkspacesBuildMock,
    requestSingleBuild: vi.fn(),
    isAppBuilding: () => false,
    deployText: ref(''),
    deployConfirmOpen: ref(false),
    deployParsedUrls: ref([]),
    deploySubmitting: ref(false),
    deployOutcome: ref(null),
    deployAllowed: ref(true),
    requestDeploy: vi.fn(),
    submitDeploy: vi.fn(),
    buildConfirmOpen: ref(false),
    canSubmitBuild: ref(true),
    submitBuilds: vi.fn(async () => undefined),
    releaseMrError: ref(''),
    releaseMrCreating: ref([]),
    releaseMrDialogOpen: releaseMrDialogOpenRef,
    releaseMrDialogItems: releaseMrDialogItemsRef,
    releaseMrBlockedCount: releaseMrBlockedCountRef,
    releaseMrOpenableUrls: releaseMrOpenableUrlsRef,
    openAllReleaseMrs: openAllReleaseMrsMock,
    releaseMrStatusLabel: () => '',
    releaseMrStatusClass: () => '',
    createReleaseMr: vi.fn(),
    mrKey: (ws: string, proj: string) => `${ws}/${proj}`,
    devopsAppOf: (name: string) => name,
    devopsGroupOf: () => 'JenkinsFrontweb',
    selectedWorkspace: ref(null),
    workspaceDetailOpen: ref(false),
    openWorkspaceDetail: vi.fn(),
    openCreateDialog: vi.fn(),
    openAddDialog: vi.fn(),
    addModeTarget: ref(''),
    candidatesLoading: ref(false),
    candidatesError: ref(''),
    createDialogOpen: ref(false),
    beforeCreateDialogClose: vi.fn(),
    workspaceName: ref(''),
    branch: ref(''),
    baseBranch: ref('master'),
    selectedRepositoryNames: ref([]),
    repositoryCandidates: ref([]),
    selectedRepositoryLabel: ref(''),
    workspaceTapdInput: ref(''),
    workspaceTapdTitle: ref(''),
    skipInstall: ref(false),
    skipGraphify: ref(false),
    workspaceBusy: ref(false),
    workspaceError: ref(''),
    workspaceJob: ref(null),
    workspaceLogs: ref([]),
    closeCreateDialog: vi.fn(),
    canResumeWorkspaceJob: ref(false),
    resumeWorkspaceJob: vi.fn(),
    previewWorkspace: vi.fn(),
    startWorkspace: vi.fn(),
    mappingsError: ref(''),
    refreshRepositoryCandidates: vi.fn(async () => undefined),
    openMappingDialog: vi.fn(),
    mappingRows: ref([]),
    mappingRemoving: ref(''),
    removeApplicationMapping: vi.fn(),
    showNoRepositoryHint: ref(false),
    mappingDialogOpen: ref(false),
    mappingDialogTitle: ref(''),
    closeMappingDialog: vi.fn(),
    mappingForm: ref({ repoName: '', gitlabProjectId: undefined, devopsApp: '', devopsGroup: '' }),
    mappingEditingRepo: ref(null),
    mappingRepoOptions: ref([]),
    loadMappingProjectOptions: vi.fn(),
    mappingProjectsLoading: ref(false),
    mappingProjectOptions: ref([]),
    mappingSaving: ref(false),
    canSubmitMappingForm: ref(false),
    submitMappingForm: vi.fn(),
    mappingFormError: ref(''),
    defaultDevOpsGroup: 'JenkinsFrontweb',
    openDeleteDialog: vi.fn(),
    workspacePendingDelete: ref(null),
    deleteConfirmationPhrase: '确认删除',
    deleteDialogOpen: ref(false),
    closeDeleteDialog: vi.fn(),
    deleteConfirmText: ref(''),
    deleting: ref(false),
    canConfirmDelete: ref(false),
    confirmDeleteWorkspace: vi.fn(),
    deleteError: ref(''),
    deleteResult: ref(null),
    openRemoveDialog: vi.fn(),
    closeRemoveDialog: vi.fn(),
    beforeRemoveDialogClose: vi.fn(),
    removeDialogOpen: ref(false),
    removeTarget: ref(null),
    removeRepositoryNames: ref([]),
    removeConfirmationPhrase: '确认移除',
    removeConfirmText: ref(''),
    removing: ref(false),
    canConfirmRemove: ref(false),
    confirmRemoveProjects: vi.fn(),
    removeError: ref(''),
    actionToasts: { notify: notifyMock },
  }),
}))

function makeWorkspace(name: string, projectNames: string[]): WorkspaceSummary {
  return {
    name,
    path: `/workspaces/${name}`,
    missingProjects: [],
    projects: projectNames.map((projectName) => ({
      name: projectName,
      path: `/workspaces/${name}/${projectName}`,
      worktree: true,
    })),
  }
}

describe('ReleasesView 汇总项目弹窗批量构建', () => {
  let wrapper: VueWrapper | null = null

  beforeEach(() => {
    selectedBuildEnvRef.value = 'dev'
    buildAllowedRef.value = true
    buildBlockReasonRef.value = ''
    buildingAppsRef.value = []
    workspacesRef.value = [
      makeWorkspace('basic-opt', ['education', 'livepage', 'vzanlive']),
      makeWorkspace('yx-opt', ['livepage', 'userlive', 'vzanlive', 'vzanlivemobile']),
    ]
    requestWorkspacesBuildMock.mockReset().mockReturnValue(true)
    releaseMrDialogOpenRef.value = false
    releaseMrDialogItemsRef.value = []
    releaseMrBlockedCountRef.value = 0
    openAllReleaseMrsMock.mockReset()
    notifyMock.mockReset()
  })

  afterEach(() => {
    wrapper?.unmount()
    wrapper = null
  })

  function mountReleases() {
    wrapper = mount(ReleasesView, {
      global: {
        plugins: [ElementPlus],
        stubs: {
          teleport: true,
        },
      },
    })
    return wrapper
  }

  it('在汇总项目弹窗内可切换构建环境，并点击批量构建提交汇总的工作区', async () => {
    const view = mountReleases()

    const openBtn = view.findAll('button').find((btn) => btn.text().trim() === '汇总项目')
    expect(openBtn).toBeDefined()
    await openBtn!.trigger('click')

    // 未勾选工作区时，复制与批量构建按钮都禁用
    const footer = view.find('.summarize-dialog-footer')
    expect(footer.exists()).toBe(true)
    const buildBtn = footer.findAll('button').find((btn) => btn.text().trim() === '批量构建')
    const copyBtn = footer.findAll('button').find((btn) => btn.text().trim() === '复制汇总项目')
    expect(buildBtn?.attributes('disabled')).toBeDefined()
    expect(copyBtn?.attributes('disabled')).toBeDefined()

    // 勾选两个工作区
    const checkboxes = view.findAll('.summarize-workspace-list input[type="checkbox"]')
    expect(checkboxes.length).toBe(2)
    await checkboxes[0]!.setValue(true)
    await checkboxes[1]!.setValue(true)

    expect(view.find('.summarize-result strong').text()).toBe('汇总结果（5 个项目）')
    expect(buildBtn?.attributes('disabled')).toBeUndefined()
    expect(copyBtn?.attributes('disabled')).toBeUndefined()

    // 在弹窗内切换环境为 test
    const envGroup = view.find('.summarize-env-section [role="group"]')
    const testEnvBtn = envGroup.findAll('button').find((btn) => btn.text().trim() === 'test')
    expect(testEnvBtn).toBeDefined()
    await testEnvBtn!.trigger('click')
    expect(selectedBuildEnvRef.value).toBe('test')
    expect(view.find('.summarize-env-section .release-env-facts').text()).toContain(
      buildEnvironmentSpecs.test.branch,
    )

    // 点击批量构建，触发 requestWorkspacesBuild 并关闭汇总弹窗
    await buildBtn!.trigger('click')
    expect(requestWorkspacesBuildMock).toHaveBeenCalledTimes(1)
    expect(requestWorkspacesBuildMock).toHaveBeenCalledWith(['basic-opt', 'yx-opt'])
    const summarizeDialog = view
      .findAllComponents({ name: 'ElDialog' })
      .find((dialog) => dialog.props('title') === '汇总项目')
    expect(summarizeDialog?.props('modelValue')).toBe(false)
  })

  it('发布门控或通道不可用时禁用批量构建，但仍允许复制汇总项目', async () => {
    buildAllowedRef.value = false
    buildBlockReasonRef.value = 'Harness 正在执行 Phase 5'
    const view = mountReleases()

    const openBtn = view.findAll('button').find((btn) => btn.text().trim() === '汇总项目')
    await openBtn!.trigger('click')

    const checkboxes = view.findAll('.summarize-workspace-list input[type="checkbox"]')
    await checkboxes[0]!.setValue(true)

    const footer = view.find('.summarize-dialog-footer')
    const buildBtn = footer.findAll('button').find((btn) => btn.text().trim() === '批量构建')
    const copyBtn = footer.findAll('button').find((btn) => btn.text().trim() === '复制汇总项目')

    expect(buildBtn?.attributes('disabled')).toBeDefined()
    expect(copyBtn?.attributes('disabled')).toBeUndefined()
  })

  it('合并请求已处理弹窗提供「在浏览器中打开全部」按钮并在有链接时触发打开', async () => {
    releaseMrDialogItemsRef.value = [
      {
        project: 'CustomerServiceSystem',
        sourceBranch: 'feat/supply-cs',
        targetBranch: 'pre',
        status: 'created',
        webUrl: 'https://gitlab.example.com/a/-/merge_requests/1',
      },
      {
        project: 'supply_admin',
        sourceBranch: 'feat/supply-cs',
        targetBranch: 'pre',
        status: 'created',
        webUrl: 'https://gitlab.example.com/b/-/merge_requests/2',
      },
    ]
    const view = mountReleases()
    releaseMrDialogOpenRef.value = true
    await nextTick()

    const openAllBtn = view
      .findAll('button')
      .find((btn) => btn.text().trim() === '在浏览器中打开全部')
    expect(openAllBtn).toBeDefined()
    expect(openAllBtn?.attributes('disabled')).toBeUndefined()

    await openAllBtn!.trigger('click')
    expect(openAllReleaseMrsMock).toHaveBeenCalledTimes(1)
  })

  it('没有可打开的 MR 链接时禁用「在浏览器中打开全部」，被弹窗拦截时展示提示', async () => {
    releaseMrDialogItemsRef.value = [
      {
        project: 'CustomerServiceSystem',
        sourceBranch: 'feat/supply-cs',
        targetBranch: 'pre',
        status: 'created',
      },
    ]
    releaseMrBlockedCountRef.value = 2
    const view = mountReleases()
    releaseMrDialogOpenRef.value = true
    await nextTick()

    const openAllBtn = view
      .findAll('button')
      .find((btn) => btn.text().trim() === '在浏览器中打开全部')
    expect(openAllBtn).toBeDefined()
    expect(openAllBtn?.attributes('disabled')).toBeDefined()

    const blockedNotice = view.find('.release-mr-blocked')
    expect(blockedNotice.exists()).toBe(true)
    expect(blockedNotice.text()).toContain('2')
  })
})
