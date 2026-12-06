// @vitest-environment happy-dom

import { useState } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { AgentPickerEntry } from '../../../../../../../shared/agent-launch/picker/agent-launch-picker'
import type {
  SessionOptionDescriptor,
  SessionOptionsSurface
} from '../../../../../../../shared/native-chat/input/native-chat-session-options'
import { NativeChatSessionOptionPickers } from './NativeChatSessionOptionPickers'
import { AgentLaunchPickerDropdown } from '../../../../agent/AgentLaunchPickerDropdown'
import { TooltipProvider } from '../../../../ui/tooltip'
import type { NativeChatHarnessSwitchControl } from '../structured/use-native-chat-harness-switch'

const release = vi.hoisted(() => ({ on: true }))
vi.mock(
  '../../../../../../../shared/agent-session/lifecycle/provider-switch/agent-session-provider-switch-release',
  () => ({ isAgentSessionProviderSwitchReleased: () => release.on })
)

afterEach(() => {
  cleanup()
  release.on = true
})

const MODELS = { claude: ['Opus 5.5', 'Sonnet 5.5'], codex: ['GPT-6.2-Sol', 'GPT-6.1 Terra'] }

function entry(
  agent: 'claude' | 'codex' | 'opencode',
  label: string,
  extra?: Partial<AgentPickerEntry>
): AgentPickerEntry {
  const models =
    agent === 'opencode'
      ? [{ id: 'opencode-default', label: 'Default', isDefault: true, efforts: [] }]
      : MODELS[agent].map((id) => ({
          id,
          label: id,
          isDefault: false,
          isLegacy: id === 'GPT-6.1 Terra',
          efforts: []
        }))
  return {
    agent,
    label,
    rows: [],
    surfaces: ['chat'],
    defaultSurface: 'chat',
    terminal: {},
    structured: {},
    catalog: { origin: 'probe', fetchedAt: 1, models },
    catalogRead: 'settled',
    ...extra
  }
}

const ENTRIES = [entry('claude', 'Claude'), entry('codex', 'Codex')]
const LIVE: SessionOptionDescriptor[] = [
  {
    id: 'model',
    category: 'model',
    label: 'Model',
    transport: 'agent-session',
    settable: true,
    valueSource: 'reported',
    kind: {
      type: 'select',
      currentValue: 'Sonnet 5.5',
      choices: MODELS.claude.map((value) => ({ value, label: value }))
    }
  }
]

function Harness({
  onSwitch,
  onSet,
  entries = ENTRIES,
  snapshot = LIVE,
  initialPick = null,
  accept = true,
  hold = false,
  cliUpdate
}: {
  onSwitch: (agent: string, options?: Readonly<Record<string, string>>) => void
  onSet: (id: string, value: unknown) => void
  entries?: AgentPickerEntry[]
  snapshot?: SessionOptionDescriptor[]
  initialPick?: NativeChatHarnessSwitchControl['pendingSwitch']
  /** False: the composer draft refuses every pick. */
  accept?: boolean
  /** True: live writes never settle. */
  hold?: boolean
  cliUpdate?: SessionOptionsSurface['cliUpdate']
}) {
  const [pick, setPick] = useState<NativeChatHarnessSwitchControl['pendingSwitch']>(initialPick)
  const surface: SessionOptionsSurface = {
    ...(cliUpdate ? { cliUpdate } : {}),
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    setOption: async (id, value) => {
      onSet(id, value)
      await (hold ? new Promise(() => {}) : undefined)
      return { ok: true, snapshot }
    },
    invokeAction: async () => ({ ok: true, snapshot })
  }
  const harnessSwitch: NativeChatHarnessSwitchControl = {
    activeAgent: 'claude',
    selectedAgent: pick?.agent ?? 'claude',
    pendingSwitch: pick,
    pickedTargetSelection: pick
      ? {
          agent: pick.agent,
          ...(pick.model || pick.effort
            ? {
                options: {
                  ...(pick.model ? { model: pick.model } : {}),
                  ...(pick.effort ? { effort: pick.effort } : {})
                }
              }
            : {})
        }
      : undefined,
    switching: false,
    entries,
    switchTo: async (agent, options) => {
      onSwitch(agent, options)
      if (!accept) {
        return false
      }
      setPick(agent === 'claude' ? null : { agent })
      return true
    }
  }
  return (
    <TooltipProvider>
      <NativeChatSessionOptionPickers
        surface={surface}
        snapshot={snapshot}
        isWorking={false}
        harnessSwitch={harnessSwitch}
        defaultOpen
      />
    </TooltipProvider>
  )
}

