import { createSignal } from 'solid-js';

const [speakingMessageId, setSpeakingMessageId] = createSignal<string | null>(null);

/**
 * Strips Markdown formatting and fenced code blocks so Web Speech Synthesis
 * reads natural prose cleanly without spelling out punctuation.
 */
export function stripMarkdownForSpeech(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]+\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_~>-]{1,3}/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isSpeechTtsSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.speechSynthesis !== 'undefined' &&
    typeof SpeechSynthesisUtterance !== 'undefined'
  );
}

export function stopSpeechTts(): void {
  if (isSpeechTtsSupported()) {
    try {
      window.speechSynthesis.cancel();
    } catch {
      // Ignore synthesis cancel errors.
    }
  }
  setSpeakingMessageId(null);
}

export function toggleSpeakMessage(messageId: string, rawText: string): void {
  if (!isSpeechTtsSupported()) return;
  if (speakingMessageId() === messageId) {
    stopSpeechTts();
    return;
  }
  stopSpeechTts();
  const text = stripMarkdownForSpeech(rawText);
  if (!text) return;
  const utterance = new SpeechSynthesisUtterance(text.slice(0, 6000));
  const hasCjk = /[\u4e00-\u9fff]/.test(text);
  utterance.lang = hasCjk ? 'zh-CN' : 'en-US';
  utterance.rate = 1.05;
  utterance.onend = () => {
    if (speakingMessageId() === messageId) setSpeakingMessageId(null);
  };
  utterance.onerror = () => {
    if (speakingMessageId() === messageId) setSpeakingMessageId(null);
  };
  setSpeakingMessageId(messageId);
  try {
    window.speechSynthesis.speak(utterance);
  } catch {
    setSpeakingMessageId(null);
  }
}

export function useSpeakingMessageId() {
  return speakingMessageId;
}
