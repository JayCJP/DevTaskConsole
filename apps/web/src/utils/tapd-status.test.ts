import { describe, expect, it } from 'vitest'
import { STORY_STATUS_META, STORY_STATUS_ORDER } from '@devtask/shared'
import { resolveTapdStatus } from './tapd-status'

describe('resolveTapdStatus', () => {
  it('按状态码查表返回中文名、阶段与语义色', () => {
    expect(resolveTapdStatus('status_4')).toEqual({
      text: '方案中',
      tone: 'success',
      group: 'planning',
      sort: 1,
    })
    expect(resolveTapdStatus('status_9')).toMatchObject({
      text: '已发布',
      tone: 'neutral',
      group: 'release',
    })
    expect(resolveTapdStatus('status_11')).toMatchObject({
      text: '已取消',
      tone: 'danger',
      group: 'terminal',
    })
    expect(resolveTapdStatus('status_16')).toMatchObject({
      text: '设计完成',
      tone: 'neutral',
      group: 'design',
    })
    expect(resolveTapdStatus('status_10')).toMatchObject({
      text: '暂缓',
      tone: 'warning',
      group: 'terminal',
    })
    expect(resolveTapdStatus('developing')).toMatchObject({
      text: '开发中',
      tone: 'info',
      group: 'develop',
    })
  })

  it('入参 label 优先于表内中文名，表内中文名优先于 code', () => {
    expect(resolveTapdStatus('status_9', '自定义别名').text).toBe('自定义别名')
    expect(resolveTapdStatus('status_9').text).toBe('已发布')
  })

  it('未知状态码回退为原始 code，不抛错', () => {
    expect(resolveTapdStatus('status_999')).toEqual({
      text: 'status_999',
      tone: 'info',
      group: 'other',
      sort: 999,
    })
    expect(resolveTapdStatus(undefined)).toEqual({
      text: '未知',
      tone: 'info',
      group: 'other',
      sort: 999,
    })
  })

  it('bug 状态码按 bug 元信息解析', () => {
    expect(resolveTapdStatus('reopened', undefined, 'bug')).toMatchObject({
      text: '重新打开',
      tone: 'danger',
      group: 'active',
    })
    expect(resolveTapdStatus('resolved', undefined, 'bug')).toMatchObject({
      text: '已解决',
      tone: 'success',
      group: 'resolved',
    })
  })

  it('需求映射表覆盖 25 个状态且按 sort 升序', () => {
    expect(Object.keys(STORY_STATUS_META)).toHaveLength(25)
    const sorts = STORY_STATUS_ORDER.map((item) => item.sort)
    expect(sorts).toEqual([...sorts].sort((a, b) => a - b))
  })
})
