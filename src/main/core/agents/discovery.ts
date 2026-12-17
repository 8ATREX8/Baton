import type { DiscoveredModel, ModelConnection } from '../../../shared/types'
import { getDriver } from './registry'

/** Metadata-only handshakes: never send a prompt or start an inference turn. */
export async function discoverConnectionModels(c: ModelConnection, apiKey?: string): Promise<DiscoveredModel[]> {
  const driver = getDriver(c.protocol)
  if (!driver?.discover) throw new Error('该连接不支持发现模型')
  const rows = await driver.discover(c, apiKey)
  if (!rows.length) throw new Error('模型目录为空或推理档数据无效，未更新已有设置')
  return rows
}
