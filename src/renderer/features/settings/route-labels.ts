import { routeStrategy } from '../../../shared/model-routing';

type Translate = (en: string, zh: string) => string;

export function strategyLabel(strategy: string, tr: Translate): string {
  const key = routeStrategy(strategy) ?? strategy;
  switch (key) {
    case 'expiring':
      return tr('Auto', '自动');
    case 'order':
    case 'configured_order':
      return tr('By order', '按顺序');
    case 'cheapest':
      return tr('Lowest cost', '最省钱');
    case 'rotate':
      return tr('Round robin', '轮流');
    case 'weighted':
      return tr('Weighted', '按权重');
    case 'headroom':
      return tr('Most remaining', '余量最多');
    case 'drain':
      return tr('Use until exhausted', '用完再换');
    case 'quota_unavailable':
      return tr('Quota unavailable · configured order', '无可比较额度 · 按配置顺序');
    case 'price_unavailable':
      return tr('Prices unavailable · configured order', '无可比较价格 · 按配置顺序');
    case 'continuity':
      return tr('Continue on the current source', '沿用当前来源');
    default:
      return strategy;
  }
}

export function strategyDescription(strategy: string, tr: Translate): string {
  const key = routeStrategy(strategy) ?? strategy;
  switch (key) {
    case 'expiring':
      return tr(
        'Prioritizes subscription quota that resets soonest with headroom; falls back to order when quota is unavailable.',
        '优先使用剩余多且即将重置的订阅配额，避免浪费；读不到额度时按顺序排。',
      );
    case 'order':
    case 'configured_order':
      return tr(
        'Always picks the first available source in the configured order.',
        '始终优先使用列表中排在最前面的可用来源。',
      );
    case 'cheapest':
      return tr(
        'Picks the source with the lowest configured input/output price across providers.',
        '在多个供应商间优先选择参考单价最低的来源。',
      );
    case 'rotate':
      return tr(
        'Distributes accepted runs evenly across available sources in turn.',
        '将实际派发的运行轮流分配给各个可用来源。',
      );
    case 'weighted':
      return tr(
        'Distributes runs smoothly according to each source’s numeric weight (1–1000).',
        '按各来源设置的权重比例（1–1000）平滑分配运行。',
      );
    case 'headroom':
      return tr(
        'Picks the available source with the highest remaining quota percentage.',
        '优先使用当前剩余额度百分比最高的来源。',
      );
    case 'drain':
      return tr(
        'Stays on the current source until its quota is exhausted, then moves to the next.',
        '持续使用当前来源直到额度耗尽，再切换到下一个可用来源。',
      );
    default:
      return '';
  }
}
