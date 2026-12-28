// Browser automation contract. Local Electron webviews; no external debugging port.
//
// §tool-descriptions: общий рабочий процесс (tab_id, snapshot → act → verify,
// approvals) описан в секции Browser control системного промпта. Здесь остаётся
// только то, что нужно для вызова конкретного тула — раньше context-поля
// повторялись в 40+ схемах и весили больше, чем весь остальной промпт.
const string = (description: string) => ({ type: 'string', description })
const number = (description: string) => ({ type: 'number', description })
const boolean = (description: string) => ({ type: 'boolean', description })
const enumeration = (values: string[], description: string) => ({ type: 'string', enum: values, description })
const context = {
  tab_id: string('Target tab from browser_tabs_list; omitted pins the active tab when the request starts.'),
  frame_id: number('Electron frame routingId from browser_frames; omit for the main frame.'),
  timeout_ms: { ...number('Total timeout including approval (default 30000, 120000 for confirmed actions; max 120000).'), minimum: 100, maximum: 120000 },
}
const target = {
  ref: string('Element ref from the latest snapshot of this tab/frame; stale refs are rejected — never guess one.'),
  snapshot_id: string('Snapshot id from browser_snapshot, when available.'),
  locator: {
    type: 'object',
    description: 'Alternative to ref; must match exactly one element (open shadow roots included). Prefer role/label over brittle CSS.',
    properties: {
      type: enumeration(['css', 'role', 'text', 'label', 'placeholder', 'testid'], 'Locator strategy.'),
      value: string('CSS selector, role, text, label, placeholder or data-testid.'),
      name: string('Accessible name filter for role locators.'),
      exact: boolean('Match exactly instead of by substring.'),
    },
    required: ['type', 'value'],
    additionalProperties: false,
  },
}
function tool(name: string, description: string, properties: Record<string, unknown> = {}, required: string[] = []) {
  return { type: 'function' as const, function: { name, description, parameters: {
    type: 'object', properties: { ...context, ...properties }, required, additionalProperties: false,
  } } }
}
const actionTarget = 'Needs ref or locator; waits for a visible, enabled, stable, unobscured target — a failure is never a success. '
const operation = enumeration(['list', 'get', 'set', 'remove', 'clear'], 'Operation on browser data.')
export const BROWSER_TOOL_SCHEMAS = [
  tool('browser_navigate', 'Navigate the target tab to HTTP(S) and wait for load. Invalidates existing refs. Non-web protocols need approval.', { url: string('URL or domain.') }, ['url']),
  tool('browser_back', 'Go back and wait for navigation; take a new snapshot.'),
  tool('browser_forward', 'Go forward and wait for navigation; take a new snapshot.'),
  tool('browser_reload', 'Reload and wait for load; take a new snapshot.'),
  tool('browser_snapshot', 'Read a bounded DOM/accessibility-like snapshot with unique refs, element states, tab/frame identity and open shadow roots. Not the native accessibility tree — list frames to inspect embedded documents.'),
  tool('browser_click', actionTarget + 'Trusted left click. Form submissions may need approval.', target),
  tool('browser_double_click', actionTarget + 'Trusted double click.', target),
  tool('browser_right_click', actionTarget + 'Trusted context-menu click.', target),
  tool('browser_hover', actionTarget + 'Move the pointer over the element.', target),
  tool('browser_focus', 'Focus an element by ref or locator and verify focus.', target),
  tool('browser_type', actionTarget + 'Insert text at the selection without clearing existing content; use fill to replace. Enter submission may need approval.', { ...target, text: string('Text to insert.'), submit: boolean('Press Enter after insertion.') }, ['text']),
  tool('browser_fill', actionTarget + 'Replace editable content and verify the value. Password values are not returned.', { ...target, text: string('Replacement text.') }, ['text']),
  tool('browser_select_option', 'Select native select option(s) by value and verify the selection.', { ...target, value: string('Option value.'), values: { type: 'array', items: { type: 'string' }, description: 'Values for a multiple select.' } }),
  tool('browser_check', actionTarget + 'Set checkbox/radio to checked, idempotently.', target),
  tool('browser_uncheck', actionTarget + 'Uncheck checkbox/radio, idempotently.', target),
  tool('browser_drag', actionTarget + 'Pointer drag from the source ref/locator to the target ref/locator.', { ...target, target_ref: string('Destination ref.'), target_locator: target.locator }),
  tool('browser_press_key', 'Press a key or chord (Enter, Tab, Escape, Control+A). Enter may submit and need approval.', { key: string('Key or chord.') }, ['key']),
  tool('browser_scroll', 'Scroll the page or a targeted scrollable element; horizontal directions supported.', { ...target, direction: enumeration(['up', 'down', 'left', 'right'], 'Direction, default down.'), amount: { ...number('Positive pixels, default 600.'), minimum: 1, maximum: 10000 } }),
  tool('browser_screenshot', 'PNG for vision: viewport, full page, clip or element. Main frame only. Full-page/clip capture resizes the viewport via local CDP and restores it, so responsive reflow is possible. Size is bounded.', { ...target, full_page: boolean('Capture the full document.'), clip: { type: 'object', properties: { x: number('CSS pixels.'), y: number('CSS pixels.'), width: number('CSS pixels.'), height: number('CSS pixels.') }, required: ['x', 'y', 'width', 'height'], additionalProperties: false } }),
  tool('browser_tabs_list', 'List browser tabs with ids, URLs and the active flag.'),
  tool('browser_tab_new', 'Create a tab and wait for its webview to register and load.', { url: string('Initial URL.') }),
  tool('browser_tab_select', 'Select a tab and wait until its webview is available.', {}, ['tab_id']),
  tool('browser_tab_close', 'Close a tab and cancel operations targeting it.', {}, ['tab_id']),
  tool('browser_wait', 'Short cancellable sleep; prefer condition-based browser_wait_for.', { ms: { ...number('Milliseconds, default 1000.'), minimum: 100, maximum: 10000 } }),
  tool('browser_wait_for', 'Wait for a selector, text, URL, load state or JS condition (polling with timeout and cancellation). Function conditions need approval.', { condition: enumeration(['selector', 'text', 'url', 'load', 'function'], 'Condition.'), value: string('CSS selector / text / URL substring / load state / expression.'), state: enumeration(['visible', 'hidden', 'attached', 'detached'], 'Element state for selector conditions, default visible.') }, ['condition', 'value']),
  tool('browser_frames', 'List live frames with routing ids and URLs; use frame_id for snapshots, evaluation and supported frame operations.'),
  tool('browser_accessibility', 'Read Chromium native accessibility nodes with roles, names and states (max 1200). Backend DOM ids are diagnostics, NOT element refs — use the DOM snapshot for actions.', { cdp_frame_id: string('Raw CDP frame id, NOT an Electron routingId.'), max_nodes: { ...number('Maximum nodes returned, default 1200.'), minimum: 1, maximum: 1200 } }),
  tool('browser_evaluate', 'Execute JavaScript in the page/frame after explicit approval. Not guaranteed read-only; no Node/Electron access; results are size limited. Never read secrets without user authorization.', { source: string('JavaScript expression; promises are awaited.') }, ['source']),
  tool('browser_add_script', 'Run JavaScript after explicit approval, optionally on future main-frame documents through local CDP. Persistent scripts stay scoped to this tab.', { source: string('Script source.'), persistent: boolean('Also run in future documents of this tab.'), remove_id: string('Remove this persistent script instead of adding one.') }),
  tool('browser_add_style', 'Inject CSS into the current document after approval; does not survive navigation.', { source: string('CSS text.') }, ['source']),
  tool('browser_console', 'Read bounded console metadata. reveal needs approval and enables sanitized detail capture for FUTURE events only.', { clear: boolean('Clear collected messages after reading.'), reveal: boolean('Request approved detail capture for future messages.') }),
  tool('browser_errors', 'Read bounded JavaScript error metadata. reveal needs approval and captures detail only for future exceptions.', { clear: boolean('Clear errors after reading.'), reveal: boolean('Request future detail capture.') }),
  tool('browser_network', 'Read bounded request/response/failure metadata via local CDP — no bodies, no credentials. reveal needs approval and adds sanitized path details for future events.', { clear: boolean('Clear records after reading.'), reveal: boolean('Request future sanitized path details.') }),
  tool('browser_dialog', 'List or handle a pending JS alert/confirm/prompt. Accepting needs approval.', { action: enumeration(['list', 'accept', 'dismiss'], 'Dialog operation, default list.'), text: string('Prompt input for accept.') }),
  tool('browser_downloads', 'List download progress tracked by the embedded browser. The user picks the save path — nothing is saved silently.'),
  tool('browser_upload', 'Attach existing local files to a file input via CDP after explicit approval; does not submit the form. Absolute regular files, bounded count and size.', { ...target, selector: string('CSS selector of the file input, alternative to ref.'), paths: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 10, description: 'Absolute local file paths.' } }, ['paths']),
  tool('browser_cookies', 'Origin-bound cookie operations need explicit approval. Values are masked unless reveal is approved; writes and deletes are separate confirmed operations.', { operation, name: string('Cookie name.'), value: string('Value for set.'), path: string('Cookie path, default /.'), secure: boolean('Secure cookie.'), http_only: boolean('HttpOnly cookie.'), reveal: boolean('Explicitly request sensitive values.') }),
  tool('browser_storage', 'Current-origin local/session storage read/write needs approval; values are masked by default. No access to other origins.', { operation, area: enumeration(['local', 'session'], 'Storage area.'), key: string('Storage key.'), value: string('Value to set.'), reveal: boolean('Request actual sensitive values.') }),
  tool('browser_set_user_agent', 'Set the user agent for the target tab (takes effect on later requests).', { value: string('User agent.') }, ['value']),
  tool('browser_zoom', 'Set the visible tab zoom factor (0.25-5); viewport dimensions do not change.', { value: { ...number('Zoom factor.'), minimum: 0.25, maximum: 5 } }, ['value']),
  tool('browser_trace_start', 'Start bounded local CDP event collection for this tab. Not a Playwright trace or full HAR.'),
  tool('browser_trace_stop', 'Stop and return the bounded sanitized trace.'),
  tool('browser_performance', 'Read local CDP performance metrics (not a Lighthouse audit).'),
  tool('browser_permissions', 'Query or request a supported current-origin permission after approval. Electron policies stay authoritative; this cannot grant or revoke session-wide permissions. Clipboard is query-only.', { operation: enumeration(['query', 'request'], 'Query state or invoke a permission request.'), permission: enumeration(['geolocation', 'notifications', 'camera', 'microphone', 'clipboard-read', 'clipboard-write'], 'Permission.') }, ['permission']),
  tool('browser_clear_cache', 'Clear supported cached data for the current origin after approval; never wipes all browser sessions.'),
]
export const BROWSER_TOOL_NAMES = BROWSER_TOOL_SCHEMAS.map(schema => schema.function.name)
// Research modes can browse, but cannot execute arbitrary code, upload or mutate private state.
export const BROWSER_RESEARCH_TOOL_NAMES = new Set([
  'browser_navigate', 'browser_back', 'browser_forward', 'browser_reload',
  'browser_snapshot', 'browser_scroll', 'browser_screenshot', 'browser_tabs_list',
  'browser_tab_new', 'browser_tab_select', 'browser_wait',
  'browser_frames', 'browser_accessibility', 'browser_console', 'browser_errors', 'browser_network',
  'browser_downloads', 'browser_performance',
])
export const REQUEST_ACCESS_SCHEMA = {
  type: 'function' as const,
  function: {
      name: 'request_access',
      description: 'Ask the user to enable a disabled capability for this chat: browser_control (built-in browser tools), image_generation (generate_image), or an extension marked "ask" in list_extensions — skill (capability "skill" + id), MCP server (capability "mcp" + id), or plugin (capability "plugin" + id). Match capability to the entry prefix ([skill:ask]/[mcp:ask]/[plugin:ask]); never substitute a different kind. If approved it becomes available in this run; if declined, continue without it.',
    parameters: { type: 'object', properties: {
      capability: enumeration(['browser_control', 'image_generation', 'skill', 'mcp', 'plugin'], 'Capability to enable.'),
      reason: string('Short reason shown to the user.'),
      id: string('Skill id/name, MCP server id or plugin id from list_extensions. Required for capability skill, mcp and plugin.'),
    }, required: ['capability'], additionalProperties: false },
  },
}
