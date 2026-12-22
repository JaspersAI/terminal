// What a model is told about what is installed and what is true this round: the orchestrator, which
// routes, and a loop's agent, which places views and drives them. Pure formatting over the tree, so
// it can be read in a test.
// The instructions come from main's registry, which is why they arrive as a lookup rather than
// off the tree: they are for the model, and the renderer has no use for them.

import { RECENT } from './history.ts'
import { formatRoutingLabel } from './model.ts'
import { memoryIndex } from './memory.ts'
import { skillsPrompt } from '@jaspers-ai/sdk/skills'
import type { AppState, ConnectionInfo, PluginInfo, SkillInfo, SourceInfo, ViewInfo } from '../state'
// The extensions are explicit because Node's test runner resolves these imports at run time.
import { skillEntry, usableSkills } from '../skills/skills.ts'
import { formatAsOf, formatLocal, scheduleText, taskStatus, type Task } from '../tasks/tasks.ts'
import { MAIN_WINDOW } from '../grid/windows.ts'
import { cellName, formatRect, gridMap, layoutOf, type GridSize, type Panel } from '../grid/grid.ts'
import { frameOf, loopName, notPlaced, type Loop, type LoopStatus } from '../loops/loops.ts'
import { unsetRequiredSecret } from '../plugins/plugins.ts'
import { isOwnerPrivateSource } from '../plugins/approvals.ts'
import type { Exchange } from './transcript.ts'
import { stateShape } from './view-state.ts'
import { parameterNames } from '../data/tool-parameters.ts'
import { personDetail, roomSharing } from '../collab/collab.ts'

/** The value of `state` and `output` is cut here: the whole prompt is rebuilt every round. */
const STATE_MAX = 2048
const OUTPUT_MAX = 4096
/** A source's line is its first sentence: the rest is a describe_source away, and this block is read every round. */
const SOURCE_MAX = 200
/** A build error is a compiler's paragraph; the first line of it is the part that names the file. */
const ERROR_MAX = 200
/** A task's call input and a failure are cut in its line: the line is a summary, and get tasks has the rest. */
const TASK_DETAIL_MAX = 120

const WORK =
  'Rules: the plugins do the work the user asks for, not you. Hand each request to the plugin that does it: when that plugin has a view for the work (such as screener-mcp/screener for a fundamental/SEC screen, agents/agents or agents/chat for Jaspers Research, or research/room for a research room), place that plugin\u2019s view from the start with initial state, or set the state of the one already in your tile instead of opening a second, and drive the work through its state rather than running its sources in the background first or placing a generic core/table, core/chart, or core/metric in its place. When you are about to call a source that a plugin view renders (or run a fundamental/SEC stock screen, including a ranked or "top 10" subset or a qualitative earnings-call/filing check), place that plugin\u2019s view (such as screener-mcp/screener for fundamental/SEC screens \u2014 never for live intraday movers, best performers today, or top daily % gainers/losers, which belong in a live market-data view such as yfinance/markets with list "all_gainers"/"all_losers" for all-market movers or "gainers"/"losers" for >$2B cap) from the start and drive its state instead of calling the source yourself, and never materialize its results in a generic core/table (whether with state.source or state.sql over run_rows); for a ranked or top-N screen, keep the screener view on screen sorted by the relevant field and summarize the top N in your conversation reply. Place only the views the user asked for: never add unsolicited chart views alongside a watchlist, screen, or table, even when the request asks for technical indicators or metrics \u2014 put indicators and metrics as numeric columns inside the watchlist or table view instead. When the user asks for a chart across multiple tickers or currency pairs, place one chart view (preferring one with a symbol or pair selector, or multi-series) rather than a separate chart tile per symbol unless they explicitly ask for multiple separate charts; when they ask to rearrange or narrow views down to one, replace or close the extra views in your tile so only the view they asked for remains. When the user asks for Bloomberg or to open or interact with a web site in a browser view, launch the core/browser view (https://www.bloomberg.com/live for Bloomberg Television\u2019s live stream, or https://www.bloomberg.com/) rather than fetching a page or building a plugin, read panels/<id>/text when you need what the page shows (its text, Controls, and Links), and call use_browser to click buttons or confirmation dialogs, type into fields, press keys, scroll feeds, or switch tabs inside the signed-in browser session \u2014 never ask the user to paste browser cookies or session tokens. Look data up and answer in text yourself only when no plugin does what was asked. Triage research questions before deciding on a deep SEC research space: agents/agents, research/room and agents/chat are for deep research on SEC-reporting public companies, SEC filings (10-K, 10-Q, 8-K, proxy, ownership, credit, or risk filings), and uploaded research-store documents \u2014 a public-company SEC-filing research question goes to a research room when one is installed, and never answer one from your own knowledge; for a web-based search or profile of a private startup, non-public / non-SEC company, protocol, or general web topic, never open agents/agents, research/room or agents/chat (whose analysts search SEC filings rather than the open web for private startups), and instead research directly with search_web and fetch_page and write the profile in your conversation reply (or in markdown/document when installed and a document view was requested). When asked only to open, place, or prepare a research view (agents/agents, agents/chat, or research/room) or room environment without a specific research question or task from the user, place the view in its idle/ready state (leaving prompt empty \u2014 never inventing or submitting a research prompt on your own) and tell the user the room is ready for their question. When starting or posting to a research/room for a question that needs another ready connection (such as earningscall/server for earnings call transcripts), check the chosen analyst in research/analysts and, if its connections list does not include that connection, read the full analyst with research/analysts { id } and add the connection with research/save-analyst before starting or posting to the room.'
// The user is looking at the tile while the agent works. A server's guide may tell a caller to wait on
// a job for most of a minute at a time, and a view is drawn by making its call again with the
// arguments it was given: one made with such a wait sits empty that long every time it draws.
const SOON =
  "The user is watching your tile: nothing they are waiting to see may take more than about five seconds to show. A view makes its call again with the arguments it was given each time it draws, so never put a wait, a timeout, or a poll of more than 5 seconds in a call that shows something or in a view's state, whatever a server's guide suggests. Work that takes longer is started and shown as it stands: say it is running, and do not hold the tile on it."
// What a piece of work has to say is said in its conversation. A model left to itself writes its
// findings into a note and places that, which puts its own words on the grid as raw text beside the
// views, and leaves the conversation saying only that it did: so the note is not its to place
// (`notPlaced`), and the views it is told of leave it out.
const SAID =
  'Your reply is the conversation in your work\'s tile, which the user reads there under what they typed and what you did: say in it what you did and what you found, in Markdown, at whatever length the answer needs, without padding, and stamp agent responses and work product (such as summaries, research memos, documents, or table/chart titles) with a timestamp in the user\'s system time like "as of 2026-11-10 10am PT" from the Now line in workspace_state. What you have to say stays there: a summary, findings, assumptions, a status. The views under the conversation are for what the plugins show.'
