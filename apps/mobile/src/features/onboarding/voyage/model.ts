import type { MobileStaticCatalogKey } from '../../../i18n';

export const TOUR_VERSION = '1';
export const TOUR_STORAGE_KEY = 'tidehand.mobile.voyage.version';

export const pages = ['intro', 'team', 'schedule', 'decision', 'pair'] as const;
export type Page = (typeof pages)[number];
export type Decision = 'sent' | 'saved' | null;
export type Tour = { page: Page; decision: Decision };
export const pairingPage: Tour = { page: 'pair', decision: null };

export function firstPage(seen: string | null, direct: boolean): Tour {
  return direct || seen === TOUR_VERSION ? pairingPage : { page: 'intro', decision: null };
}

export type TourEvent =
  | { type: 'show'; page: Page }
  | { type: 'step'; by: 1 | -1 }
  | { type: 'choose'; decision: Decision };

export function transition(state: Tour, event: TourEvent): Tour {
  if (event.type === 'choose') {
    return state.page === 'decision' ? { ...state, decision: event.decision } : state;
  }
  const next = event.type === 'step' ? pages[pages.indexOf(state.page) + event.by] : event.page;
  return next && state.page !== next ? { page: next, decision: null } : state;
}

type Copy = { title: MobileStaticCatalogKey; body: MobileStaticCatalogKey; action: MobileStaticCatalogKey };
const copy = {
  intro: {
    title: 'mobile.onboarding.voyage.introTitle',
    body: 'mobile.onboarding.voyage.introBody',
    action: 'mobile.onboarding.voyage.introAction',
  },
  team: {
    title: 'mobile.onboarding.voyage.teamTitle',
    body: 'mobile.onboarding.voyage.teamBody',
    action: 'mobile.onboarding.voyage.teamAction',
  },
  schedule: {
    title: 'mobile.onboarding.voyage.scheduleTitle',
    body: 'mobile.onboarding.voyage.scheduleBody',
    action: 'mobile.onboarding.voyage.scheduleAction',
  },
  decision: {
    title: 'mobile.onboarding.voyage.decisionTitle',
    body: 'mobile.onboarding.voyage.decisionBody',
    action: 'mobile.onboarding.voyage.decisionAction',
  },
  sent: {
    title: 'mobile.onboarding.voyage.sentTitle',
    body: 'mobile.onboarding.voyage.sentBody',
    action: 'mobile.onboarding.voyage.start',
  },
  saved: {
    title: 'mobile.onboarding.voyage.savedTitle',
    body: 'mobile.onboarding.voyage.savedBody',
    action: 'mobile.onboarding.voyage.start',
  },
  pair: {
    title: 'mobile.base.pairTitle',
    body: 'mobile.onboarding.voyage.pairPath',
    action: 'mobile.base.pairScanAction',
  },
} as const satisfies Record<Page | NonNullable<Decision>, Copy>;

export function pageCopy({ page, decision }: Tour, tablet: boolean) {
  const text = copy[decision ?? page];
  return page === 'intro' && tablet ? { ...text, title: 'mobile.onboarding.voyage.introTablet' as const } : text;
}

/**
 * Pure swipe resolution for the 5-page onboarding tour.
 * Cancelled gestures (`success === false`) must never advance pages or mark the tour seen.
 */
export function resolveVoyageSwipeStep(
  event: { translationX: number; velocityX: number },
  viewportWidth: number,
  success: boolean,
): 1 | -1 | null {
  'worklet';
  if (!success) return null;
  const threshold = Math.min(84, viewportWidth * 0.17);
  if (Math.abs(event.translationX) > threshold || Math.abs(event.velocityX) > 550) {
    return event.translationX < 0 ? 1 : -1;
  }
  return null;
}

export type PairHardwareBackAction = 'close_scan' | 'cancel_pairing' | 'consume' | 'step_back' | 'default';

/**
 * Pure Android hardware back resolution for `/pair`:
 * - Scanner overlay closes back to page 5 instead of popping `/pair`;
 * - Active pairing cancels (or consumes during final commit/connected transition);
 * - Non-direct onboarding steps back to the previous page before allowing OS exit.
 */
export function resolvePairHardwareBackAction(params: {
  scanOpen: boolean;
  pairingPhase: string;
  direct: boolean;
  tourPage: Page | null;
}): PairHardwareBackAction {
  if (params.scanOpen) return 'close_scan';
  if (params.pairingPhase === 'connecting' || params.pairingPhase === 'connected') return 'consume';
  if (params.pairingPhase !== 'idle' && params.pairingPhase !== 'error') return 'cancel_pairing';
  if (!params.direct && params.tourPage && params.tourPage !== 'intro') return 'step_back';
  return 'default';
}
