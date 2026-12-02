import type { DesktopStaticKey } from '@tidehand/i18n/desktop';

export interface ExampleBot {
  id: 'harbor' | 'atlas' | 'quill';
  name: DesktopStaticKey;
  role: DesktopStaticKey;
  title: DesktopStaticKey;
  prompt: DesktopStaticKey;
  reply: DesktopStaticKey;
  time: string;
}

export const exampleBots: readonly ExampleBot[] = [
  {
    id: 'harbor',
    name: 'desktop.base.harbor',
    role: 'desktop.base.harborRole',
    title: 'desktop.base.harborPreview',
    prompt: 'desktop.base.planningPrompt',
    reply: 'desktop.base.planningReply',
    time: '9:41',
  },
  {
    id: 'atlas',
    name: 'desktop.base.atlas',
    role: 'desktop.base.atlasRole',
    title: 'desktop.base.atlasPreview',
    prompt: 'desktop.base.researchPrompt',
    reply: 'desktop.base.researchReply',
    time: '9:18',
  },
  {
    id: 'quill',
    name: 'desktop.base.quill',
    role: 'desktop.base.quillRole',
    title: 'desktop.base.quillPreview',
    prompt: 'desktop.base.writingPrompt',
    reply: 'desktop.base.writingReply',
    time: '8:52',
  },
];
