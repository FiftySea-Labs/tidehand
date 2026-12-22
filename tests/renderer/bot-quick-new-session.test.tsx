import { describe, expect, it, vi } from 'vitest';
import { createBotQuickNewSessionController } from '../../src/renderer/features/bots/page/useBotQuickNewSession';

const toastMock = vi.hoisted(() => ({
  show: vi.fn(),
  info: vi.fn(),
  dismiss: vi.fn(),
}));

vi.mock('../../src/renderer/app/navigation', () => ({
  go: vi.fn(),
}));

vi.mock('../../src/renderer/app/host', () => ({
  invoke: vi.fn(),
  refreshHostViews: vi.fn(),
}));

vi.mock('../../src/renderer/ui/toast', () => ({
  toast: toastMock,
}));

describe('createBotQuickNewSessionController (P0-1 draft isolation)', () => {
  it('preserves S1 draft across startQuickNew -> Return toast and bidirectional S1 <-> S2 switches', () => {
    let selectedSid: string | undefined = 's1';
    let draft = '';
    let attachments: never[] = [];
    let annotations: Record<string, never[]> = {};
    let replyTo: undefined;
    let noticeAction: (() => void) | undefined;

    const ctrl = createBotQuickNewSessionController({
      botId: () => 'bot-1',
      hostKey: () => 'local',
      canCreate: () => true,
      selectedSessionId: () => selectedSid,
      session: () =>
        selectedSid
          ? ({
              id: selectedSid,
              botId: 'bot-1',
              title: 'T',
              version: 1,
              purpose: 'chat',
              archived: false,
              updatedAt: 1,
            } as never)
          : undefined,
      inProgress: () => false,
      queuedCount: () => 0,
      messagesLoaded: () => true,
      transcriptLength: () => (selectedSid ? 2 : 0),
      draft: () => draft,
      setDraft: ((v: string | ((prev: string) => string)) => {
        draft = typeof v === 'function' ? v(draft) : v;
      }) as never,
      stagedAttachments: () => attachments,
      setStagedAttachments: ((v: never[] | ((prev: never[]) => never[])) => {
        attachments = typeof v === 'function' ? v(attachments) : v;
      }) as never,
      stagedAnnotations: () => annotations,
      setStagedAnnotations: ((
        v: Record<string, never[]> | ((p: Record<string, never[]>) => Record<string, never[]>),
      ) => {
        annotations = typeof v === 'function' ? v(annotations) : v;
      }) as never,
      replyTo: () => replyTo,
      setReplyTo: ((v: undefined) => {
        replyTo = v;
      }) as never,
      focusInput: () => {},
      showNotice: (_text, action) => {
        noticeAction = action?.onClick;
      },
      runAction: async () => {},
      t: ((k: string) => k) as never,
    });

    // Initialize active scope to s1 (mirrors BotPage single createEffect).
    ctrl.syncActiveSession('s1');
    draft = 'Draft in S1';

    // 1. Click Quick New: navigates to /new, single effect syncs active session to undefined.
    toastMock.show.mockClear();
    ctrl.startQuickNew();
    const toastOpts = toastMock.show.mock.calls[0]?.[1] as
      | { id?: string; action?: { onClick?: () => void } }
      | undefined;
    expect(toastOpts?.id).toBe('quick-new-return');
    expect(toastOpts?.action?.onClick).toBeTypeOf('function');
    noticeAction = toastOpts?.action?.onClick;
    selectedSid = undefined;
    ctrl.syncActiveSession(undefined);
    expect(draft).toBe('');

    // 2. Click Return toast -> switches back to s1, Draft in S1 must be preserved intact!
    noticeAction?.();
    selectedSid = 's1';
    ctrl.syncActiveSession('s1');
    expect(draft).toBe('Draft in S1');

    // 3. Switch S1 -> S2 -> type Draft in S2 -> switch back to S1: zero cross-overwrite!
    ctrl.selectSession('s2');
    selectedSid = 's2';
    ctrl.syncActiveSession('s2');
    expect(draft).toBe('');
    draft = 'Draft in S2';

    ctrl.selectSession('s1');
    selectedSid = 's1';
    ctrl.syncActiveSession('s1');
    expect(draft).toBe('Draft in S1');

    ctrl.selectSession('s2');
    selectedSid = 's2';
    ctrl.syncActiveSession('s2');
    expect(draft).toBe('Draft in S2');
  });
});
