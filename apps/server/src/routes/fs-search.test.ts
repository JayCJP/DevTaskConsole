import { describe, expect, it } from 'vitest'
import { normalizeFileSearchPayload } from './fs-search.js'

describe('normalizeFileSearchPayload', () => {
  const cwd = 'C:/workspaces/work-one/repo-a'

  it('解析裸数组（string 项）', () => {
    expect(normalizeFileSearchPayload(['src/a.ts', 'README.md'], cwd)).toEqual([
      { displayPath: 'src/a.ts', path: 'src/a.ts', type: 'file' },
      { displayPath: 'README.md', path: 'README.md', type: 'file' },
    ])
  })

  it('解析 {data: [...]} 外壳', () => {
    expect(normalizeFileSearchPayload({ data: ['src/a.ts'] }, cwd)).toEqual([
      { displayPath: 'src/a.ts', path: 'src/a.ts', type: 'file' },
    ])
  })

  it('解析 {data: {files: [{path, displayPath}]}} 外壳', () => {
    expect(
      normalizeFileSearchPayload(
        {
          data: {
            files: [
              { path: `${cwd}/src/auth.ts`, displayPath: 'src/auth.ts', type: 'file' },
              { path: `${cwd}/src/components`, displayPath: 'src/components', type: 'directory' },
            ],
          },
        },
        cwd,
      ),
    ).toEqual([
      { displayPath: 'src/auth.ts', path: `${cwd}/src/auth.ts`, type: 'file' },
      { displayPath: 'src/components', path: `${cwd}/src/components`, type: 'directory' },
    ])
  })

  it('无 displayPath 时从绝对路径推导展示路径', () => {
    expect(normalizeFileSearchPayload({ matches: [{ path: `${cwd}\\src\\foo.ts` }] }, cwd)).toEqual(
      [{ displayPath: 'src/foo.ts', path: `${cwd}\\src\\foo.ts`, type: 'file' }],
    )
  })

  it('识别 isDirectory / kind 字段', () => {
    expect(
      normalizeFileSearchPayload(
        [
          { path: `${cwd}/docs`, isDirectory: true },
          { path: `${cwd}/src`, kind: 'directory' },
        ],
        cwd,
      ),
    ).toEqual([
      { displayPath: 'docs', path: `${cwd}/docs`, type: 'directory' },
      { displayPath: 'src', path: `${cwd}/src`, type: 'directory' },
    ])
  })

  it('无法识别的结构返回空数组', () => {
    expect(normalizeFileSearchPayload(undefined, cwd)).toEqual([])
    expect(normalizeFileSearchPayload({ data: {} }, cwd)).toEqual([])
    expect(normalizeFileSearchPayload([null, 42, {}], cwd)).toEqual([])
  })

  it('解析实测上游结构 {items:[{name,path,type}]}，path 为相对完整路径', () => {
    expect(
      normalizeFileSearchPayload(
        {
          items: [
            { name: 'index.js', path: 'src/router/index.js', type: 'file' },
            { name: 'components', path: 'src/components', type: 'directory' },
          ],
        },
        cwd,
      ),
    ).toEqual([
      { displayPath: 'src/router/index.js', path: 'src/router/index.js', type: 'file' },
      { displayPath: 'src/components', path: 'src/components', type: 'directory' },
    ])
  })

  it('无 cwd 时保留原路径（仅统一分隔符）', () => {
    expect(normalizeFileSearchPayload(['src\\foo.ts'], undefined)).toEqual([
      { displayPath: 'src/foo.ts', path: 'src\\foo.ts', type: 'file' },
    ])
  })
})
