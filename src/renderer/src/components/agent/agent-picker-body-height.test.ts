import { expect, it } from 'vitest'
import { agentPickerBodyHeight, SWITCHER_GEOMETRY } from './AgentPickerAgentRail'

it('keeps the switcher body at 292px with exact 36px whole rows, and leaves the launch picker as on main', () => {
  expect(SWITCHER_GEOMETRY).toEqual({ body: 292, search: 38, footer: 38, row: 36, list: 216 })
  expect(SWITCHER_GEOMETRY.list % SWITCHER_GEOMETRY.row).toBe(0)
  expect(SWITCHER_GEOMETRY.search + SWITCHER_GEOMETRY.list + SWITCHER_GEOMETRY.footer).toBe(
    SWITCHER_GEOMETRY.body
  )
  expect(agentPickerBodyHeight(5, true, 82)).toBe('calc(max(17rem, 197px) + 82px)')
})
