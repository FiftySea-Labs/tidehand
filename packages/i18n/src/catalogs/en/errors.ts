import { defineMessages } from '../../message';

export const enErrors = defineMessages('errors', {
  'errors.fallback.generic': 'Something went wrong. Please try again.',
  'errors.fallback.invalidInput': 'Some fields are invalid. Check your input and try again.',
  'errors.fallback.notFound': 'The requested item could not be found.',
  'errors.fallback.permission': 'Permission denied for this operation.',
  'errors.fallback.network': 'Network request failed. Check your connection and try again.',
  'errors.fallback.browser': 'Browser automation could not complete this step.',
  'errors.fallback.channel': 'Channel integration encountered an error.',
  'errors.fallback.model': 'Model request could not be completed. Check provider settings.',
  'errors.fallback.remote': 'Remote host connection failed. Check host status and try again.',
  'errors.fallback.storage': 'Local storage operation failed. Try again or inspect diagnostics.',
  'errors.fallback.conflict': 'This item was modified elsewhere. Refresh and try again.',
  'errors.fallback.cancelled': 'Operation was cancelled.',
});
