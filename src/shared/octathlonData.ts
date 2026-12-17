import { msg } from './locale'
export const capabilityNames = {
  get reason() { return msg('数学推理') }, get algo() { return msg('性能优化') }, get battle() { return msg('算法对抗') }, get spatial() { return msg('空间推理') }, get drawing() { return msg('几何建模') },
  get interact() { return msg('复杂交互应用') }, get game() { return msg('游戏设计与开发') }, get physics() { return msg('物理模拟') }, get visual() { return msg('视觉设计与渲染') }, get system() { return msg('系统架构与实现') }
}
export type Capability = keyof typeof capabilityNames
export const capabilities = Object.keys(capabilityNames) as Capability[]
export const capabilityGroups = [
  {key:'reasoning', get label() { return msg('数理与算法推理') }, categories:['reason','battle']},
  {key:'engineering', get label() { return msg('系统架构与性能工程') }, categories:['system','algo']},
  {key:'spatialSimulation', get label() { return msg('空间建模与物理仿真') }, categories:['spatial','drawing','physics']},
  {key:'interactiveDesign', get label() { return msg('交互、游戏与视觉') }, categories:['interact','game','visual']}
] as const satisfies readonly {key:string; label:string; categories:readonly Capability[]}[]
export type CapabilityGroup = typeof capabilityGroups[number]['key']
export type OctathlonDimension = 'total' | CapabilityGroup | Capability

export interface OctathlonRow {
  id:string; label:string; model:string; provider:string; effort?:string; agent:string
  total:number | null; categories:Partial<Record<Capability,number>>
  costCny?:number; costTasks?:number; costBasis?:string
  provisional:boolean; testing?:boolean; provisionalCategories?:Capability[]; zeroReasons:string[]
}
export interface OctathlonSnapshot {
  sha:string; publishedAt:string; rows:OctathlonRow[]; suiteTasks:number; taskIds:string[]
  offline:boolean; error?:string; versions?:Record<string,Record<string,string>>
}
export function scoreFor(row: OctathlonRow, dimension: OctathlonDimension): number | null {
  if (dimension === 'total') return row.total
  const group = capabilityGroups.find(g => g.key === dimension)
  if (!group) return row.categories[dimension as Capability] ?? null
  let sum = 0
  for (const category of group.categories) {
    const score = row.categories[category]
    if (score === undefined) return null
    sum += score
  }
  return sum / group.categories.length
}
export function provisionalFor(row: OctathlonRow, dimension: OctathlonDimension) {
  if (row.testing) return true
  if (!row.provisional || dimension === 'total' || !row.provisionalCategories) return row.provisional
  const categories: readonly Capability[] = capabilityGroups.find(g => g.key === dimension)?.categories ?? [dimension as Capability]
  return categories.some(c => row.provisionalCategories!.includes(c))
}
export function perTaskCny(row: OctathlonRow) {
  if (row.costCny === undefined || row.costTasks === undefined || row.costTasks <= 0) return null
  return row.costCny / row.costTasks
}
