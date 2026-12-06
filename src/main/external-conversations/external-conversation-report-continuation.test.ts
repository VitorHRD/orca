import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentPaneChange } from '../agent-hooks/observations/agent-transition-detector'
import type { AgentStatusIpcPayload } from '../../shared/agent-status/contracts/agent-status-ipc-payload'
import type { AgentJournalTurnOutcome } from '../../shared/agent-status/lifecycle/agent-turn-outcome'
import type {
  AgentJournalMessageItem,
  AgentJournalRenderItem,
  AgentJournalSubmission
} from '../../shared/agent-session/journal/agent-session-journal-types'
import { agentJournalSubmissionKey } from '../../shared/agent-session/journal/agent-session-journal-item-key'
import type { AgentSessionExecutionLocation } from '../../shared/agent-session/lifecycle/agent-session-record'
import { LOCAL_EXECUTION_HOST_ID } from '../../shared/execution-host/execution-host'
import { fillJournalConnectorReplies } from '../native-chat/agent-session-journal/connector-replies/journal-connector-replies'
import { storedMessageBody } from '../native-chat/agent-session-journal/durable-rows/journal-storage-schema'
import { setConnectorClaimSource } from '../native-chat/agent-session-wire/recovery/structured-agent-session-connector-claims'
import { continuationEnvelopeOf } from '../native-chat/agent-session-wire/recovery/structured-agent-session-restart-continuation-envelope'
import { usageLimitContinueMutation } from '../native-chat/agent-session-wire/recovery/structured-agent-session-usage-limit-continue-message'
import type { ConversationChat } from './external-conversation-chat'
import { DeliveryReceipts } from './external-conversation-delivery-receipts'
import type { ConversationEvent } from './external-conversation-events'
import type { ExternalConversationHost } from './external-conversation-host'
import { reportConversationFor } from './external-conversation-report-claim'
import { conversationReplyFill } from './external-conversation-reply-fill'
import { usageLimitReplyPause } from './external-conversation-reply-pause'
import { ConnectorReplyRecovery } from './external-conversation-reply-recovery'
import { conversationHeardTurn } from './external-conversation-restart-cuts'
import { ExternalConversationSeam } from './external-conversation-seam'
import {
  claimsConversationReport,
  isConversationReport,
  opensConversationReport
} from './external-conversation-turn-opener'
import {
  assistantMessageItem,
  LINK,
  NOW,
  openReportContinuationStore,
  OTHER_THREAD,
  PANE_KEY,
  REPLY_TEXT,
  RESETS_AT,
  RESTART_ACTIVITY,
  SESSION_ID,
  THREAD,
  turnRecordItem,
  usageLimitStatusItem,
  WORKTREE_ID
} from './external-conversation-report-continuation.test-fixture'

type TurnCompletionEmit = Parameters<ConversationChat['subscribeTurnCompletions']>[0]['emit']

const SCOPE: AgentSessionExecutionLocation = {
  executionHostId: LOCAL_EXECUTION_HOST_ID,
  wslDistro: null,
  workspaceId: WORKTREE_ID,
  workspaceKind: 'folder'
}