const search = () => document.querySelector<HTMLInputElement>('[cmdk-input]')!

it('picks another agent from the rail with no options, so its defaults apply', async () => {
  const onSwitch = vi.fn()
  render(<Harness onSwitch={onSwitch} onSet={vi.fn()} />)
  await act(async () => fireEvent.click(screen.getByRole('tab', { name: 'Codex' })))
  expect(onSwitch).toHaveBeenCalledWith('codex', undefined)
  expect(screen.getByRole('status').textContent).toContain('Codex')
})

it('closes on Enter after picking a searched model of another agent, launching nothing', async () => {
  const onSwitch = vi.fn()
  const onSet = vi.fn()
  render(<Harness onSwitch={onSwitch} onSet={onSet} />)
  await act(async () => fireEvent.change(search(), { target: { value: 'GPT-6.1 Terra' } }))
  await act(async () => fireEvent.keyDown(search(), { key: 'Enter' }))
  expect(onSwitch.mock.calls).toEqual([['codex', { model: 'GPT-6.1 Terra' }]])
  expect(onSet).not.toHaveBeenCalled()
  expect(document.querySelector('[data-agent-launch-picker]')).toBeNull()
})

it('applies a running-agent model pick now and drops a pick of another agent', async () => {
  const onSwitch = vi.fn()
  const onSet = vi.fn()
  render(<Harness onSwitch={onSwitch} onSet={onSet} />)
  await act(async () => fireEvent.click(screen.getByRole('tab', { name: 'Codex' })))
  await act(async () => fireEvent.click(screen.getByRole('tab', { name: 'Claude' })))
  await act(async () => fireEvent.click(screen.getByRole('option', { name: /Opus 5\.5/ })))
  expect(onSet).toHaveBeenCalledWith('model', 'Opus 5.5')
  expect(onSwitch).toHaveBeenLastCalledWith('claude', undefined)
  expect(screen.queryByRole('status')).toBeNull()
})

it('cancels a pick of another agent from the footer', async () => {
  const onSwitch = vi.fn()
  render(<Harness onSwitch={onSwitch} onSet={vi.fn()} />)
  await act(async () => fireEvent.click(screen.getByRole('tab', { name: 'Codex' })))
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Cancel' })))
  expect(onSwitch).toHaveBeenLastCalledWith('claude', undefined)
  expect(screen.queryByRole('status')).toBeNull()
})

it('keeps main’s model picker while switching is not released', () => {
  release.on = false
  const onSwitch = vi.fn()
  render(<Harness onSwitch={onSwitch} onSet={vi.fn()} />)
  expect(document.querySelector('[data-agent-launch-picker]')).toBeNull()
  expect(screen.queryByRole('tab')).toBeNull()
  expect(screen.getByRole('option', { name: /Sonnet 5\.5/ })).toBeTruthy()
  expect(onSwitch).not.toHaveBeenCalled()
})

it('stays open when the composer refuses the pick', async () => {
  render(<Harness onSwitch={vi.fn()} onSet={vi.fn()} accept={false} />)
  await act(async () => fireEvent.change(search(), { target: { value: 'GPT-6.1 Terra' } }))
  await act(async () => fireEvent.keyDown(search(), { key: 'Enter' }))
  expect(document.querySelector('[data-agent-launch-picker]')).not.toBeNull()
})

it('holds further picks while a live write is in flight', async () => {
  const onSet = vi.fn()
  const onSwitch = vi.fn()
  render(<Harness onSwitch={onSwitch} onSet={onSet} hold />)
  await act(async () => fireEvent.click(screen.getByRole('option', { name: /Opus 5\.5/ })))
  await act(async () => fireEvent.click(screen.getByRole('option', { name: /Sonnet 5\.5/ })))
  expect(onSet.mock.calls).toEqual([['model', 'Opus 5.5']])
  expect(screen.getByRole('option', { name: /Sonnet 5\.5/ }).getAttribute('aria-disabled')).toBe(
    'true'
  )
  // The rail holds too: Codex is not picked while the write is out.
  await act(async () => fireEvent.click(screen.getByRole('tab', { name: 'Codex' })))
  expect(onSwitch.mock.calls.filter(([agent]) => agent === 'codex')).toEqual([])
})

