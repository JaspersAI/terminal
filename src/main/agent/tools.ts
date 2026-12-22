import { LOOP_EXCLUDED_TOOLS, ORCHESTRATOR_TOOLS } from '../../shared/loops/loops'
import { allowedTaskToolNames } from '../../shared/tasks/tasks'
import { TASK_NOTE_MAX } from '../../shared/tasks/runs'
import { askForUnsetKey } from '../actions'
import { browserTools } from './tools/browser'
import { buildTools } from './tools/build'
import { cellsTools } from './tools/cells'
import { conversationTools } from './tools/conversation'
import { storeTools, sourceTools } from './tools/data'
import { exportTools } from './tools/export'
import { loopsTools } from './tools/loops'
import { gridTools } from './tools/grid'
import { installTools } from './tools/installs'
import { memoryTools } from './tools/memory'
import { publishTools } from './tools/publish'
import { settingsTools } from './tools/settings'
import { shellTools } from './tools/shell'
import { skillTools } from './tools/skills'
import { stateTools } from './tools/state'
import { tasksTools } from './tools/tasks'
import type { Tool, ToolContext } from './tools/types'
import { webTools } from './tools/web'

/** The fixed tools, composed by responsibility. Dynamic catalogs are read again each round. */
const TOOLS: Tool[] = [
  ...cellsTools,
  ...memoryTools,
  ...conversationTools,
  ...stateTools,
  ...browserTools,
  ...installTools,
  ...publishTools,
  ...settingsTools,
]

/**
 * Rebuilt each round because plugins, connections, and skills can change between calls, because the
 * shell is there only while pro mode is on, as is what a task says of its commands, and web search
 * only while a search provider is set — otherwise the model is never told they exist — and because
 * the grid tools carry the workspace's own grid size in their schemas.
 */
export function allTools(context?: ToolContext): Tool[] {
  return [
    ...gridTools(context),
    ...TOOLS,
    ...tasksTools(),
    ...skillTools(context),
    ...storeTools(),
    ...sourceTools(askForUnsetKey),
    ...webTools(),
    ...exportTools(context),
    ...shellTools(context),
    ...buildTools(context),
    ...loopsTools(context),
  ]
}

const NOT_A_LOOPS = new Set<string>(LOOP_EXCLUDED_TOOLS)

/** What a loop's agent may call: every tool of the families, less what is the window's. Its tools refuse another loop's tiles themselves. */
export function loopTools(context: ToolContext): Tool[] {
  return allTools(context).filter((tool) => !NOT_A_LOOPS.has(tool.name))
}

const THE_ORCHESTRATORS = new Set<string>(ORCHESTRATOR_TOOLS)

/**
 * What the orchestrator may call of the tool families, the ones named for it. The tools that hold
 * loops are added where it is run (`router.ts`).
 */
export function orchestratorTools(context: ToolContext): Tool[] {
  return allTools(context).filter((tool) => THE_ORCHESTRATORS.has(tool.name))
}

/**
 * Lean, fail-closed toolset for a scheduled LLM task run:
 * - Always offers cross-room read/search, store/source/web reads, and `update_task_note`.
 * - NEVER offers router handoff tools (`update_room`, `create_room`, etc.), layout/settings/install/task-management tools.
 * - Offers `VIEW_TOOLS` (`place_view`, `set`, `use_browser`, `remove_element`) ONLY when `targetRoomId`
 *   is explicitly bound AND `context.loop === targetRoomId`, so `ownTile` is strictly fail-closed.
 */
export function taskTools(
  context: ToolContext,
  options: { targetRoomId?: string; onNote?: (note: string) => void } = {},
): Tool[] {
  const allowed = allowedTaskToolNames(options.targetRoomId, context.loop)
  // Always compose read_room/search_rooms regardless of `context.loop` (which confines writes only).
  const crossRoomReads = loopsTools(undefined)
  const pool = [...allTools(context), ...crossRoomReads]
  const seen = new Set<string>()
  const picked: Tool[] = []
  for (const tool of pool) {
    if (seen.has(tool.name) || !allowed.has(tool.name)) continue
    seen.add(tool.name)
    picked.push(tool)
  }
  if (options.onNote) {
    const saveNote = options.onNote
    picked.push({
      name: 'update_task_note',
      description: `Saves a concise working-memory note (at most ${TASK_NOTE_MAX} characters) for this task's next run so recurring checks remember prior findings and do not repeat alerts.`,
      parameters: {
        type: 'object',
        properties: {
          note: {
            type: 'string',
            description: 'Short summary of key findings, identifiers, or thresholds already reported.',
          },
        },
        required: ['note'],
      },
      async run(input) {
        const text = typeof input.note === 'string' ? input.note.trim().slice(0, TASK_NOTE_MAX) : ''
        saveNote(text)
        return text ? `Saved task note (${text.length} chars).` : 'Cleared task note.'
      },
    })
  }
  return picked
}

/** A tool by name, among both agents' tools: what a task's one call is made with. */
export function findTool(name: string): Tool | undefined {
  return allTools().find((tool) => tool.name === name)
}