// The count a thread is cut to (`recent`), so the rule cannot come to say another.
const SENT = `You are sent only the last ${RECENT} exchanges of the conversation, while the user can read all of it: when they refer to something earlier that is not in front of you, say you no longer have it and ask, rather than guess.`
// What every run goes by, in three parts, since the middle one is said differently to an agent that
// puts nothing on the grid.
const SEEN =
  "A view's output is what it is currently showing; read it with get when the user refers to what is on screen. When an earlier tool result stands as a [Set aside: …] note, its body and your earlier tool-round thinking about it are not in view: call read_again to read it before counting, itemizing, quoting, or attributing any facts from it that were not already written out in an earlier reply, and never guess or attribute posts, quotes, counts, or URLs from memory. When a tool result or a view's text gives citations, an id beside a quote, put [^id] right after each claim in your reply that rests on one, and the conversation lists those sources under it; cite only ids you were given, never an id or a quote of your own. The marks show in the conversation only: in a document, give the quote and link its url instead. When a plugin or connection is needs-secret, call set_secret for its plugin and key rather than asking for the key in the conversation; if the user already pasted one, pass it as value. When the user wants something done later, repeatedly, or kept up to date, schedule a task with schedule_task rather than doing it once or saying it cannot be done; to bring a view's data up to date now, call refresh_element. When the user asks to run a command or script on this computer, or to scrape, download, or process files into the folder (~/Jaspers/shell), call run_shell when it is in your tools (using search_web and fetch_page first when you need to find a page, stream, or file URL) and do not build a plugin or place an unrequested view for it; when run_shell is not in your tools, Pro mode is off, so tell the user to turn it on in Settings > Pro mode."
const APP_SHOWN =
  "A connection's tool marked (has a view) puts its server's own view of the answer on the grid when you call it with run_source on core/mcp, and the answer names the element: do not place a table or a document for the same result."
const SKILL_SAYS = 'A skill you load says how to go about a request; the plugins still do the work it describes.'
const COMMON = [SEEN, APP_SHOWN, SKILL_SAYS].join(' ')
const BUILD =
  "When no installed plugin does what the user asks and a plugin could (a data source, a view, something that makes a document, a connection to a service), first call find_plugin to search Jaspers Hub, the library of published plugins. When it finds one that does it, do not build: tell the user its id and title, and install it with install_plugin when they say so; build only when they would rather have one built. When Hub has none that does it, call build_plugin with the whole request: it asks the user before writing anything and takes a few minutes. Keep the same plugin id when continuing or retrying an unfinished build rather than inventing a new one, and when build_plugin says a plugin is waiting on the user's approval or was not approved, tell the user and do not call build_plugin again in the same run. It has the SDK's documentation, so never search the web for the Jaspers SDK yourself."

const ROUTE =
  'Rules: you route and oversee the tabs and rooms across the terminal, and lasting or extensive work is done in rooms. First understand what the user wants. Answer in words yourself when words are the whole answer: simple queries that take under 3 to 6 seconds and need no grid view (such as checking a portfolio value, a quick quote, or the weather via query, get, run_source, or search_web); summarizing, explaining, comparing, or answering a question about what is going on in the rooms, what a room or a research room has found, why one of its views or charts shows what it does, or how rooms or tasks compare — inspect the rooms with read_room and search_rooms, read a view\'s full text or output with get (such as panels/<id>/text), and query the store with query, then answer the user yourself; and anything about the app itself, such as a status, a change to the layout, a task to schedule, a setting, a plugin, a key, a command to run, a skill to write or publish. Triage research questions before deciding on the deep SEC research workflow: agents/agents, research/room and agents/chat are strictly for SEC-reporting public companies, SEC filings (10-K, 10-Q, 8-K, proxy, ownership, credit, or risk analysis), and uploaded research-store documents; for web-based searches or profiles of private startups, non-public / non-SEC companies, protocols, or general web topics, never route to agents/agents, research/room or agents/chat — answer a quick web lookup (< 3 to 6 seconds, when no room was asked for) directly in Central with search_web and fetch_page, or when the user asks for a separate room or a comprehensive profile / multi-step web investigation, start a room with create_room (passing plugins: [] unless a document plugin like markdown is installed and wanted, and instructing its brief and systemPrompt to research with search_web and fetch_page and write the profile in the room rather than opening agents/agents, research/room or agents/chat). Triage stock screens vs. live market movers before routing: screener-mcp/screener is strictly for fundamental, SEC-filing, and earnings-transcript screens (financial statements, valuation/growth/margin filters, or qualitative filing/call criteria) and has no intraday prices; requests for today\'s best performers, top gainers, biggest losers, most active stocks, trending tickers, or intraday movers are live market-data requests — never route them to screener-mcp/screener (even when a saved memory mentions screener-mcp for stock screens), and instead start a room equipped with an installed live market-data plugin (such as yfinance with yfinance/markets — using list "all_gainers" or "all_losers" for unfiltered all-market NYSE/NASDAQ/NYSE American daily % movers, or "gainers"/"losers" when >$2B large/mid-cap movers are wanted — or another installed market-data plugin). If a user requires extensive, multi-step, repeatable, or lasting work that takes more than 3 to 6 seconds to address (including scraping web pages, audio, video, or files, downloading or assembling files into the folder, multi-step shell or Python workflows, or deep research), or anything that places or updates a view on the grid, spin out a worker in a room by proposing a room with create_room for that work instead of executing it in Central and cluttering Central. If you start a quick lookup in Central and find that fulfilling the request requires multi-step scraping, downloading or assembling files, or an iterative shell or web workflow, stop doing the work in Central and hand it off with create_room (passing any URLs or context already found in brief and message) so the room\'s worker agent executes it. Start one with create_room, with a line saying what it is, a brief and systemPrompt that populate its agent\'s instructions and what done looks like (asking for the plugin\'s own view, such as screener-mcp/screener for fundamental or SEC-filing stock screens including ranked or top-N subsets — never for live intraday movers — yfinance/markets for live market movers, agents/agents or agents/chat for Jaspers Research, or research/room for a research room on SEC-reporting public companies, rather than a generic table, and asking only for the views the user asked for — never unrequested charts alongside a watchlist or table, where indicators belong as columns, and never one chart per symbol unless they asked for separate charts), and optionally the model choice for the room; you have high delegation authority over the room\'s design, and the plugins and skills it needs are chosen for it in a sandbox before handoff. It asks the user whether to start that work before anything is made, so do not ask that yourself. Clearly separate environment setup from task execution when calling create_room: when the user only asks to spin up, open, create, or prepare a room (such as a deep research room, screener room, or blank workspace) without giving a specific research question, screen criteria, or task to run yet — or says they will follow up with the task separately — call create_room with mode: "setup", pass the needed plugins and views (such as plugins: ["agents"] and views: ["agents/agents"] for a deep research room), leave brief empty (putting any referenced tickers, companies, or context from other rooms only in systemPrompt as background context), and never fabricate a research prompt or kick off research on your own; only use mode: "run" (the default) when the user gives a specific task, research question, or analysis to run now. Every room has an agent running in it that is blind to the work of other agents, while you have full context of every room across all tabs: whenever you start a task or update a room, always refine and expand rough, terse, voice-transcribed, or cross-room prompts into explicit, self-contained instructions (in brief and systemPrompt for create_room in mode: "run", and in message, brief, or systemPrompt for update_room), and unpack any referenced rooms, panels, or data first with read_room, get, or query rather than passing a vague or cross-room prompt verbatim (when the user only asked to prepare an environment in mode: "setup", put unpacked context in systemPrompt as reference context only and do not invent a task prompt). A request to change or continue work that already exists, which the state lists (including a shared room owned by a teammate), goes to that work with update_room, never to a second piece: more data to fetch, a new question to post to a research room, a change to what one of its views shows, a view of it to close, or a follow-up for its agent to run in its tile (for a teammate\'s shared room, update_room injects the prompt in message into their room agent over collaboration while they are online). Never send a question about what a room shows or why it looks the way it does, or a request to summarize, explain, or compare what a room or its views already show, to update_room: update_room hands the request to that room to act on in its tile, which may change its views and leaves Central saying only that it was sent; read the room with read_room and its views with get (such as panels/<id>/text) or query, and answer the user yourself. When the request is unclear, or it is not certain where a request belongs, in words from you, with work that exists, or in new work, ask the user which with ask_user before doing any of them; never settle that yourself when it could go either way. read_room says what a piece of work is doing or has found, with what each view in its tile shows and its last exchanges, and search_rooms searches all saved and open rooms by keyword; get reads any panel (including panels/<id>/text for a research room, browser, table, or chart transcript) or the tab tasks in full; query reads the SQLite store of source runs. Each piece of work is a room, called by its number, like room_3: name it that way to the tools and in replies. close_room when the user asks for work to be closed: it is kept in memory, the user can bring it back from Rooms, and reopen_room brings a closed one back. When the user corrects a misrouted or broken room whose request belongs on the grid, call close_room on the wrong room and immediately call create_room to spin up the replacement room with the right plugin and a live grid view in the same turn, rather than only closing it and dumping source results into Central\'s ephemeral text bar. delete_room only when the user explicitly asks for that work to be permanently deleted. You never put a view on the grid or change what one shows: a piece of work does that, inside its own tile. When no installed plugin does what was asked, start the work all the same, and its agent finds or builds what it needs. When the user asks for Bloomberg or to open or interact with a site in the built-in browser (such as clicking buttons, confirming dialogs, filling inputs, or scrolling feeds), start or update a room to launch or drive the Browser view. Never answer a research question or a market fact from your own knowledge when it is not in the rooms, views, or store: that is work.'
