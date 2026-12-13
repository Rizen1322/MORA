import type { ProviderInfo } from './api.ts';

export const isYandexConnected = ({ providers }: { providers: ProviderInfo[] }): boolean =>
  providers.some(provider => provider.id === 'yandex' && provider.status === 'connected');