function createRig() {
  const backing = openReportContinuationStore()
  let items: AgentJournalRenderItem[] = []
  let submissions: AgentJournalSubmission[] = []
  let sequence = 20
  let currentRow: AgentStatusIpcPayload | null = null
  let activeTurnOpener: AgentJournalRenderItem | null = null
  let nextOperationWindowHook: (() => Promise<void> | void) | null = null
  const paneListeners = new Set<(change: AgentPaneChange) => void>()
  const completionListeners = new Set<TurnCompletionEmit>()

  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test chat host implements only the methods exercised by ExternalConversationSeam and ConnectorReplyRecovery.
  const chat = {
    deps: {
      store: { getConversation: (id: string) => (id === SESSION_ID ? { currentFence: 1 } : null) }
    },
    conversation: async () => ({ journal: { queuedMessages: { returned: async () => [] } } }),
    publishedWork: (id: string) =>
      id === SESSION_ID
        ? { working: currentRow?.state === 'working', activeTurnOpener, actionablePrompts: [] }
        : undefined,
    subscribeTurnCompletions: (sub: { emit: TurnCompletionEmit }) => {
      completionListeners.add(sub.emit)
      return () => completionListeners.delete(sub.emit)
    },
    observeJournalPublications: () => () => {},
    journalReads: async () => ({
      operationWindow: async () => {
        const hook = nextOperationWindowHook
        nextOperationWindowHook = null
        await hook?.()
        return {
          snapshot: {
            sessionId: SESSION_ID,
            cursor: { epoch: 'e1', sequence },
            items,
            submissions
          },
          complete: true
        }
      },
      canonicalItemIds: async (ids: readonly string[]) =>
        ids.map((itemId) => ({ itemId, canonicalItemId: itemId })),
      turnAttribution: async () => ({
        cursor: { epoch: 'e1', sequence },
        turnItemId: items.at(-1)?.itemId ?? 'turn',
        opener: activeTurnOpener,
        stamps: [],
        messages: activeTurnOpener ? [activeTurnOpener] : []
      })
    })
  } as unknown as ConversationChat

  const host: ExternalConversationHost = {
    chat: { current: () => chat, ensure: async () => chat, onChanged: () => () => {} },
    bots: {
      refusal: () => null,
      open: async () => ({ worktreeId: WORKTREE_ID, sessionId: SESSION_ID, agent: 'antigravity' }),
      workLinks: async () => []
    }
  }
  const fill = conversationReplyFill(
    () => backing.replyJournal,
    () => {},
    usageLimitReplyPause(
      () => backing.replyJournal,
      async () => 'pending',
      async () => RESETS_AT
    )
  )

  let recovery: ConnectorReplyRecovery
  let seam: ExternalConversationSeam
  let events: ConversationEvent[] = []
  let release: () => void

  function bootProcess(): void {
    release?.()
    seam?.dispose('connectors_disabled')
    setConnectorClaimSource(null)
    events = []
    recovery = new ConnectorReplyRecovery({
      journal: () => backing.replyJournal,
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: recovery reads only journalReads, conversation, observeJournalPublications.
      chat: () => chat as never,
      hasSession: () => true,
      isBot: () => true,
      agentOf: () => 'antigravity',
      fillTurn: fill,
      filled: () => {},
      reportConversationOf: (id) => reportConversationFor(backing.store, id),
      continuationsSettled: Promise.resolve()
    })
    setConnectorClaimSource((id, cut) => recovery.claimFor(id, cut))
    seam = new ExternalConversationSeam({
      store: backing.store,
      receipts: new DeliveryReceipts(() => backing.orchDb),
      onWorkspaceRemoved: () => () => {},
      readHookRow: (key) => (key === PANE_KEY ? currentRow : null),
      onAgentPaneChange: (listener) => {
        paneListeners.add(listener)
        return () => paneListeners.delete(listener)
      },
      replyFill: () => fill,
      actsForOf: () => 'owner',
      promptsAudience: () => true
    })
    release = seam.watch(host, (event) => {
      if (event.kind !== 'snapshot') {
        events.push(event)
      }
    })
  }

  bootProcess()

  const pushItem = (entry: Omit<AgentJournalRenderItem, 'revision' | 'sequence'>) => {
    sequence += 1
    items = [...items, { ...entry, revision: 1, sequence }]
  }

  function admitMessage(
    messageId: string,
    body: AgentJournalMessageItem,
    answeredInTurn?: { turnItemId: string; via: 'start' | 'steer' }
  ): AgentJournalRenderItem {
    const { item, submission } = backing.admitToJournal(messageId, body, answeredInTurn)
    sequence = Math.max(sequence, item.sequence) + 1
    items = [...items, item]
    submissions = [...submissions, submission]
    return item
  }

  function startTurn(opener: AgentJournalRenderItem, at: number): boolean {
    activeTurnOpener = opener
    currentRow = {
      paneKey: PANE_KEY,
      state: 'working',
      prompt: '',
      connectionId: null,
      receivedAt: at,
      stateStartedAt: at,
      structuredHost: 'owned'
    }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: ConversationEvents reads only paneKey.
    paneListeners.forEach((listener) => listener({ paneKey: PANE_KEY } as AgentPaneChange))
    return seam.conversationTurn(host.chat, SESSION_ID)
  }

  async function endTurn(input: {
    turnItemId: string
    turnId: string
    opener: AgentJournalRenderItem
    outcome: AgentJournalTurnOutcome
    at: number
    assistantText?: string
    usageLimit?: boolean
  }): Promise<void> {
    if (input.assistantText) {
      pushItem(assistantMessageItem(input.turnItemId, input.at, input.assistantText))
    }
    if (input.usageLimit) {
      pushItem(usageLimitStatusItem(input.turnItemId, input.at))
    }
    pushItem(
      turnRecordItem({
        turnItemId: input.turnItemId,
        turnId: input.turnId,
        openerItemId: input.opener.itemId,
        at: input.at,
        state: 'completed',
        outcome: input.outcome
      })
    )
    currentRow = {
      paneKey: PANE_KEY,
      state: 'done',
      prompt: '',
      connectionId: null,
      receivedAt: input.at,
      stateStartedAt: input.at,
      structuredHost: 'owned'
    }
    completionListeners.forEach((emit) =>
      emit({
        type: 'completion',
        completion: {
          scope: SCOPE,
          sessionId: SESSION_ID,
          turnId: input.turnId,
          outcome: input.outcome,
          completedAt: input.at,
          journalCursor: { epoch: 'e1', sequence }
        }
      })
    )
    for (let i = 0; i < 6; i += 1) {
      await new Promise((resolve) => setImmediate(resolve))
    }
  }

  function simulateRestartAfterCut(input?: {
    turnItemId: string
    turnId: string
    opener: AgentJournalRenderItem
    at: number
    assistantText?: string
  }): void {
    if (input?.assistantText) {
      pushItem(assistantMessageItem(input.turnItemId, input.at, input.assistantText))
    }
    if (input) {
      pushItem(
        turnRecordItem({
          turnItemId: input.turnItemId,
          turnId: input.turnId,
          openerItemId: input.opener.itemId,
          at: input.at,
          state: 'interrupted'
        })
      )
    }
    activeTurnOpener = null
    currentRow = null
    bootProcess()
  }

  function postedThreadReplies() {
    const turnEndedEvents = events.filter(
      (event): event is Extract<ConversationEvent, { kind: 'turn-ended' }> =>
        event.kind === 'turn-ended'
    )
    const turnEndedMessages = turnEndedEvents
      .filter((event) => typeof event.lastAssistantMessage === 'string')
      .map((event) => event.lastAssistantMessage!)
    return { outboxAnswers: backing.outboxAnswers(), turnEndedMessages, turnEndedEvents }
  }

  return {
    journalDb: backing.journalDb,
    admitMessage,
    buildRealWorkerDoneBody: backing.buildRealWorkerDoneBody,
    startTurn,
    endTurn,
    simulateRestartAfterCut,
    postedThreadReplies,
    setLinks: backing.setLinks,
    onNextOperationWindow: (hook: () => Promise<void> | void) => {
      nextOperationWindowHook = hook
    },
    cleanup: () => {
      release()
      seam.dispose('connectors_disabled')
      setConnectorClaimSource(null)
      backing.close()
    }
  }
}

