import { msg } from '../../../shared/locale'
import { useEffect, useState } from 'react'
import type { ApprovalRequest, BatonApi } from '../../../shared/types'

export function useApprovals(api: Pick<BatonApi, 'listApprovals' | 'onApprovals'> = window.baton) {
  const [requests, setRequests] = useState<ApprovalRequest[]>([])
  useEffect(() => {
    let live = true, receivedUpdate = false
    const off = api.onApprovals(items => {
      receivedUpdate = true
      if (live) setRequests(items)
    })
    void api.listApprovals().then(items => {
      if (live && !receivedUpdate) setRequests(items)
    }).catch(err => console.error(msg('读取待审批请求失败'), err))
    return () => { live = false; off() }
  }, [api])
  return requests
}