it('keeps the running agent’s CLI update for a model its CLI is too old for', () => {
  const start = vi.fn()
  render(
    <Harness
      onSwitch={vi.fn()}
      onSet={vi.fn()}
      cliUpdate={{
        agent: 'claude',
        models: [{ id: 'Opus 6', name: 'Opus 6', minVersion: '9.0.0' }],
        runnable: true,
        phase: 'idle',
        start,
        openFailure: () => {}
      }}
    />
  )
  fireEvent.click(screen.getByRole('button', { name: 'Update' }))
  expect(start).toHaveBeenCalled()
})

it('shows whole 36px model rows in a 216px list at rest, searching, with a pick pending, and with a catalog warning', async () => {
  const listPx = () => {
    const row = document.querySelector<HTMLElement>('[data-agent-launch-setup]')?.parentElement
      ?.parentElement
    const px = Number(/^(\d+)px$/.exec(row?.style.height ?? '')?.[1])
    return px === 216 && px % 36 === 0 ? 'whole-216' : `cut ${row?.style.height}`
  }
  const warnedClaude = entry('claude', 'Claude', {
    catalog: {
      origin: 'probe',
      fetchedAt: 1,
      unavailable: { reason: 'agentCommandNotRunnable' },
      models: MODELS.claude.map((id) => ({ id, label: id, isDefault: false, efforts: [] }))
    }
  })
  render(
    <Harness onSwitch={vi.fn()} onSet={vi.fn()} entries={[warnedClaude, entry('codex', 'Codex')]} />
  )
  // Catalog warning sits outside the 216px CommandList when models are listed so no row clips.
  const list = document.querySelector('[data-slot="command-list"]')!
  expect(list.querySelector('[role="status"]')).toBeNull()
  expect(screen.getByRole('status')).toBeTruthy()
  const states = [listPx()]
  await act(async () => fireEvent.change(search(), { target: { value: 'GPT' } }))
  states.push(listPx())
  await act(async () => fireEvent.change(search(), { target: { value: '' } }))
  await act(async () => fireEvent.click(screen.getByRole('tab', { name: 'Codex' })))
  states.push(listPx())
  await act(async () => fireEvent.change(search(), { target: { value: 'GPT' } }))
  states.push(listPx())
  expect(states).toEqual(['whole-216', 'whole-216', 'whole-216', 'whole-216'])
})

it('applies nothing live when the composer refuses a running-agent pick', async () => {
  const onSet = vi.fn()
  render(<Harness onSwitch={vi.fn()} onSet={onSet} accept={false} />)
  await act(async () => fireEvent.click(screen.getByRole('option', { name: /Opus 5\.5/ })))
  expect(onSet).not.toHaveBeenCalled()
})

