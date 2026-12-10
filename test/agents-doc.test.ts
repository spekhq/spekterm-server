/** Holds `docs/agents.md` and the server to the same tools and tool error codes. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { AGENT_TOOL_ERROR_CODES, AGENT_TOOLS } from '../src/mcp.ts'

const DOC = readFileSync(new URL('../docs/agents.md', import.meta.url), 'utf8')

/** The text of the section whose heading line is exactly `heading`, up to the next heading of that level or higher. */
export function section(doc: string, heading: string): string {
  const level = /^#+/.exec(heading)![0].length
  const start = doc.indexOf(`\n${heading}\n`)
  assert.notEqual(start, -1, `docs/agents.md has no "${heading}" section`)
  const rest = doc.slice(start + heading.length + 2)
  const end = rest.search(new RegExp(`^#{1,${level}} `, 'm'))
  return end === -1 ? rest : rest.slice(0, end)
}

export function documentedTools(doc: string): string[] {
  return [...section(doc, '## 5. Tools').matchAll(/^### `([^`]+)`$/gm)].map((m) => m[1]!)
}

export function documentedErrorCodes(doc: string): string[] {
  return [...section(doc, '### Tool errors').matchAll(/^\| `([A-Z_]+)` \|/gm)].map((m) => m[1]!)
}

function diff(label: string, documented: Iterable<string>, defined: Iterable<string>): void {
  const doc = new Set(documented)
  const code = new Set(defined)
  const missing = [...code].filter((x) => !doc.has(x))
  const extra = [...doc].filter((x) => !code.has(x))
  assert.deepEqual({ missingFromDocument: missing, notInServer: extra }, { missingFromDocument: [], notInServer: [] }, label)
}

test('tools: docs/agents.md and the server agree', () => {
  diff('tools', documentedTools(DOC), AGENT_TOOLS)
})

test('tool error codes: docs/agents.md and the server agree', () => {
  diff('tool error codes', documentedErrorCodes(DOC), AGENT_TOOL_ERROR_CODES)
})

test('the comparison notices a tool or a code removed from the document', () => {
  const withoutTool = DOC.replace('### `list_handoffs`\n', '### list handoffs\n')
  assert.throws(() => diff('tools', documentedTools(withoutTool), AGENT_TOOLS), /list_handoffs/)
  const withoutCode = DOC.replace(/^\| `HANDOFF_ID_REUSED` \|.*\n/m, '')
  assert.throws(() => diff('codes', documentedErrorCodes(withoutCode), AGENT_TOOL_ERROR_CODES), /HANDOFF_ID_REUSED/)
  const extraCode = DOC.replace('| `INTERNAL` |', '| `NOT_A_CODE` | x | y |\n| `INTERNAL` |')
  assert.throws(() => diff('codes', documentedErrorCodes(extraCode), AGENT_TOOL_ERROR_CODES), /NOT_A_CODE/)
})
