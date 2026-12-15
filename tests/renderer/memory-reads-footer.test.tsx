import type { MemoryReadReceipt } from '@tidehand/remote-protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryReadsFooter } from '../../src/renderer/shared/execution/MemoryReadsFooter';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

describe('MemoryReadsFooter (Desktop L1 memory read receipts)', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
  });

  const sampleReads: MemoryReadReceipt[] = [
    {
      memoryId: 'mem-1',
      preview: 'Prefer concise bullet points for release notes.',
      tier: 'essential',
      source: 'prompt',
      pinned: true,
    },
    {
      memoryId: 'mem-2',
      preview: 'Staging API port is 5439.',
      tier: 'searchable',
      source: 'search',
      until: '2026-12-31',
    },
  ];

  it('renders collapsed by default, expands into L1 left-rail list with metadata, and opens MemoryEditorModal via memory.get', async () => {
    view = renderWithProviders(() => <MemoryReadsFooter botId="bot-1" reads={sampleReads} />, {
      language: 'en',
      handlers: {
        'memory.get': (input) => {
          expect(input).toEqual({ botId: 'bot-1', id: 'mem-2' });
          return {
            status: 'active',
            memory: {
              id: 'mem-2',
              version: 3,
              botId: 'bot-1',
              text: 'Staging API port is 5439.',
              tier: 'searchable',
              status: 'active',
              enabled: true,
              until: '2026-12-31',
              sourceRefs: [],
              updatedAt: 1_700_000_000_000,
            },
          };
        },
      },
    });
    await flushUi();

    const toggle = view.container.querySelector('.memory-reads-toggle') as HTMLButtonElement | null;
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(toggle?.textContent).toContain('Referenced 2 memories');

    toggle?.click();
    await flushUi();
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');

    const rows = [...view.container.querySelectorAll('.memory-read-row')];
    expect(rows.length).toBe(2);
    expect(rows[0]?.textContent).toContain('Always-on · Pinned');
    expect(rows[1]?.textContent).toContain('Searched · Until 2026-12-31');

    (rows[1] as HTMLButtonElement).click();
    await flushUi();

    expect(view.bridge.calls.some((c) => c.action === 'memory.get')).toBe(true);
    const textarea = document.body.querySelector('textarea') as HTMLTextAreaElement | null;
    expect(textarea).not.toBeNull();
    expect(textarea?.value).toBe('Staging API port is 5439.');
  });

  it('falls back to memory.list on older remote hosts returning UNKNOWN_ACTION', async () => {
    view = renderWithProviders(() => <MemoryReadsFooter botId="bot-1" reads={[sampleReads[0]!]} />, {
      language: 'en',
      handlers: {
        'memory.get': () => {
          throw new Error('UNKNOWN_ACTION');
        },
        'memory.list': () => [
          {
            id: 'mem-1',
            version: 1,
            botId: 'bot-1',
            text: 'Prefer concise bullet points for release notes.',
            tier: 'essential',
            status: 'active',
            enabled: true,
            pinned: true,
            sourceRefs: [],
            updatedAt: 1_700_000_000_000,
          },
        ],
      },
    });
    await flushUi();

    (view.container.querySelector('.memory-reads-toggle') as HTMLButtonElement)?.click();
    await flushUi();
    (view.container.querySelector('.memory-read-row') as HTMLButtonElement)?.click();
    await flushUi();

    expect(view.bridge.calls.some((c) => c.action === 'memory.get')).toBe(true);
    expect(view.bridge.calls.some((c) => c.action === 'memory.list')).toBe(true);
    const textarea = document.body.querySelector('textarea') as HTMLTextAreaElement | null;
    expect(textarea?.value).toBe('Prefer concise bullet points for release notes.');
  });

  it('shows a calm info toast when the referenced memory was deleted', async () => {
    view = renderWithProviders(() => <MemoryReadsFooter botId="bot-1" reads={[sampleReads[0]!]} />, {
      language: 'en',
      handlers: {
        'memory.get': () => ({ memory: null, status: 'deleted' }),
      },
    });
    await flushUi();

    (view.container.querySelector('.memory-reads-toggle') as HTMLButtonElement)?.click();
    await flushUi();
    (view.container.querySelector('.memory-read-row') as HTMLButtonElement)?.click();
    await flushUi();

    expect(document.body.querySelector('textarea')).toBeNull();
    expect(document.body.textContent).toContain('This memory was already deleted or merged.');
  });
});