it('renders mock switcher geometry for rail tiles, 36px rows, 38px search bar with clear button, and 292px body', async () => {
  const entries = [
    entry('claude', 'Claude'),
    entry('codex', 'Codex'),
    entry('opencode', 'OpenCode', { surfaces: [] })
  ]
  render(<Harness onSwitch={vi.fn()} onSet={vi.fn()} entries={entries} />)
  const selected = screen.getByRole('tab', { name: 'Claude' })
  const other = screen.getByRole('tab', { name: 'Codex' })
  for (const tab of [selected, other]) {
    // 30x30 tile with 8px radius, centered in the 40px rail, icons always full foreground color.
    expect(tab.classList).toContain('size-[30px]')
    expect(tab.classList).toContain('rounded-[8px]')
    expect(tab.classList).toContain('mx-auto')
    expect(tab.classList).toContain('text-foreground')
    expect(tab.className).not.toContain('text-muted-foreground')
    expect(tab.className).not.toMatch(/opacity-40|opacity-60/)
  }
  expect(selected.classList).toContain('bg-foreground/8')
  expect(selected.className).not.toMatch(/w-full|rounded-r-none|rounded-l/)
  const railCol = selected.closest('[role="tablist"]')?.parentElement
  expect(railCol?.classList).toContain('w-10')
  const paneCol = railCol?.nextElementSibling as HTMLElement
  expect(paneCol.classList).toContain('border-l')
  expect(paneCol.className).not.toMatch(/bg-muted\/55|rounded-lg/)

  // 38px full-width search bar with 14px icon at 50%, 13px input, mock placeholder/aria-label, 20x20 clear button.
  const input = search()
  expect(input.getAttribute('placeholder')).toBe('Search all models and agents…')
  expect(input.getAttribute('aria-label')).toBe('Search all models and agents…')
  expect(input.className).toContain('text-[13px]')
  const searchWrapper = input.closest('[data-cmdk-input-wrapper]') as HTMLElement
  expect(searchWrapper.classList).toContain('h-[38px]')
  expect(searchWrapper.classList).toContain('border-b')
  const searchIcon = searchWrapper.querySelector('svg')
  expect(searchIcon?.getAttribute('class')).toContain('size-3.5')
  expect(searchIcon?.getAttribute('class')).toContain('opacity-50')
  expect(screen.queryByRole('button', { name: 'Clear search' })).toBeNull()

  await act(async () => fireEvent.change(input, { target: { value: 'GPT' } }))
  const clearBtn = screen.getByRole('button', { name: 'Clear search' })
  expect(clearBtn.classList).toContain('size-5')
  // Legacy tag pill on legacy model in search results.
  const legacyOption = screen.getByRole('option', { name: /GPT.*6\.1 Terra/ })
  expect(legacyOption.querySelector('[data-legacy-tag]')?.textContent).toBe('Legacy')
  const nonLegacyOption = screen.getByRole('option', { name: /GPT.*6\.2-Sol/ })
  expect(nonLegacyOption.querySelector('[data-legacy-tag]')).toBeNull()

  await act(async () => fireEvent.click(clearBtn))
  expect(input.value).toBe('')

  // 36px square full-bleed rows and 38px effort footer -> 38 + 216 + 38 = 292px body.
  const command = document.querySelector('[data-slot="command"]') as HTMLElement
  expect(command.className).toContain('[&_[cmdk-group]]:p-0')
  expect(command.className).toContain('[&_[cmdk-item]]:h-9')
  expect(command.className).toContain('[&_[cmdk-item]]:rounded-none')
  const railRow = railCol?.parentElement as HTMLElement
  expect(railRow.style.height).toBe('216px')
  const footer = document.querySelector(
    '[data-agent-launch-picker] > [data-agent-launch-setup] > div:last-child'
  ) as HTMLElement
  expect(footer.classList).toContain('h-[38px]')
  expect(footer.classList).toContain('border-t')
})

it('labels the switching trigger with 12px icon, model, short effort, no dots, WCAG accessible name and aria-description', () => {
  const effortOption: SessionOptionDescriptor = {
    id: 'effort',
    category: 'thought_level',
    label: 'Effort',
    transport: 'agent-session',
    settable: true,
    valueSource: 'reported',
    kind: {
      type: 'select',
      currentValue: 'medium',
      choices: [
        { value: 'low', label: 'Low' },
        { value: 'medium', label: 'Medium' },
        { value: 'high', label: 'High' },
        { value: 'xhigh', label: 'Extra high' }
      ]
    }
  }
  const fastOption: SessionOptionDescriptor = {
    id: 'fastMode',
    label: 'Fast mode',
    transport: 'agent-session',
    settable: true,
    valueSource: 'reported',
    kind: { type: 'boolean', currentValue: true }
  }
  render(
    <Harness onSwitch={vi.fn()} onSet={vi.fn()} snapshot={[...LIVE, effortOption, fastOption]} />
  )
  const trigger = screen.getByRole('button', { name: 'Sonnet 5.5 Med Fast, Claude' })
  const label = trigger.querySelector('[data-composer-label]')!
  const iconWrap = label.querySelector('[data-agent-icon="claude"]')
  expect(iconWrap?.getAttribute('aria-hidden')).toBe('true')
  expect(iconWrap?.querySelector('svg')?.getAttribute('width')).toBe('12')
  expect(label.textContent).toBe('Sonnet 5.5Med Fast')
  expect(label.textContent).not.toContain('Claude')
  expect(label.textContent).not.toContain('·')
  expect(trigger.getAttribute('aria-description')).toBe('Medium')

  cleanup()
  render(
    <Harness
      onSwitch={vi.fn()}
      onSet={vi.fn()}
      initialPick={{ agent: 'codex', model: 'GPT-6.2-Sol', effort: 'xhigh' }}
    />
  )
  const pendingTrigger = screen.getByRole('button', { name: 'GPT-6.2-Sol XHigh, Codex' })
  expect(pendingTrigger.getAttribute('aria-description')).toBe(
    'Extra high. Switches to Codex for your next message'
  )

  cleanup()
  render(
    <Harness
      onSwitch={vi.fn()}
      onSet={vi.fn()}
      initialPick={{ agent: 'codex', model: 'GPT-6.2-Sol', effort: 'default' }}
    />
  )
  expect(screen.getByRole('button', { name: 'GPT-6.2-Sol, Codex' })).toBeTruthy()
})

