/**
 * Shared context-window soft-cap constant across Desktop main/renderer layers.
 *
 * Models with physical context windows larger than this threshold default to this
 * soft cap for auto-compaction and context metering unless the BOT explicitly opts
 * into `allowExtendedContextWindow`.
 */
export const EXTENDED_CONTEXT_SOFT_CAP = 500_000;
