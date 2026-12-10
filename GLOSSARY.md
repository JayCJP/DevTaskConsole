# DevTask Console

开发任务控制台所服务的上下文：把外部需求平台上的需求、本地工作区、定时巡检任务与本地开发服务实例关联起来，提供统一的查看、构建与发布入口。

## Language

**需求（Story）**:
一条由工作区 `story-info.json` 声明的本地工作项，是本控制台跟踪工作的起点。它以本地 `story_id` 为身份，经 `tapd_story_id` 关联到 **TAPD 需求源数据**；_Avoid_: 任务、工单、ticket、TAPD 需求

**父需求（Parent Story）**:
其它**需求**的父级工作项。看板把**子需求**归并到父需求行展示，但绑定关系按用户提供的 ID 原样记录，不自动改写为父需求 ID。_Avoid_: 主需求、根需求

**子需求（Child Story）**:
声明了父级的**需求**。看板展示时归并到**父需求**行；用户粘贴其链接进行绑定时，绑定记录的就是该子需求自身的 ID。_Avoid_: 子任务、细分需求

**工作区（Workspace）**:
为一个**需求**创建的本地 git worktree 集合，承载该需求的实际代码与本地配置。同一个**需求**最多绑定一个工作区。_Avoid_: 分支、目录、工作树

**工作区初始化任务（Workspace Initialization Job）**:
创建**工作区**的过程记录，含阶段、日志、PID 与续跑次数。它是运行期状态，持久化在工作区文件中（不入库），生命周期短于**工作区**本身。_Avoid_: 安装任务、init job

**实例（Service Instance）**:
为一个**需求**启动的本地长驻开发服务进程，由端口与 storyId 唯一确定。_Avoid_: 服务、进程、server

**定时巡检（Cron Task）**:
针对一个**需求**周期性执行的查询或修复任务；派发后由实例实时 Job 列表呈现轮次状态，本地不再持久化轮次记录。_Avoid_: 定时任务、计划任务、scheduled task

**快照（Snapshot）**:
把 TAPD、工作区、实例、定时巡检等来源的数据按统一口径聚合后的只读视图。每次请求实时组装，不缓存。_Avoid_: 缓存、视图、聚合结果

**TAPD 需求源数据（TAPD Source Data）**:
按处理人从 TAPD 查询得到的原始需求数据（含父子结构、状态、缺陷计数）。它由远端 MCP 拉取并落 `tapd_source` 表；缺陷数只统计直接关联父需求、且处理人为系统默认处理人的 bugs。绑定与解绑都不改变它。_Avoid_: 看板数据、派生视图

**绑定关系（Binding Relation）**:
**需求**与**工作区**之间的一对一关联，由 `workspaces.tapd_story_id` 表达。它与 **TAPD 需求源数据** 独立存储，绑定/解绑只改变这一层。_Avoid_: 工作区数据、需求数据

**工作区派生数据（Workspace Derived Data）**:
`workspaces` 表中由磁盘扫描写入的项目列表、分支与缺失项目（存于 `projects_json` / `missing_projects_json`）。它是工作区列表的常规读源，仅在进程启动与手动刷新时与磁盘同步；不等同于磁盘上的 `*.code-workspace` 真源。_Avoid_: 缓存、工作区配置真源

**默认处理人（Default Owner）**:
系统配置中 TAPD 缺陷计数的归属口径，取自 `settings.tapdOwner`。_Avoid_: 当前用户、登录人

**小熊 Agent（Bear Agent）**:
控制台级总控智能体，在统一对话入口中跨**需求**编排**工作区**、**实例**、**定时巡检**及 GitLab / DevOps 操作，区别于面向单个**需求**的**实例**。_Avoid_: 助手、聊天机器人、单需求 Agent

**需求上下文卡（Story Context Card）**:
在**小熊 Agent** 对话中引用的结构化需求视图，按发送时的实时**快照**聚合 **TAPD 需求源数据**、**工作区**、**需求**、**实例**与**定时巡检**状态，同时涵盖未绑定**工作区**的 TAPD 项与未绑定 TAPD 的**工作区**。_Avoid_: 任务卡、目录卡片
