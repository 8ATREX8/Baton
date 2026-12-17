import { useEffect, useRef, useState } from 'react'
import type { BatonApi, FolderCheck } from '../../../shared/types'
import { folderKey, loadProjects, removeProject, saveProjects, togglePin, touchProject, type ProjectStore } from '../projects'

export function useProject(api: Pick<BatonApi, 'pickRepo'> = window.baton) {
  const [repo, setRepo] = useState(() => localStorage.getItem('baton.repo') ?? '')
  const [projects, setProjects] = useState(() => {
    const store = loadProjects()
    return repo ? touchProject(store, repo) : store
  })
  const version = useRef(0)
  function update(next: (store: ProjectStore) => ProjectStore) {
    setProjects(store => {
      const changed = next(store)
      saveProjects(changed)
      return changed
    })
  }
  useEffect(() => saveProjects(projects), [])
  function selectRepo(path: string) {
    version.current++
    setRepo(path)
    localStorage.setItem('baton.repo', path)
    update(store => touchProject(store, path))
  }
  /** Switch to a folder; a conversation in another project gives way to a new chat there. */
  function switchRepo(path: string, currentRepo: string | undefined, newChat: () => void) {
    if (currentRepo && folderKey(path) !== folderKey(currentRepo)) newChat()
    selectRepo(path)
  }
  async function pickRepo(currentRepo: string | undefined, newChat: () => void) {
    const pending = ++version.current
    const path = await api.pickRepo()
    if (!path || pending !== version.current) return
    switchRepo(path, currentRepo, newChat)
  }
  useEffect(() => () => { version.current++ }, [])
  return {
    repo, selectRepo, pickRepo, switchRepo, projects,
    pinProject: (path: string) => update(store => togglePin(store, path)),
    forgetProject: (path: string) => update(store => removeProject(store, path))
  }
}

export function useFolderCheck(repo: string, api: Pick<BatonApi, 'checkFolder'> = window.baton) {
  const [result, setResult] = useState<{ repo: string; round: number; check: FolderCheck }>()
  const [round, setRound] = useState(0)
  useEffect(() => {
    if (!repo) return
    let live = true
    void api.checkFolder(repo).then(check => { if (live) setResult({repo, round, check}) }, () => {})
    return () => { live = false }
  }, [repo, round, api])
  return { check: result?.repo === repo && result.round === round ? result.check : null, recheck: () => setRound(n => n + 1) }
}
