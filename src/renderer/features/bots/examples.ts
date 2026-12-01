import type { Message } from '../../i18n/en';

export interface ExampleBot {
  id: 'harbor' | 'atlas' | 'quill';
  name: Message;
  role: Message;
  title: Message;
  prompt: Message;
  reply: Message;
  time: string;
}

export const exampleBots: readonly ExampleBot[] = [
  {
    id: 'harbor',
    name: 'harbor',
    role: 'harborRole',
    title: 'harborPreview',
    prompt: 'planningPrompt',
    reply: 'planningReply',
    time: '9:41',
  },
  {
    id: 'atlas',
    name: 'atlas',
    role: 'atlasRole',
    title: 'atlasPreview',
    prompt: 'researchPrompt',
    reply: 'researchReply',
    time: '9:18',
  },
  {
    id: 'quill',
    name: 'quill',
    role: 'quillRole',
    title: 'quillPreview',
    prompt: 'writingPrompt',
    reply: 'writingReply',
    time: '8:52',
  },
];
