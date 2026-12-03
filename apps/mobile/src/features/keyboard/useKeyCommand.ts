import { useEffect, useRef } from 'react';
import { subscribeKeyCommand, type KeyCommandHandler, type TideHandKeyCommandId } from './keyCommands';

/**
 * Subscribes to a hardware keyboard command while `enabled` is true.
 * Uses a stable ref so handler updates never churn LIFO stack priority.
 */
export function useKeyCommand(command: TideHandKeyCommandId, handler: KeyCommandHandler, enabled = true): void {
  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  useEffect(() => {
    if (!enabled) return;
    return subscribeKeyCommand(command, () => handlerRef.current());
  }, [command, enabled]);
}
