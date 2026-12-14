export const PINNED_CUA_DRIVER_VERSION = '0.73.7';
export const panel = 'com.apple.appkit.xpc.openAndSavePanelService';

export function reportProcess(excerpt: string) {
  return /"procName"\s*:\s*"([^"]+)"/.exec(excerpt)?.[1] ?? /"app_name"\s*:\s*"([^"]+)"/.exec(excerpt)?.[1];
}