it('keeps the launch picker and gate-off trigger byte-identical to main when switching is off', async () => {
  release.on = false
  const effortOption: SessionOptionDescriptor = {
    id: 'effort',
    category: 'thought_level',
    label: 'Effort',
    transport: 'agent-session',
    settable: true,
    valueSource: 'reported',
    kind: {
      type: 'select',
      currentValue: 'medium',
      choices: [{ value: 'medium', label: 'Medium' }]
    }
  }
  const fastOption: SessionOptionDescriptor = {
    id: 'fastMode',
    label: 'Fast mode',
    transport: 'agent-session',
    settable: true,
    valueSource: 'reported',
    kind: { type: 'boolean', currentValue: true }
  }
  render(
    <Harness onSwitch={vi.fn()} onSet={vi.fn()} snapshot={[...LIVE, effortOption, fastOption]} />
  )
  const offTrigger = screen.getByRole('button', {
    name: 'Model Sonnet 5.5 · Medium, Effort Med · Fast'
  })
  expect(offTrigger.querySelector('[data-agent-icon]')).toBeNull()
  expect(offTrigger.getAttribute('aria-description')).toBeNull()
  expect(offTrigger.querySelector('[data-composer-label]')?.textContent).toBe(
    'Sonnet 5.5Med · Fast'
  )

  cleanup()
  const launchScope = {}
  render(
    <TooltipProvider>
      <AgentLaunchPickerDropdown
        entries={ENTRIES}
        agent="claude"
        draftScope={launchScope}
        onPaneChange={vi.fn()}
        onPick={vi.fn()}
        onClose={vi.fn()}
      />
    </TooltipProvider>
  )
  const root = document.querySelector<HTMLElement>('[data-agent-launch-picker]')!
  expect(root.style.height).toContain('calc(max(17rem,')
  const selectedTab = screen.getByRole('tab', { name: 'Claude' })
  const otherTab = screen.getByRole('tab', { name: 'Codex' })
  expect(selectedTab.className).toContain('w-full rounded-l-md rounded-r-none bg-muted/55')
  expect(otherTab.className).toContain('w-[42px] rounded-md text-muted-foreground')
  const railCol = selectedTab.closest('[role="tablist"]')?.parentElement as HTMLElement
  expect(railCol.classList).toContain('w-12')
  const paneCol = railCol.nextElementSibling as HTMLElement
  expect(paneCol.classList).toContain('rounded-lg')
  expect(paneCol.classList).toContain('bg-muted/55')
  expect(paneCol.className).not.toContain('border-l')
  const input = search()
  expect(input.getAttribute('placeholder')).toBe('Search all agents & models…')
  expect(input.closest('[data-cmdk-input-wrapper]')?.className).toContain('bg-muted/70')
  const command = document.querySelector('[data-slot="command"]') as HTMLElement
  expect(command.className).toContain('[&_[cmdk-group]]:p-1')
  expect(command.className).toContain('[&_[cmdk-item]]:h-8')
  await act(async () => fireEvent.change(input, { target: { value: 'GPT' } }))
  // Launch picker hides the rail during search and does not add switcher-only legacy pills.
  expect(railCol.classList).toContain('hidden')
  expect(screen.queryByRole('button', { name: 'Clear search' })).toBeNull()
  expect(document.querySelector('[data-legacy-tag]')).toBeNull()
})