const usageLimitContinue = (turnItemId: string, at: number, resetsAt = RESETS_AT) =>
  usageLimitContinueMutation({
    sessionId: SESSION_ID,
    cut: { turnItemId, resetsAt },
    at,
    expectedRuntimeFence: 1
  })

const restartContinue = (workId: string, id: string) =>
  continuationEnvelopeOf(SESSION_ID, 1, { activity: RESTART_ACTIVITY, work: { id: workId } }, id)

const slackDelivery = (deliveryId: string, text: string): AgentJournalMessageItem => ({
  kind: 'message',
  role: 'user',
  origin: 'connector',
  connectorConversation: THREAD,
  connectorDelivery: { account: 'acct-1', conversation: THREAD, deliveryId },
  blocks: [{ type: 'text', text }]
})

describe('report turn continuation keeps its connector thread link', () => {
  let rig: ReturnType<typeof createRig> | null = null

  beforeEach(() => {
    rig = createRig()
  })

  afterEach(() => {
    rig?.cleanup()
    rig = null
  })

  it('case (a): worker_done report turn cut by usage limit and continued (including multi-hop) posts to thread', async () => {
    const r = rig!
    const reportBody = r.buildRealWorkerDoneBody()
    expect(isConversationReport(reportBody)).toBe(true)

    const opener1 = r.admitMessage('msg-worker-done', reportBody)
    expect(r.startTurn(opener1, NOW)).toBe(true)
    await r.endTurn({
      turnItemId: 'item:turn-1',
      turnId: 'provider-turn-1',
      opener: opener1,
      outcome: 'failure',
      at: NOW + 1_000,
      usageLimit: true
    })

    const cont1 = await usageLimitContinue('item:turn-1', RESETS_AT + 1_000)
    expect(cont1.body.connectorClaim).toEqual({
      cutTurnId: 'item:turn-1',
      cutKind: 'usage_limit',
      origin: [],
      reportConversation: THREAD
    })

    const opener2 = r.admitMessage(cont1.envelope.clientOperationId, cont1.body)
    expect(r.startTurn(opener2, RESETS_AT + 2_000)).toBe(true)
    await r.endTurn({
      turnItemId: 'item:turn-2',
      turnId: 'provider-turn-2',
      opener: opener2,
      outcome: 'failure',
      at: RESETS_AT + 3_000,
      usageLimit: true
    })

    const cont2 = await usageLimitContinue('item:turn-2', RESETS_AT + 61_000, RESETS_AT + 60_000)
    expect(cont2.body.connectorClaim).toEqual({
      cutTurnId: 'item:turn-2',
      cutKind: 'usage_limit',
      origin: [],
      reportConversation: THREAD
    })

    const opener3 = r.admitMessage(cont2.envelope.clientOperationId, cont2.body)
    expect(r.startTurn(opener3, RESETS_AT + 62_000)).toBe(true)
    await r.endTurn({
      turnItemId: 'item:turn-3',
      turnId: 'provider-turn-3',
      opener: opener3,
      outcome: 'success',
      at: RESETS_AT + 65_000,
      assistantText: REPLY_TEXT
    })

    const posted = r.postedThreadReplies()
    expect(posted.outboxAnswers).toEqual([])
    expect(posted.turnEndedMessages).toEqual([REPLY_TEXT])
    expect(posted.turnEndedEvents.at(-1)).toMatchObject({
      stopReason: 'success',
      origin: 'delivery',
      turnFor: 'owner',
      lastAssistantMessage: REPLY_TEXT
    })
  })

  it('case (b): worker_done report turn cut by restart and continued posts to thread (turn cut and send cut)', async () => {
    const r = rig!
    const reportBody = r.buildRealWorkerDoneBody()
    expect(isConversationReport(reportBody)).toBe(true)

    const opener1 = r.admitMessage('msg-worker-done-restart', reportBody)
    expect(r.startTurn(opener1, NOW)).toBe(true)
    r.simulateRestartAfterCut({
      turnItemId: 'item:turn-restart-1',
      turnId: 'provider-turn-restart-1',
      opener: opener1,
      at: NOW + 1_000
    })

    const continuation = await restartContinue(
      'provider-turn-restart-1',
      'msg-restart-continue-report'
    )
    expect(continuation.body.connectorClaim).toEqual({
      cutTurnId: 'provider-turn-restart-1',
      cutKind: 'restart',
      origin: [],
      reportConversation: THREAD
    })

    const opener2 = r.admitMessage(continuation.envelope.clientOperationId, continuation.body)
    expect(
      conversationHeardTurn(
        { link: LINK, workspace: { worktreeId: WORKTREE_ID, sshHostId: null } },
        opener2
      )
    ).toBe(true)
    expect(r.startTurn(opener2, NOW + 5_000)).toBe(true)
    await r.endTurn({
      turnItemId: 'item:turn-restart-2',
      turnId: 'provider-turn-restart-2',
      opener: opener2,
      outcome: 'success',
      at: NOW + 8_000,
      assistantText: REPLY_TEXT
    })

    const posted = r.postedThreadReplies()
    expect(posted.outboxAnswers).toEqual([])
    expect(posted.turnEndedMessages).toEqual([REPLY_TEXT])
    expect(posted.turnEndedEvents.at(-1)).toMatchObject({
      stopReason: 'success',
      origin: 'delivery',
      turnFor: 'owner',
      lastAssistantMessage: REPLY_TEXT
    })

    const openerSendCut = r.admitMessage('msg-worker-done-send-cut', reportBody)
    r.simulateRestartAfterCut()
    const sendCutCont = await restartContinue(
      'msg-worker-done-send-cut',
      'msg-restart-continue-send-cut'
    )
    expect(openerSendCut.itemId).toBe(agentJournalSubmissionKey('msg-worker-done-send-cut'))
    expect(sendCutCont.body.connectorClaim).toEqual({
      cutTurnId: 'msg-worker-done-send-cut',
      cutKind: 'restart',
      origin: [],
      reportConversation: THREAD
    })
  })

  it('case (c): Slack-message turn cut by usage limit or restart and continued still posts once (no double post)', async () => {
    const r = rig!
    const opener1 = r.admitMessage('msg-delivery-1', slackDelivery('d-1', 'check PR #57338'))
    r.startTurn(opener1, NOW)
    await r.endTurn({
      turnItemId: 'item:turn-1',
      turnId: 'provider-turn-1',
      opener: opener1,
      outcome: 'failure',
      at: NOW + 1_000,
      usageLimit: true
    })

    const cont1 = await usageLimitContinue('item:turn-1', RESETS_AT + 1_000)
    expect(cont1.body.connectorClaim?.origin.map((s) => s.deliveryId)).toEqual(['d-1'])
    expect(cont1.body.connectorClaim?.reportConversation).toBeUndefined()

    const opener2 = r.admitMessage(cont1.envelope.clientOperationId, cont1.body)
    expect(r.startTurn(opener2, RESETS_AT + 2_000)).toBe(true)
    await r.endTurn({
      turnItemId: 'item:turn-2',
      turnId: 'provider-turn-2',
      opener: opener2,
      outcome: 'success',
      at: RESETS_AT + 5_000,
      assistantText: REPLY_TEXT
    })
    expect(r.postedThreadReplies().outboxAnswers).toEqual([
      { deliveryId: 'd-1', outcome: 'answered', prose: REPLY_TEXT }
    ])
    expect(r.postedThreadReplies().turnEndedMessages).toEqual([])

    const opener3 = r.admitMessage(
      'msg-delivery-restart',
      slackDelivery('d-restart', 'check again')
    )
    r.startTurn(opener3, RESETS_AT + 10_000)
    r.simulateRestartAfterCut({
      turnItemId: 'item:turn-restart-1',
      turnId: 'provider-turn-restart-1',
      opener: opener3,
      at: RESETS_AT + 11_000
    })
    const cont2 = await restartContinue('provider-turn-restart-1', 'msg-restart-continue-delivery')
    expect(cont2.body.connectorClaim?.origin.map((s) => s.deliveryId)).toEqual(['d-restart'])
    expect(cont2.body.connectorClaim?.reportConversation).toBeUndefined()

    const opener4 = r.admitMessage(cont2.envelope.clientOperationId, cont2.body)
    expect(r.startTurn(opener4, RESETS_AT + 15_000)).toBe(true)
    await r.endTurn({
      turnItemId: 'item:turn-restart-2',
      turnId: 'provider-turn-restart-2',
      opener: opener4,
      outcome: 'success',
      at: RESETS_AT + 18_000,
      assistantText: REPLY_TEXT
    })
    expect(r.postedThreadReplies().outboxAnswers).toEqual([
      { deliveryId: 'd-1', outcome: 'answered', prose: REPLY_TEXT },
      { deliveryId: 'd-restart', outcome: 'answered', prose: REPLY_TEXT }
    ])
    expect(r.postedThreadReplies().turnEndedMessages).toEqual([])
  })

  it('case (d): uncut worker_done report turn posts once', async () => {
    const r = rig!
    const reportBody = r.buildRealWorkerDoneBody()
    expect(isConversationReport(reportBody)).toBe(true)

    const opener = r.admitMessage('msg-worker-done', reportBody)
    expect(r.startTurn(opener, NOW)).toBe(true)
    await r.endTurn({
      turnItemId: 'item:turn-1',
      turnId: 'provider-turn-1',
      opener,
      outcome: 'success',
      at: NOW + 3_000,
      assistantText: REPLY_TEXT
    })

    const posted = r.postedThreadReplies()
    expect(posted.outboxAnswers).toEqual([])
    expect(posted.turnEndedMessages).toEqual([REPLY_TEXT])
    expect(posted.turnEndedEvents.at(-1)).toMatchObject({
      stopReason: 'success',
      origin: 'delivery',
      turnFor: 'owner',
      lastAssistantMessage: REPLY_TEXT
    })
  })

  it('case (e): cut report turn stays in Orca when unlinked, relinked to another thread, or linked to home chat', async () => {
    const r = rig!
    const opener1 = r.admitMessage('msg-worker-done', r.buildRealWorkerDoneBody())
    expect(r.startTurn(opener1, NOW)).toBe(true)
    await r.endTurn({
      turnItemId: 'item:turn-1',
      turnId: 'provider-turn-1',
      opener: opener1,
      outcome: 'failure',
      at: NOW + 1_000,
      usageLimit: true
    })

    r.setLinks([])
    expect(
      (await usageLimitContinue('item:turn-1', RESETS_AT + 1_000)).body.connectorClaim
    ).toBeUndefined()

    r.setLinks([{ ...LINK, bot: { kind: 'bot-chat', botId: 'agent-ux' } }])
    expect(
      (await usageLimitContinue('item:turn-1', RESETS_AT + 2_000)).body.connectorClaim
    ).toBeUndefined()

    r.setLinks([{ ...LINK }])
    const contClaimed = await usageLimitContinue('item:turn-1', RESETS_AT + 3_000)
    expect(contClaimed.body.connectorClaim?.reportConversation).toEqual(THREAD)

    const opener2 = r.admitMessage(contClaimed.envelope.clientOperationId, contClaimed.body)
    expect(r.startTurn(opener2, RESETS_AT + 4_000)).toBe(true)
    r.setLinks([{ ...LINK, ...OTHER_THREAD }])
    await r.endTurn({
      turnItemId: 'item:turn-2',
      turnId: 'provider-turn-2',
      opener: opener2,
      outcome: 'success',
      at: RESETS_AT + 6_000,
      assistantText: REPLY_TEXT
    })

    expect(r.postedThreadReplies().turnEndedMessages).toEqual([])
    expect(
      conversationHeardTurn(
        {
          link: { ...LINK, ...OTHER_THREAD },
          workspace: { worktreeId: WORKTREE_ID, sshHostId: null }
        },
        opener2
      )
    ).toBe(false)
  })

  it('case (f): no double post when cut turn wrote partial text, finished with NO_REPLY, or had a steered delivery', async () => {
    const r = rig!
    const reportBody = r.buildRealWorkerDoneBody()

    // Restart cut with partial text + quiet continuation -> no lastAssistantMessage emitted.
    const opener1 = r.admitMessage('msg-report-partial', reportBody)
    expect(r.startTurn(opener1, NOW)).toBe(true)
    r.simulateRestartAfterCut({
      turnItemId: 'item:turn-partial-1',
      turnId: 'provider-turn-partial-1',
      opener: opener1,
      at: NOW + 1_000,
      assistantText: 'Partial answer already sent.'
    })
    const cont1 = await restartContinue('provider-turn-partial-1', 'msg-continue-quiet')
    const opener2 = r.admitMessage(cont1.envelope.clientOperationId, cont1.body)
    expect(r.startTurn(opener2, NOW + 3_000)).toBe(true)
    await r.endTurn({
      turnItemId: 'item:turn-partial-2',
      turnId: 'provider-turn-partial-2',
      opener: opener2,
      outcome: 'success',
      at: NOW + 5_000,
      assistantText: 'NO_REPLY'
    })
    expect(r.postedThreadReplies().turnEndedMessages).toEqual([])

    // Restart cut with partial text + final continuation -> only continuation's text posts.
    const opener3 = r.admitMessage('msg-report-partial-2', reportBody)
    expect(r.startTurn(opener3, NOW + 10_000)).toBe(true)
    r.simulateRestartAfterCut({
      turnItemId: 'item:turn-partial-3',
      turnId: 'provider-turn-partial-3',
      opener: opener3,
      at: NOW + 11_000,
      assistantText: 'Draft before restart.'
    })
    const cont2 = await restartContinue('provider-turn-partial-3', 'msg-continue-final')
    const opener4 = r.admitMessage(cont2.envelope.clientOperationId, cont2.body)
    expect(r.startTurn(opener4, NOW + 13_000)).toBe(true)
    await r.endTurn({
      turnItemId: 'item:turn-partial-4',
      turnId: 'provider-turn-partial-4',
      opener: opener4,
      outcome: 'success',
      at: NOW + 15_000,
      assistantText: REPLY_TEXT
    })
    expect(r.postedThreadReplies().turnEndedMessages).toEqual([REPLY_TEXT])

    // Usage-limit cut with partial text + NO_REPLY continuation -> no lastAssistantMessage on continuation.
    const opener4b = r.admitMessage('msg-report-limit-partial', reportBody)
    expect(r.startTurn(opener4b, NOW + 16_000)).toBe(true)
    await r.endTurn({
      turnItemId: 'item:turn-limit-partial-1',
      turnId: 'provider-turn-limit-partial-1',
      opener: opener4b,
      outcome: 'failure',
      at: NOW + 17_000,
      assistantText: 'Partial before usage limit.',
      usageLimit: true
    })
    const contLimitPartial = await usageLimitContinue(
      'item:turn-limit-partial-1',
      RESETS_AT + 1_000
    )
    const opener4c = r.admitMessage(
      contLimitPartial.envelope.clientOperationId,
      contLimitPartial.body
    )
    expect(r.startTurn(opener4c, RESETS_AT + 2_000)).toBe(true)
    await r.endTurn({
      turnItemId: 'item:turn-limit-partial-2',
      turnId: 'provider-turn-limit-partial-2',
      opener: opener4c,
      outcome: 'success',
      at: RESETS_AT + 3_000,
      assistantText: 'NO_REPLY'
    })
    expect(r.postedThreadReplies().turnEndedEvents.at(-1)).toMatchObject({
      stopReason: 'success',
      origin: 'delivery'
    })
    expect(r.postedThreadReplies().turnEndedEvents.at(-1)).not.toHaveProperty(
      'lastAssistantMessage'
    )

    // Unfilled steered Slack delivery in a report turn claims through outbox only (no double post).
    const opener5a = r.admitMessage('msg-report-steered-unfilled', reportBody)
    r.admitMessage('msg-steered-unfilled', slackDelivery('d-steered-unfilled', 'check lint too'), {
      turnItemId: 'item:turn-steered-unfilled-1',
      via: 'steer'
    })
    expect(r.startTurn(opener5a, NOW + 18_000)).toBe(true)
    await r.endTurn({
      turnItemId: 'item:turn-steered-unfilled-1',
      turnId: 'provider-turn-steered-unfilled-1',
      opener: opener5a,
      outcome: 'failure',
      at: NOW + 19_000,
      usageLimit: true
    })
    const contSteeredUnfilled = await usageLimitContinue(
      'item:turn-steered-unfilled-1',
      RESETS_AT + 4_000
    )
    expect(contSteeredUnfilled.body.connectorClaim?.origin.map((s) => s.deliveryId)).toEqual([
      'd-steered-unfilled'
    ])
    expect(contSteeredUnfilled.body.connectorClaim?.reportConversation).toBeUndefined()
    const opener5b = r.admitMessage(
      contSteeredUnfilled.envelope.clientOperationId,
      contSteeredUnfilled.body
    )
    expect(r.startTurn(opener5b, RESETS_AT + 5_000)).toBe(true)
    const messagesBefore = r.postedThreadReplies().turnEndedMessages.length
    await r.endTurn({
      turnItemId: 'item:turn-steered-unfilled-2',
      turnId: 'provider-turn-steered-unfilled-2',
      opener: opener5b,
      outcome: 'success',
      at: RESETS_AT + 6_000,
      assistantText: REPLY_TEXT
    })
    expect(r.postedThreadReplies().outboxAnswers).toEqual([
      { deliveryId: 'd-steered-unfilled', outcome: 'answered', prose: REPLY_TEXT }
    ])
    expect(r.postedThreadReplies().turnEndedMessages.length).toBe(messagesBefore)

    // Already-filled steered Slack delivery in a report turn does NOT claim reportConversation.
    const opener5 = r.admitMessage('msg-report-steered', reportBody)
    r.admitMessage('msg-steered-delivery', slackDelivery('d-steered', 'also check tests'), {
      turnItemId: 'item:turn-steered-1',
      via: 'steer'
    })
    expect(r.startTurn(opener5, NOW + 20_000)).toBe(true)
    fillJournalConnectorReplies(
      r.journalDb,
      [
        {
          account: 'acct-1',
          deliveryId: 'd-steered',
          outcome: 'answered',
          answerDeliveryId: 'd-steered',
          turnItemId: 'item:turn-steered-1',
          prose: 'Already posted via outbox.'
        }
      ],
      NOW + 21_000
    )
    expect(
      (await usageLimitContinue('item:turn-steered-1', RESETS_AT + 7_000)).body.connectorClaim
    ).toBeUndefined()
  })

  it('old-format stored connectorClaim without reportConversation stays readable and tolerated', () => {
    const r = rig!
    const stored = r.admitMessage('msg-old-format', {
      kind: 'message',
      role: 'user',
      blocks: [{ type: 'text', text: 'Continue where you left off.' }],
      connectorClaim: {
        cutTurnId: 'item:old-turn',
        cutKind: 'usage_limit',
        origin: [{ account: 'acct-1', conversation: THREAD, deliveryId: 'd-old' }]
      }
    })
    const parsed = storedMessageBody.parse(stored.body)
    expect(parsed.connectorClaim).toEqual({
      cutTurnId: 'item:old-turn',
      cutKind: 'usage_limit',
      origin: [{ account: 'acct-1', conversation: THREAD, deliveryId: 'd-old' }]
    })
    expect(parsed.connectorClaim?.reportConversation).toBeUndefined()
    expect(claimsConversationReport(stored.body, THREAD)).toBe(false)
    expect(opensConversationReport(stored.body, LINK)).toBe(false)
    expect(
      conversationHeardTurn(
        { link: LINK, workspace: { worktreeId: WORKTREE_ID, sshHostId: null } },
        stored
      )
    ).toBe(true)
  })

  it('ordering invariants: unlink/relink during async read in claimReportCut or ChatTurns.news keeps reply in Orca', async () => {
    const r = rig!
    const opener1 = r.admitMessage('msg-worker-done-race', r.buildRealWorkerDoneBody())
    expect(r.startTurn(opener1, NOW)).toBe(true)
    await r.endTurn({
      turnItemId: 'item:turn-race-1',
      turnId: 'provider-turn-race-1',
      opener: opener1,
      outcome: 'failure',
      at: NOW + 1_000,
      usageLimit: true
    })

    // Invariant 1: claimReportCut re-checks current link synchronously after awaiting journal read.
    r.onNextOperationWindow(() => r.setLinks([]))
    expect(
      (await usageLimitContinue('item:turn-race-1', RESETS_AT + 1_000)).body.connectorClaim
    ).toBeUndefined()

    // Invariant 2: ChatTurns.news re-checks current link synchronously right before emitting.
    r.setLinks([{ ...LINK }])
    const cont2 = await usageLimitContinue('item:turn-race-1', RESETS_AT + 2_000)
    expect(cont2.body.connectorClaim?.reportConversation).toEqual(THREAD)

    const opener2 = r.admitMessage(cont2.envelope.clientOperationId, cont2.body)
    expect(r.startTurn(opener2, RESETS_AT + 3_000)).toBe(true)
    r.onNextOperationWindow(() => r.setLinks([]))
    await r.endTurn({
      turnItemId: 'item:turn-race-2',
      turnId: 'provider-turn-race-2',
      opener: opener2,
      outcome: 'success',
      at: RESETS_AT + 5_000,
      assistantText: REPLY_TEXT
    })
    expect(r.postedThreadReplies().turnEndedMessages).toEqual([])
  })
})
