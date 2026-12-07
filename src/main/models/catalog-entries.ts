import { HostError } from '../../shared/host';
import type { ModelPrice } from '../../shared/model-routing';
import { asText, record, validModelId, type ListedModel } from './types';

export function parseModelPrice(value: unknown): ModelPrice | undefined {
  if (value === null || value === undefined) return undefined;
  const { input, output, cacheRead, cacheWrite, currency } = record(value);
  const valid = (amount: unknown): amount is number =>
    typeof amount === 'number' && Number.isFinite(amount) && amount >= 0 && amount <= 1_000_000;
  if (!valid(input) || !valid(output)) throw new HostError('MODEL_PRICE_INVALID');
  if (cacheRead !== undefined && cacheRead !== null && !valid(cacheRead)) throw new HostError('MODEL_PRICE_INVALID');
  if (cacheWrite !== undefined && cacheWrite !== null && !valid(cacheWrite)) throw new HostError('MODEL_PRICE_INVALID');
  if (currency !== undefined && currency !== 'USD' && currency !== 'CNY') throw new HostError('MODEL_PRICE_INVALID');
  return {
    input,
    output,
    ...(typeof cacheRead === 'number' ? { cacheRead } : {}),
    ...(typeof cacheWrite === 'number' ? { cacheWrite } : {}),
    ...(currency === 'USD' || currency === 'CNY' ? { currency } : {}),
  };
}

export function parseConfiguredEntries(raw: unknown): ListedModel[] {
  if (!Array.isArray(raw) || raw.length > 2_000) throw new HostError('INVALID_MODEL_INPUT');
  return raw.map((item) => {
    const entry = record(item);
    const id = validModelId(entry.modelId);
    const efforts = Array.isArray(entry.efforts)
      ? entry.efforts.filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
      : entry.thinking === true
        ? ['medium', 'high']
        : undefined;
    const price = entry.price != null ? parseModelPrice(entry.price) : undefined;
    const supplierLabel =
      typeof entry.supplierLabel === 'string' && entry.supplierLabel.trim().length > 0
        ? asText(entry.supplierLabel, 256)
        : undefined;
    return {
      modelId: id,
      name: asText(entry.name ?? id, 256),
      ...(efforts?.length ? { efforts } : {}),
      ...(typeof entry.images === 'boolean' ? { images: entry.images } : entry.vision === true ? { images: true } : {}),
      ...(typeof entry.tools === 'boolean' ? { tools: entry.tools } : {}),
      ...(typeof entry.contextWindow === 'number' && Number.isInteger(entry.contextWindow) && entry.contextWindow > 0
        ? { contextWindow: entry.contextWindow }
        : {}),
      ...(typeof entry.maxOutput === 'number' && Number.isInteger(entry.maxOutput) && entry.maxOutput > 0
        ? { maxOutput: entry.maxOutput }
        : {}),
      ...(price ? { price } : {}),
      ...(supplierLabel ? { supplierLabel } : {}),
      ...(entry.opaqueRoute === true ? { opaqueRoute: true } : {}),
    };
  });
}
