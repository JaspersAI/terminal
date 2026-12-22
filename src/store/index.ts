import { openStore, type Observation, type Store, type UsageRecord } from './db.ts'
import { createRpc } from '../shared/rpc.ts'
import type { Exchange } from '../shared/agent/transcript.ts'
import type { ArchivedStoreScope, QueryRequest, RunRecord } from '../shared/data/store.ts'
import type { NewTaskRun, TaskMemoryState, TaskRunQuery } from '../shared/tasks/runs.ts'

// The store's process. It is the wire and nothing else: main says where the file is, and every
// request goes straight to `db.ts`. Synchronous work lives here rather than in main because main is
// what pushes the state tree to every window, and `node:sqlite` blocks the thread it runs on.

let store: Store | null = null

const open = (): Store => {
  if (!store) throw new Error('The store is not open.')
  return store
}

process.on('unhandledRejection', (reason) => {
  console.error('unhandled rejection:', reason instanceof Error ? reason.message : reason)
})

const port = process.parentPort

const rpc = createRpc({
  postMessage: (message) => port.postMessage(message),
  onMessage: (listener) => {
    const handler = (event: Electron.MessageEvent): void => listener(event.data)
    port.on('message', handler)
    return () => port.off('message', handler)
  },
})

rpc.handle('init', (params) => {
  const { file, archived } = params as { file: string; archived?: ArchivedStoreScope }
  store = openStore(file)
  if (archived) store.setArchivedScope(archived)
  return store.stats()
})

rpc.handle('archive.set', (params) => open().setArchivedScope(params as ArchivedStoreScope))
rpc.handle('workspace.forgetRuns', (params) => {
  open().forgetWorkspaceRuns((params as { workspaceId: string }).workspaceId)
  return null
})

rpc.handle('record', (params) => open().record(params as RunRecord))
rpc.handle('query', (params) => open().query(params as QueryRequest))
rpc.handle('saveThread', (params) => {
  const { chat, at, model, turns } = params as { chat: string; at: number; model: string; turns: string }
  open().saveThread(chat, { at, model, turns })
  return null
})
rpc.handle('allThreads', () => open().allThreads())
rpc.handle('loadThread', (params) => open().loadThread((params as { chat: string }).chat))
rpc.handle('exchange.file', (params) => {
  const { chat, at, exchange } = params as { chat: string; at: number; exchange: Exchange }
  return open().fileExchange(chat, at, exchange)
})
rpc.handle('exchange.read', (params) => {
  const { chat, limit, before } = params as { chat: string; limit: number; before?: number }
  return open().exchanges(chat, limit, before)
})
rpc.handle('exchange.central', () => open().centralExchanges())
rpc.handle('exchange.clearCentral', () => {
  open().clearCentralExchanges()
  return null
})
rpc.handle('chat.forget', (params) => {
  open().forgetChat((params as { chat: string }).chat)
  return null
})
rpc.handle('notify', (params) => {
  const { at, source, text } = params as { at: number; source: string; text: string }
  return open().notify(at, source, text)
})
rpc.handle('notifications', (params) => open().notifications((params as { limit: number }).limit))
rpc.handle('markRead', (params) => open().markRead((params as { ids: number[] }).ids))
rpc.handle('unread', () => open().unread())
rpc.handle('watch', (params) => open().watch(params as Observation))
rpc.handle('watch.read', (params) => open().readWatch((params as { task: string }).task))
rpc.handle('watch.commit', (params) => {
  open().commitWatch(params as Observation)
  return null
})
rpc.handle('taskRun.record', (params) => open().recordTaskRun(params as NewTaskRun))
rpc.handle('taskRun.read', (params) => open().taskRuns(params as TaskRunQuery | undefined))
rpc.handle('taskState.get', (params) => open().getTaskState((params as { taskId: string }).taskId))
rpc.handle('taskState.save', (params) =>
  open().saveTaskState(params as Partial<Omit<TaskMemoryState, 'taskId'>> & { taskId: string; updatedAt: number }),
)
rpc.handle('taskState.clearNote', (params) => {
  const { taskId, updatedAt } = params as { taskId: string; updatedAt: number }
  return open().clearTaskNote(taskId, updatedAt)
})
rpc.handle('taskState.markRead', (params) => {
  const { taskId, readAt } = params as { taskId: string; readAt: number }
  return open().markTaskRead(taskId, readAt)
})
rpc.handle('taskState.unread', () => open().taskUnreadCounts())
rpc.handle('task.forget', (params) => {
  open().forgetTask((params as { taskId: string }).taskId)
  return null
})
rpc.handle('exchange.latestNonTask', (params) => open().latestNonTaskExchangeId((params as { chat: string }).chat))
rpc.handle('usage.record', (params) => {
  open().recordUsage(params as UsageRecord)
  return null
})
rpc.handle('usage.read', (params) => open().usage((params as { day: string }).day))
rpc.handle('stats', () => open().stats())
rpc.handle('compact', () => {
  open().compact()
  return open().stats()
})
rpc.handle('shutdown', () => {
  store?.close()
  store = null
  // Let the reply go before the process does.
  setTimeout(() => process.exit(0), 50)
})