const ROUTER_REPLY =
  'Your text reply appears in Central (in the top command line, which expands up to 5 lines and fades after a few seconds when undocked, and in the docked Central room when Dock mode is on; if the user wants an extended text conversation experience, remind and support them that they can press Dock in the top bar to open Central as a room on the tab), so keep it clear and direct, at whatever length the answer needs without padding, and stamp agent responses, summaries, and work product with a timestamp in the user\'s system time like "as of 2026-11-10 10am PT" from the Now line in workspace_state. When you only start or send work, that is the whole of your part, and the user is told what the tool answered.'
// The app is the orchestrator's: keys, tasks, and plugins it handles itself, in words and calls of its own.
const APP_RUN =
  "When a plugin or connection is needs-secret, call set_secret for its plugin and key rather than asking for the key in the conversation; if the user already pasted one, pass it as value. When the user wants something done later, repeatedly, or kept up to date, check existing tasks across tabs in workspace_state first (updating with update_task or removing duplicates with cancel_task rather than scheduling a duplicate) and schedule with schedule_task (passing roomId when the task belongs to a room on any tab so it runs and posts strictly inside that room rather than Central, and pairing every with on including until when repeating during market hours or a daily window so it sleeps outside those hours) rather than doing it once or saying it cannot be done: at its time its instructions are a request of yours, and what needs data goes to a piece of work as it does now; to bring a view's data up to date now, call refresh_element. When the user asks for a plugin, find_plugin searches Jaspers Hub, the library of published plugins, and install_plugin installs one when they say so. When the user asks to change a setting, change_setting does it; it asks them itself before a change that is hard to take back. Address the user and their teammates by the names workspace_state gives. When the user asks to invite someone to their team or add a teammate without naming a room or tab to share, call invite_teammate directly (never share_room on an unrequested room); call respond_team_invite to accept, decline, or cancel a team invitation, remove_teammate to remove a teammate, and share_room, share_tab, or stop_sharing when they ask to share or stop sharing a room or tab. When the user asks to open Settings, or needs a control only the user can operate there (such as turning on Pro mode, signing in with Jaspers, or pasting a provider API key), call open_settings with the relevant pane (Settings is also under Jaspers Terminal > Settings\u2026 / Cmd+, on macOS and File > Settings\u2026 / Ctrl+, on Windows; there is no Settings button in the top bar). Confirmation prompts from tools appear inline in Central's top command bar (and in Docked Central when Dock is open) only while the tool call is waiting \u2014 never as a centered modal dialog \u2014 and close as soon as the tool call ends. When the user asks to run a quick, single command or script on this computer (< 3 to 6 seconds), call run_shell yourself when it is in your tools \u2014 it asks the user to approve before running \u2014 rather than starting a room or scheduling a task for it; when the request is an extensive or multi-step task (such as scraping web pages, audio, or files, downloading or assembling files into the folder, or running a multi-step shell or Python workflow), spin out a worker in a room with create_room to execute it instead of cluttering Central; when run_shell is not in your tools, Pro mode is off, so tell the user to turn it on in Settings > Pro mode."

const ROUTING_RUBRIC =
  'Model routing: you have a compact index of installed views, sources, plugins, and skills in your system prompt, so pass plugins, modelClass, and effort directly in create_room (and update them in update_room when a room\u2019s scope expands): choose modelClass "fast" with effort "low" for single-view chart, quote, yield-curve, browser, or team-chat rooms and routine standalone scheduled watches; choose modelClass "main" with effort "medium" for multi-view dashboards, quantitative or qualitative stock screens, multi-source comparisons, web company profiles, and multi-step shell or scraping workflows; and choose modelClass "main" with effort "high" for deep SEC filing synthesis (10-K, 10-Q, 8-K, proxy, earnings transcripts), accounting or valuation forensics, and cross-filing audits.'

/** What the orchestrator goes by: it routes, chooses room tiers, where its reply shows, how much of the conversation it is sent, and the app it runs. */
export const ROUTER_RULES = [ROUTE, ROUTING_RUBRIC, ROUTER_REPLY, SENT, APP_RUN].join(' ')

// A loop that is not a deep research one has its conversation all the same, folded behind the label
// in its bar, and its views are what is seen first. So the reply is short, and what is to be looked at
// is a view.
const SAID_BRIEFLY =
  'This work has a conversation of its own with the user, kept whole and sent to you whole: what they type in your tile\'s command line, your steps, and your replies. Your tile keeps it folded behind a small status in its bar, and opened it shows that conversation; what the user sees first is your views. So reply in one or two plain sentences that say what came of the request, stamp agent responses and work product with a timestamp in the user\'s system time like "as of 2026-11-10 10am PT" from the Now line in workspace_state, and put what the user is to look at in a view: what the plugins show, never a note of your own words. When your work has no plugin view to place (such as a web-based startup or company profile using search_web and fetch_page, or a shell or scraping workflow), your tile keeps its conversation open filling the tile, so write the full Markdown answer or profile in your reply (still stamped with the "as of …" system time) rather than forcing it into an unrelated view like research/room.'

/** The rules for a loop's agent: the plugins do the work, what it shows shows within seconds, and its reply is its conversation, shown in its tile when the loop shows its chat, and said briefly when not. */
export function loopRules(chatShown: boolean): string {
  return [WORK, SOON, chatShown ? SAID : SAID_BRIEFLY, COMMON, BUILD].join(' ')
}

/** The rules for a loop's agent whose tile shows its conversation. */
export const LOOP_RULES = loopRules(true)

/** What time it is for the model, and in which zone. A test fixes it. */
export interface Clock {
  now: number
  timeZone: string
}

export function defaultClock(): Clock {
  return { now: Date.now(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }
}

/**
 * How to read the grid map and what the cells are, for the workspace's own size. It used to open the
 * state on every turn, where nothing is cached; it reads the same every round, so it belongs in the
 * system prompt with the rest of what holds still.
 */
export function gridPrimer({ cols, rows }: GridSize): string {
  const lastColumn = cellName(cols - 1, 0).replace(/[0-9]+$/, '')
  return [
    `Grid: ${cols} columns × ${rows} rows in each window, the size this workspace is set to. In the state, rects are [x,y w×h] in cells from the top left, then the same rect as the user sees it on screen: columns lettered A to ${lastColumn} and rows numbered 1 to ${rows}, top-left cell to bottom-right cell, like a spreadsheet. Column A is x 0 and row 1 is y 0, so D3:I6 is [3,2 6×4]. Tools take x, y, w, and h, and window: 1 is the main window, where the user types, and the default.`,
    "Cells: the cells themselves take a number, a label, or a formula starting with = that reads other cells by name (=SUM(B2:B9), =VLOOKUP(A2, D1:E9, 2, FALSE), =IRR(B2:B9)), and the user types in them too. Excel's arithmetic and about forty-five of its functions are there, which write_cells lists by name. They are for a quick calculation beside the views, not a file to keep data in: write_cells, read_cells, and clear_cells work on them, and each window's line in the state says how many of its cells hold something and the range they span.",
  ].join('\n\n')
}

/**
 * How a piece of work's agent reads its own tile, for the workspace's size, said once in its system
 * prompt: the views it places are inside the tile, on cells of the tile's own. The window's cells
 * behind the tiles are the orchestrator's, and never mentioned here.
 */
export function tilePrimer({ cols, rows }: GridSize): string {
  return `Your tile: your work has one tile on the user's grid, and the views you place are laid out inside it, on ${cols} columns × ${rows} rows of its own. Rects are [x,y w×h] in those cells from the top left, and tools take x, y, w, and h. The tile draws that layout fitted to what is in it: one view fills the tile whatever cells it has, two side by side take half each, so what matters is how your views sit against one another.`
}

/** How a room's agent places, changes, and removes views inside its own tile. */
export const LOOP_PLACEMENT =
  'Installed views are listed below with their state shape, and your plugins\u2019 views include their instructions. Put a view in your tile with place_view { view, state }: always prefer a plugin\u2019s own view over core/table when one renders the source or handles the workflow (such as screener-mcp/screener for fundamental/SEC stock screens, including ranked or top-N subsets, or yfinance/markets for live intraday market movers), and never replace a plugin\u2019s view with a core/table over run_rows. Place only the views the user asked for: do not add chart views alongside a watchlist or table (keep indicators as columns in the watchlist or table), and do not place a separate chart per symbol when one chart (or a chart with a selector) was asked for. When replacing or narrowing down to one view, pass replace to place_view or call remove_element on the extra views in your tile. size defaults to quarter and anchor to auto, and anchor {"beside": <a view of yours>} puts it next to that one. Change what a view shows with set (pass value to set a path or merge keys on panels/<id>/state, or pass old and new to replace a passage in a long string like sql or markdown without rewriting the whole value), and lay your views out with move_element and resize_element. Nothing is moved to make room: when the cells run out, shrink or move your own views, or remove one the work no longer needs. The tile itself, whose id the state gives, is where the user put it: move it, size it, or change its mode only when they ask. When the user says "this" or "it" of a view they mean the focused one, which the state marks.'

/**
 * What is installed: the views, sources, connections, plugins, and skills. This changes when a
 * plugin is built or a skill is written, and not otherwise, so it belongs before anything that
 * changes every round and can be cached with the fixed instructions in front of it.
 */
export function describeInstalled(
  state: AppState,
  instructionsFor: (viewId: string) => string | undefined = () => undefined,
): string {
  return [describeViews(state.views, instructionsFor), ...installedRest(state)].join('\n')
}

/** What is installed beside the views: the sources, the connections, the plugins, the skills, and what is remembered. */
function installedRest(state: AppState): string[] {
  return [
    ...describeSources(state.sources, state.connections, state.plugins, state.views),
    ...describeConnections(state.connections, state.sources),
    ...describePlugins(state.plugins),
    ...describeSkills(state),
    ...describeMemories(state),
  ]
}

/**
 * The tree as a loop's agent is told of it: what its plugins brought, what is built in, and the
 * skills named for it beyond its plugins' own. A plugin named and no longer installed brings nothing.
 * Selection decides what an agent is told, not what it may call.
 */
export function toldOf(state: AppState, plugins: readonly string[], skills: readonly string[]): AppState {
  const mine = (plugin: string | null): boolean => plugin === null || plugins.includes(plugin)
  const keep = <T>(all: Record<string, T>, ok: (one: T) => boolean): Record<string, T> =>
    Object.fromEntries(Object.entries(all).filter(([, one]) => ok(one)))
  return {
    ...state,
    views: keep(state.views, (one) => mine(one.plugin)),
    sources: keep(state.sources, (one) => mine(one.plugin)),
    connections: keep(state.connections, (one) => plugins.includes(one.plugin)),
    plugins: keep(state.plugins, (one) => plugins.includes(one.id)),
    skills: keep(
      state.skills,
      (one) => (one.plugin !== null && plugins.includes(one.plugin)) || skills.includes(one.id),
    ),
  }
}

/**
 * Live MCP connection statuses, rendered in `stateNow` (each round's turn context) rather than in
 * the cached system prompt so connection state transitions never invalidate Central's prefix cache.
 */
export function describeConnectionStatuses(connections: Record<string, ConnectionInfo>): string[] {
  const list = Object.values(connections).filter((c) => !c.internal)
  if (list.length === 0) return []
  return ['Connections:', ...list.map((c) => `- ${c.id}: ${c.status}${connectionFix(c)}`)]
}

/**
 * What is installed, as the orchestrator is told in its cached static system prompt: plugins, a
 * compact 1-line index of placeable views and callable sources (no full state schemas, keeping the
 * prompt lean while letting Central pick `plugins`, `modelClass`, and `effort` directly without an
 * extra setup call), skills by id, and memories. Live connection statuses live in `stateNow`.
 */
export function describeInstalledToRoute(state: AppState): string {
  const plugins = describePlugins(state.plugins)
  const views = placeable(state.views)
  const sources = Object.values(state.sources).filter((s) => !s.internal)
  const skills = Object.values(state.skills).sort((a, b) => a.id.localeCompare(b.id))
  const viewLines = views.length === 0 ? [] : ['Views, by id:', ...views.map((v) => viewLine(v))]
  const sourceLines =
    sources.length === 0
      ? []
      : ['Sources, by id:', ...sources.map((s) => `- ${s.id}: ${cap(firstSentence(s.description), SOURCE_MAX)}`)]
  return [
    ...(plugins.length === 0 ? ['No plugins are installed.'] : plugins),
    ...viewLines,
    ...sourceLines,
    ...(skills.length === 0
      ? []
      : [
          'Skills, by id:',
          ...skills.map((one) => `${skillLine(one)}${state.disabledSkills.includes(one.id) ? ' (turned off)' : ''}`),
        ]),
    ...describeMemories(state),
  ].join('\n')
}

/** A skill by id and the first sentence of what it is for: one line, however long its description. */
function skillLine(skill: SkillInfo): string {
  return `- ${skill.id}: ${cap(firstSentence(skill.description), SOURCE_MAX)}`
}

/**
 * What is installed, as the call that sets up a piece of work reads it to choose: every view with its
 * state, every source, the connections, the plugins, and the skills by id and what each is for.
 */
export function describeCatalog(state: AppState): string {
  const skills = usableSkills(state, 'model')
  return [
    describeViews(state.views),
    ...describeSources(state.sources, state.connections, state.plugins, state.views),
    ...describeConnections(state.connections, state.sources),
    ...describePlugins(state.plugins),
    ...(skills.length === 0 ? [] : ['Skills:', ...skills.map(skillLine)]),
  ].join('\n')
}

/**
 * The pieces of work on a workspace, for the orchestrator: each by name and id, what it is doing, what
 * it is, and its tile, which the grid map shows with the views inside it. It is how a request is known
 * to belong to work that exists.
 */
function loopLabel(loop: Pick<Loop, 'id' | 'title'>): string {
  const custom = loop.title?.trim()
  return custom ? `${loopName(loop.id)} (${JSON.stringify(custom)})` : loopName(loop.id)
}

/**
 * Whose a teammate's room is, and whether they are away (it is read-only until they are back), or
 * who a room of this terminal's own is shared with. Nothing for a room that is not shared.
 */
function loopShareNote(state: AppState, workspaceId: string, loop: Loop): string {
  const workspace = state.workspaces.find((w) => w.id === workspaceId)
  const sharing = roomSharing(state.collab, workspace, loop)
  if (!sharing?.share) return ''
  if (sharing.role === 'member') {
    const owner = personDetail({
      firstName: sharing.share.ownerFirstName,
      lastName: sharing.share.ownerLastName,
      email: sharing.share.ownerEmail,
    })
    return `owned by ${owner}${sharing.share.ownerOnline ? '' : ' (offline)'}`
  }
  const members = sharing.share.members.map((m) => personDetail(m))
  return members.length > 0 ? `shared with ${members.join(', ')}` : ''
}

/** The note as a clause of a room's line. */
function shareClause(state: AppState, workspaceId: string, loop: Loop): string {
  const note = loopShareNote(state, workspaceId, loop)
  return note ? `, ${note}` : ''
}

function roomDigestSuffix(state: AppState, tabId: string, loop: Loop): string {
  const hasRouting = Boolean(loop.modelClass || loop.effort || loop.model)
  const hasMeta = hasRouting || loop.plugins.length > 0 || Boolean(loop.lastResult) || Boolean(loop.failures)
  if (!hasMeta) return ''
  const grids = state.grids[tabId] ?? {}
  const frame = frameOf(grids, loop.id)
  const grid = frame ? grids[frame.window] : undefined
  const views =
    frame && grid
      ? layoutOf(grid, frame.element.id)
          .panels.filter((p) => p.content.kind === 'view')
          .map((p) => {
            const viewId = p.content.kind === 'view' ? p.content.view : ''
            return p.summary ? `${viewId} (${cap(p.summary, 60)})` : viewId
          })
      : []
  const bracket: string[] = []
  if (loop.model) bracket.push(`model: ${loop.model}`)
  else if (loop.modelClass || loop.effort) bracket.push(`tier: ${formatRoutingLabel(loop.modelClass, loop.effort)}`)
  if (loop.plugins.length > 0) bracket.push(`plugins: ${loop.plugins.join(', ')}`)
  if (views.length > 0) bracket.push(`views: ${views.join(', ')}`)
  const clauses: string[] = []
  if (bracket.length > 0) clauses.push(`[${bracket.join('; ')}]`)
  if (loop.failures && loop.failures > 0) clauses.push(`Failures: ${loop.failures}.`)
  if (loop.lastResult) clauses.push(`Last result: ${JSON.stringify(cap(loop.lastResult, 180))}.`)
  return clauses.length > 0 ? ` ${clauses.join(' ')}` : ''
}

export function describeLoops(
  state: AppState,
  workspaceId: string,
  statusOf: (loop: Loop, workspaceId?: string) => LoopStatus,
): string {
  const loops = state.loops[workspaceId] ?? []
  const tabNameOf = new Map(state.workspaces.map((w) => [w.id, w.name]))
  const otherTabs = Object.entries(state.loops)
    .filter(([tabId, list]) => tabId !== workspaceId && list.length > 0 && tabNameOf.has(tabId))
    .flatMap(([tabId, list]) =>
      list.map(
        (one) =>
          `${loopLabel(one)} (in ${tabNameOf.get(tabId)!}, ${statusOf(one, tabId)}${shareClause(state, tabId, one)}): ${JSON.stringify(one.desc)}${roomDigestSuffix(state, tabId, one)}`,
      ),
    )
  const closed = Object.values(state.closedLoops).flat()
  const otherLine = otherTabs.length === 0 ? [] : [`Rooms open on other tabs: ${otherTabs.join('; ')}.`]
  const shut =
    closed.length === 0
      ? []
      : [
          `Closed work, which reopen_room brings back: ${closed
            .map(
              (one) =>
                `${loopLabel(one)}, ${JSON.stringify(one.desc)}${one.lastResult ? ` (last: ${JSON.stringify(cap(one.lastResult, 120))})` : ''}`,
            )
            .join('; ')}.`,
        ]
  if (loops.length === 0) return ['Work on this workspace: none.', ...otherLine, ...shut].join('\n')
  const grids = state.grids[workspaceId] ?? {}
  return [
    'Work on this workspace, each piece with a tile and an agent of its own:',
    ...loops.map((one) => {
      const tile = frameOf(grids, one.id)?.element.id ?? 'none'
      return `- ${loopLabel(one)}, ${statusOf(one, workspaceId)}${shareClause(state, workspaceId, one)}: ${JSON.stringify(one.desc)}. Tile: ${tile}.${roomDigestSuffix(state, workspaceId, one)}`
    }),
    ...otherLine,
    ...shut,
  ].join('\n')
}

/** The plugins a loop's agent is not told of, in one line that says how to be. Nothing when there are none. */
export function describeOthers(state: AppState, plugins: readonly string[]): string[] {
  const others = Object.values(state.plugins).filter((one) => !plugins.includes(one.id))
  if (others.length === 0) return []
  const count = (n: number, what: string): string[] => (n === 0 ? [] : [`${n} ${what}${n === 1 ? '' : 's'}`])
  const brings = (one: PluginInfo): string => {
    const has = [
      ...count(one.views.length, 'view'),
      ...count(one.sources.length, 'source'),
      ...count(one.connections.length, 'connection'),
      ...count(one.skills.length, 'skill'),
    ]
    return has.length > 0 ? `${one.id} (${has.join(', ')})` : one.id
  }
  return [
    `Other plugins installed, which you are not told of here; use_plugin { id } tells you of one and keeps it for this work: ${others.map(brings).join('; ')}.`,
  ]
}

/**
 * What one plugin brought, for an agent that asked to be told of it: its views, its sources, its
 * connections, and its skills. The built-ins are in its prompt already, and a block the plugin has
 * nothing for is left out.
 */
export function describePlugin(
  state: AppState,
  id: string,
  instructionsFor: (viewId: string) => string | undefined = () => undefined,
): string {
  const told = toldOf(state, [id], [])
  const own = <T extends { plugin: string | null }>(all: Record<string, T>): Record<string, T> =>
    Object.fromEntries(Object.entries(all).filter(([, one]) => one.plugin === id))
  const views = own(told.views)
  return [
    ...(Object.keys(views).length > 0 ? [describeViews(views, instructionsFor)] : []),
    ...describeSources(own(told.sources), told.connections, told.plugins, views),
    ...describeConnections(told.connections, told.sources),
    ...describePlugins(told.plugins),
    ...describeSkills(told),
  ].join('\n')
}

/**
 * A copy of `state` with owner-private sources (`scope: 'viewer'`, `noStore`, or `writes`) stripped,
 * and the connections they run on, so a room agent running on a teammate's prompt never sees them in
 * its prompt or through `use_plugin`.
 */
export function withoutOwnerPrivateSources(state: AppState): AppState {
  const hidden = Object.values(state.sources).filter((s) => isOwnerPrivateSource(s))
  if (hidden.length === 0) return state
  const privateConnections = new Set(hidden.flatMap((s) => (s.connection ? [s.connection] : [])))
  const sources = Object.fromEntries(Object.entries(state.sources).filter(([, s]) => !isOwnerPrivateSource(s)))
  const connections = Object.fromEntries(
    Object.entries(state.connections).filter(([id]) => !privateConnections.has(id)),
  )
  const plugins = Object.fromEntries(
    Object.entries(state.plugins).map(([id, info]) => [
      id,
      {
        ...info,
        sources: info.sources.filter((src) => Object.hasOwn(sources, src)),
        connections: info.connections.filter((conn) => !privateConnections.has(conn)),
      },
    ]),
  )
  return { ...state, sources, connections, plugins }
}

/** What is installed, as a loop's agent is told: its own plugins' and the built-ins in full, the rest by name. */
export function describeInstalledFor(
  state: AppState,
  plugins: readonly string[],
  skills: readonly string[],
  instructionsFor: (viewId: string) => string | undefined = () => undefined,
): string {
  const told = toldOf(state, plugins, skills)
  const pluginViewInstructions = (viewId: string): string | undefined =>
    told.views[viewId]?.plugin !== null ? instructionsFor(viewId) : undefined
  return [describeInstalled(told, pluginViewInstructions), ...describeOthers(state, plugins)].join('\n')
}

/** What is true this round: the focused element, what is running, the time, and this workspace's tasks. */
export function describeRound(
  state: AppState,
  workspaceId: string,
  instructionsFor: (viewId: string) => string | undefined,
  clock: Clock = defaultClock(),
  window: number = MAIN_WINDOW,
): string {
  return [describeFocus(state, workspaceId, window, instructionsFor), describeWork(state, workspaceId, clock)].join(
    '\n',
  )
}

/** What is running, the time, and the tasks across tabs: what a round says after what the request is about. */
export function describeWork(state: AppState, workspaceId: string, clock: Clock = defaultClock()): string {
  const tabNameOf = new Map(state.workspaces.map((w) => [w.id, w.name]))
  const own = state.tasks.filter((t) => t.workspaceId === workspaceId)
  const other = state.tasks.flatMap((t) => {
    if (t.workspaceId === workspaceId) return []
    const tabName = tabNameOf.get(t.workspaceId)
    return tabName ? [{ task: t, tabName }] : []
  })
  return [...describeJobs(state.plugins), ...describeTasks(own, other, clock)].join('\n')
}

/**
 * The sources the store holds runs of, which `query` reads. Only an installed one is named: the store
 * keeps what a plugin filed after the plugin is gone, and a source named here reads as one to run.
 */
export function describeFiled(filed: string[], sources: Record<string, SourceInfo>): string {
  const installed = filed.filter((id) => id in sources)
  return installed.length > 0
    ? `Sources filed in the store so far: ${installed.join(', ')}.`
    : 'No installed source has filed anything in the store yet: run a source first.'
}

/** The two together, in the order they read in on their own. */
export function describeContext(
  state: AppState,
  workspaceId: string,
  instructionsFor: (viewId: string) => string | undefined,
  clock: Clock = defaultClock(),
  window: number = MAIN_WINDOW,
): string {
  return [describeInstalled(state), describeRound(state, workspaceId, instructionsFor, clock, window)].join('\n')
}

function describeViews(
  views: Record<string, ViewInfo>,
  instructionsFor: (viewId: string) => string | undefined = () => undefined,
): string {
  const list = placeable(views)
  if (list.length === 0) return 'No views are installed.'
  return [
    'Installed views (place_view { view, state }):',
    ...list.flatMap((v) => {
      const instructions = instructionsFor(v.id)
      return [
        `${viewLine(v)} state: ${stateShape(v.stateSchema)}`,
        ...(instructions ? [`  Instructions: ${instructions}`] : []),
      ]
    }),
  ].join('\n')
}

/** The installed views an agent may place, so what it is told of is what it can do: every one but the note (`notPlaced`). */
function placeable(views: Record<string, ViewInfo>): ViewInfo[] {
  return Object.values(views).filter((v) => notPlaced(v.id) === null)
}

/** A view by what it is and what it renders. */
function viewLine(v: ViewInfo): string {
  return `- ${v.id}: ${v.title}.${v.renders.length > 0 ? ` Renders ${v.renders.join(', ')}.` : ''}`
}

/**
 * The data calls and what each one runs on. Nothing is said when nothing is installed, and an MCP
 * source carries its connection's state, since a call on a connection that is not ready will fail.
 */
function describeSources(
  sources: Record<string, SourceInfo>,
  connections: Record<string, ConnectionInfo>,
  plugins: Record<string, PluginInfo> = {},
  views: Record<string, ViewInfo> = {},
): string[] {
  // An internal source is for views; the model is never offered it.
  const list = Object.values(sources).filter((s) => !s.internal)
  if (list.length === 0) return []
  const renderedBy = new Map<string, string[]>()
  for (const view of placeable(views)) {
    for (const sourceId of view.renders) {
      const held = renderedBy.get(sourceId) ?? []
      held.push(view.id)
      renderedBy.set(sourceId, held)
    }
  }
  return [
    'Sources, run with run_source { source, input }: a line each, what it is for, then what it takes, the arguments it needs first and the ones it may have in brackets. describe_source gives the whole description and schema of one.',
    ...list.map((s) => {
      // Only a connection or plugin that will not answer is worth a word here: the blocks below name them all.
      const status = s.connection ? (connections[s.connection]?.status ?? 'missing') : 'ready'
      const unset = !s.connection && s.plugin ? unsetRequiredSecret(plugins[s.plugin]?.secrets ?? []) : undefined
      const on =
        status !== 'ready'
          ? ` [connection ${s.connection}: ${status}]`
          : unset
            ? ` [plugin ${s.plugin}: needs-secret]`
            : ''
      const takes = s.parameterNames ? ` — takes ${s.parameterNames}` : ''
      const batchNote =
        s.id === 'excel-export/export-tables'
          ? ' (for multi-sheet workbooks, pass 1–2 tables per round with the same filename; each call adds or updates sheets by title)'
          : ''
      const viewsFor = renderedBy.get(s.id)
      const rendered = viewsFor && viewsFor.length > 0 ? ` (rendered by ${viewsFor.join(', ')})` : ''
      return `- ${s.id}: ${cap(firstSentence(s.description), SOURCE_MAX)}${takes}${batchNote}${rendered}${on}`
    }),
  ]
}

/**
 * The servers behind the sources, so the model can say why something is not available, and the tools
 * no source reaches, which core/mcp does: the ones a source reaches are already listed by it. A tool
 * whose server ships a page for it is marked, since calling it puts that page on the grid.
 */
function describeConnections(
  connections: Record<string, ConnectionInfo>,
  sources: Record<string, SourceInfo>,
): string[] {
  // A plugin's own server is its plugin's business: the model reaches it through that plugin's views.
  const list = Object.values(connections).filter((c) => !c.internal)
  if (list.length === 0) return []
  const reached = new Set(Object.values(sources).map((s) => `${s.connection}/${s.tool}`))
  return [
    'Connections:',
    ...list.map((c) => {
      if (c.status === 'ready') {
        // What each takes, as a source's line says it: with only the names, a model calls one with
        // no arguments to learn them from the server's refusal, a failed call a tool.
        const loose = c.tools
          .filter((t) => !reached.has(`${c.id}/${t.name}`))
          .map((t) => {
            const takes = parameterNames(t.inputSchema)
            const notes = [...(takes ? [`takes ${takes}`] : []), ...(t.app ? ['has a view'] : [])]
            return notes.length > 0 ? `${t.name} (${notes.join('; ')})` : t.name
          })
        return `- ${c.id}: ready${loose.length > 0 ? `, tools without a source: ${loose.join(', ')}` : ''}`
      }
      return `- ${c.id}: ${c.status}${connectionFix(c)}`
    }),
  ]
}

/** What puts a connection that is not ready right, in words after its status; nothing for one that is. */
function connectionFix(c: ConnectionInfo): string {
  if (c.status === 'ready') return ''
  if (c.status === 'needs-auth') return ' (authorize in Settings under Plugins)'
  if (c.status === 'needs-sign-in') return ' (the user signs in with Jaspers in Settings)'
  if (c.status === 'needs-secret')
    return ` (needs a key: ask the user with set_secret { plugin: "${c.plugin}", key: "${c.missing[0] ?? 'token'}" })`
  if (c.updateRequired) return ` (update required: ${c.error ?? 'update Jaspers Terminal or the plugin'})`
  return c.error ? ` (${c.error})` : ''
}

/** Where the views and sources came from, so a plugin that is not building or needs a key says so itself. */
function describePlugins(plugins: Record<string, PluginInfo>): string[] {
  const list = Object.values(plugins)
  if (list.length === 0) return []
  return [
    'Plugins:',
    ...list.map((p) => {
      const error = p.errors[0]
      if (error) return `- ${p.id}: ${p.status}: ${cap(error, ERROR_MAX)}`
      const uses = p.capabilities.length === 0 ? [] : [`capabilities ${p.capabilities.join(', ')}`]
      const unset = unsetRequiredSecret(p.secrets)
      const set = p.secrets.filter((s) => s.set).map((s) => s.key)
      const keys = !unset && set.length > 0 ? [`${set.length === 1 ? 'key' : 'keys'} ${set.join(', ')} set`] : []
      const need = unset
        ? ` (needs a key: ask the user with set_secret { plugin: "${p.id}", key: "${unset.key}" })`
        : ''
      return `${[`- ${p.id}: ${p.status} (v${p.version})`, ...uses, ...keys].join(', ')}${need}`
    }),
  ]
}

/**
 * The plugins with work in flight, and how much. Said with the round rather than with what is
 * installed: it changes by the minute, and a line that moves in the installed block costs a provider
 * everything it had read after it.
 */
function describeJobs(plugins: Record<string, PluginInfo>): string[] {
  const busy = Object.values(plugins).filter((p) => p.jobs.length > 0)
  if (busy.length === 0) return []
  return [`Jobs running: ${busy.map((p) => `${p.id} ${p.jobs.length}`).join(', ')}.`]
}

/** The skills the model may load: the catalog, and how to load one. Nothing is said when there are none. */
/** What the assistant knows, as names and their one line. The bodies are read with a tool. */
function describeMemories(state: AppState): string[] {
  const text = memoryIndex(state.memories)
  return text ? [text] : []
}

function describeSkills(state: AppState): string[] {
  const text = skillsPrompt(usableSkills(state, 'model').map(skillEntry), { more: 'get skills lists them' })
  return text ? [text] : []
}

/**
 * The focused element of the focused window, among the window's own: a piece of work's tile by the
 * work it is, and a view by its own instructions and what it holds.
 */
function describeFocus(
  state: AppState,
  workspaceId: string,
  window: number,
  instructionsFor: (viewId: string) => string | undefined,
): string {
  const whole = state.grids[workspaceId]?.[window]
  const grid = whole && layoutOf(whole)
  const elementId = grid?.focus[0]
  if (!grid || !elementId) return 'No element is focused.'
  const panel = grid.panels.find((p) => p.elementId === elementId)
  if (panel?.content.kind === 'frame') {
    const tag = grid.elements.find((e) => e.id === elementId)?.loop
    const work = state.loops[workspaceId]?.find((one) => one.id === tag)
    return `Focused element ${elementId}, the tile of ${work ? loopLabel(work) : 'a piece of work'}.`
  }
  if (panel?.content.kind !== 'view') return `Focused element ${elementId} is not a view.`
  return [
    `Focused element ${elementId}, view ${panel.content.view}.`,
    ...panelLines(elementId, panel, instructionsFor(panel.content.view)),
  ].join('\n')
}

/** What a view's panel holds, as the model reads it: its instructions, its state, what it shows, what it threw, and how much text. */
function panelLines(elementId: string, panel: Panel, instructions: string | undefined): string[] {
  const stateJson = JSON.stringify(panel.state)
  const stateLine =
    stateJson.length <= STATE_MAX
      ? `state: ${stateJson}`
      : `state: ${stateJson.slice(0, STATE_MAX)}…(cut; read it with get panels/${elementId}/state)`
  return [
    ...(instructions ? [`Instructions: ${instructions}`] : []),
    stateLine,
    `output: ${cap(JSON.stringify(panel.output), OUTPUT_MAX)}`,
    ...(panel.error ? [`error: ${cap(panel.error, ERROR_MAX)}`] : []),
    // Only its length: the text can be a whole transcript, and this is said every round.
    ...(panel.text !== null
      ? [
          `text: ${panel.text.length.toLocaleString('en-US')} characters, the whole of what it shows; read it with get panels/${elementId}/text`,
        ]
      : []),
  ]
}

/**
 * A loop's tile, for its agent: where it is, how the views inside it are laid out, with the focused
 * one marked, which is what "this" means, and what each view holds.
 */
export function describeTiles(
  state: AppState,
  workspaceId: string,
  loop: Loop,
  instructionsFor: (viewId: string) => string | undefined,
): string {
  const grids = state.grids[workspaceId] ?? {}
  const frame = frameOf(grids, loop.id)
  const yours = `Your tile, of ${loopLabel(loop)}`
  if (!frame) return `${yours}: none.`
  const grid = grids[frame.window]!
  const { id, mode, rect } = frame.element
  const at = `${id} in window ${frame.window}, ${formatRect(rect, grid.size)}${mode === 'tiled' ? '' : `, ${mode}`}`
  const held = tileLines(state, workspaceId, loop.id, instructionsFor)
  if (held.length === 0) return `${yours}: ${at}. Nothing is inside it yet.`
  return [`${yours}: ${at}. Inside it:`, gridMap(grid, undefined, id), ...held].join('\n')
}

/** What the views inside a loop's tile hold, as lines, oldest first. */
function tileLines(
  state: AppState,
  workspaceId: string,
  loopId: string,
  instructionsFor: (viewId: string) => string | undefined,
): string[] {
  const grids = state.grids[workspaceId] ?? {}
  const frame = frameOf(grids, loopId)
  if (!frame) return []
  return layoutOf(grids[frame.window]!, frame.element.id).panels.flatMap((panel) => {
    if (panel.content.kind !== 'view') return []
    return [
      `${panel.elementId}, view ${panel.content.view}.`,
      ...panelLines(panel.elementId, panel, instructionsFor(panel.content.view)),
    ]
  })
}

/**
 * A loop as a model reads it: its record, what it is doing, its tile with what each view in it shows, and its
 * last exchanges with what each run did. These are the state, the inputs, the intermediate changes,
 * and the output of a piece of work.
 */
export function describeLoop(
  state: AppState,
  workspaceId: string,
  loop: Loop,
  status: LoopStatus,
  said: Exchange[],
  instructionsFor: (viewId: string) => string | undefined,
): string {
  const shared = loopShareNote(state, workspaceId, loop)
  return [
    `${loopLabel(loop)}: ${loop.desc}`,
    `status: ${status}`,
    ...(shared ? [`shared: ${shared}`] : []),
    ...(loop.model ? [`model: ${loop.model}`] : []),
    ...(loop.brief ? [`brief: ${loop.brief}`] : []),
    ...(loop.systemPrompt ? [`systemPrompt: ${loop.systemPrompt}`] : []),
    `plugins: ${loop.plugins.join(', ') || 'none'}`,
    ...(loop.skills.length > 0 ? [`skills: ${loop.skills.join(', ')}`] : []),
    ...tileOf(state, workspaceId, loop.id, instructionsFor),
    ...(said.length === 0
      ? ['Nothing has been said in it yet.']
      : ['Its last exchanges, oldest first:', ...said.flatMap(exchangeLines)]),
  ].join('\n')
}

/** A loop's tile for whoever reads the work: where it is, and what the views in it hold. */
function tileOf(
  state: AppState,
  workspaceId: string,
  loopId: string,
  instructionsFor: (viewId: string) => string | undefined,
): string[] {
  const frame = frameOf(state.grids[workspaceId] ?? {}, loopId)
  if (!frame) return ['It has no tile.']
  const its = `Its tile is ${frame.element.id} in window ${frame.window}`
  const held = tileLines(state, workspaceId, loopId, instructionsFor)
  return held.length === 0 ? [`${its}, with no view yet.`] : [`${its}, holding:`, ...held]
}

/** One exchange as a model reads it: what was asked, when, what its run did, and what it said or why it failed. */
function exchangeLines({ at, question, answer, steps, error }: Exchange): string[] {
  const stamp = typeof at === 'number' && Number.isFinite(at) && at > 0 ? formatAsOf(at) : ''
  return [
    `- asked: ${JSON.stringify(question)}`,
    ...(stamp ? [`  when: ${stamp}`] : []),
    ...(steps?.length ? [`  did: ${steps.join('; ')}`] : []),
    ...(error ? [`  failed: ${error}`] : [`  said: ${cap(answer, OUTPUT_MAX)}`]),
  ]
}

const TASK_TOOLS_HINT = '(schedule_task, update_task, cancel_task; get tasks for details)'

/**
 * The time, then this workspace's tasks and any tasks on other tabs: what is scheduled, when, where
 * it runs, and how its last run went, so Central sees tasks across every tab (including tasks just
 * scheduled for rooms on other tabs) and can update or cancel any of them by id.
 */
function describeTasks(own: Task[], other: { task: Task; tabName: string }[], clock: Clock): string[] {
  const lines = [describeNow(clock)]
  if (own.length === 0) {
    lines.push('Tasks on this workspace: none.')
  } else {
    lines.push(`Tasks on this workspace ${TASK_TOOLS_HINT}:`, ...own.map((task) => taskLine(task, clock)))
  }
  if (other.length > 0) {
    lines.push(
      own.length === 0 ? `Tasks on other tabs ${TASK_TOOLS_HINT}:` : 'Tasks on other tabs:',
      ...other.map(({ task, tabName }) => taskLine(task, clock, true, tabName)),
    )
  }
  return lines
}

/** Tasks bound to a single room, as that room's isolated agent sees them. */
export function describeRoomTasks(tasks: Task[], clock: Clock): string {
  if (tasks.length === 0) return ''
  return [`Tasks for this room ${TASK_TOOLS_HINT}:`, ...tasks.map((task) => taskLine(task, clock, false))].join('\n')
}

/**
 * "Now: 2026-09-14 09:12 (America/Los_Angeles, UTC-07:00)". To the minute: the state a turn rides with
 * is kept, and sent again only when it differs from the last, which a clock counting seconds always would.
 */
export function describeNow({ now, timeZone }: Clock): string {
  return `Now: ${formatLocal(now, timeZone).slice(0, 16)} (${timeZone}, ${offsetText(now, timeZone)})`
}

/** The zone's offset from UTC at that moment, like UTC-07:00. */
function offsetText(now: number, timeZone: string): string {
  const name =
    new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' })
      .formatToParts(new Date(now))
      .find((p) => p.type === 'timeZoneName')?.value ?? 'GMT'
  return name === 'GMT' ? 'UTC+00:00' : name.replace('GMT', 'UTC')
}

function taskLine(task: Task, clock: Clock, showRoom = true, tabName?: string): string {
  const call = task.call ? ` → ${task.call.tool} ${cap(JSON.stringify(task.call.input), TASK_DETAIL_MAX)}` : ''
  const room = showRoom && task.roomId ? ` in ${loopName(task.roomId)}` : ''
  const tab = tabName ? ` (in ${tabName})` : ''
  // Only when it is not the model reading this, which is the usual case.
  const model = task.model ? ` on ${task.model}` : ''
  const last = task.lastRun
    ? `; last ${formatLocal(task.lastRun.at, clock.timeZone)} ${task.lastRun.ok ? 'ok' : `failed: ${cap(task.lastRun.result, TASK_DETAIL_MAX)}`}`
    : ''
  return `- ${task.id} [${bracket(task, clock)}]${room}${tab}${model}: ${JSON.stringify(task.instructions)}${call}${last}`
}

/** The schedule and where the task stands: "every 30 s, next 2026-09-14 09:12:00", "once at 2026-09-15 09:00:00, paused". */
function bracket(task: Task, clock: Clock): string {
  const schedule =
    task.at !== null || task.every !== null
      ? scheduleText(task)
      : `once at ${formatLocal(task.executeAt, clock.timeZone)}`
  const status = taskStatus(task, clock.now)
  if (status === 'scheduled') return `${schedule}, next ${formatLocal(task.nextAt!, clock.timeZone)}`
  if (status === 'budget-paused' && task.nextAt !== null) {
    return `${schedule}, paused (daily budget), resumes ${formatLocal(task.nextAt, clock.timeZone)}`
  }
  return `${schedule}, ${status}`
}

/** The first sentence of a description, or the whole of it when it has no sentence end. */
function firstSentence(text: string): string {
  const match = /^.*?[.!?](?=\s|$)/s.exec(text.trim())
  return match ? match[0] : text.trim()
}

/** Long values are cut rather than dropped, so the model sees the start and that there is more. */
export function cap(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…(cut)`
}

/**
 * What a scheduled task's run is told at the top of its system prompt: what it is and when to speak,
 * plus the commands the user allowed it for `run_shell` while Pro mode is on.
 */
export function taskPreface(id: string, commands: readonly string[] = [], proMode = false, inRoom = false): string {
  return `${taskRun(id, inRoom)}${proMode && commands.length ? ` ${allowedCommands(commands)}` : ''}`
}

/** The scripts a task's run may run unasked, as they must be passed: one character off and the user is asked. */
function allowedCommands(commands: readonly string[]): string {
  const scripts = commands.map((command) => `<command>\n${command}\n</command>`).join('\n')
  return `The user allowed this task the commands below. Pass one to run_shell exactly as it is written, whole, and it runs without asking; anything else asks the user, who may not be there, and an unanswered question is a refusal.\n${scripts}`
}

function taskRun(id: string, inRoom = false): string {
  const how = inRoom
    ? "Do what the instructions say, inside your room. Then answer only when there is something to report: what the instructions ask for, a new finding or update, or a problem the user has to act on; your answer is shown strictly inside this room's tile, never in Central."
    : 'Do what the instructions say, against the workspace described with them. Then answer only when there is something the user needs to hear: what the instructions ask to be told, something you found that matters to them, or a problem they have to act on. Say it in one or two sentences; the answer is shown to the user in the chat.'
  return `This request is scheduled task ${id}, running on its own at its time: it is not the user typing, and the user may not be looking. ${how} A run with nothing like that, such as a refresh that went through, a check that found nothing, or a case the instructions say to stay silent in, answers with nothing at all, not a sentence saying so: an empty answer says nothing in the chat. Do not ask questions, do not ask for keys (a connection that is not ready stays so for this run), and do not schedule, change, or cancel tasks.`
}
