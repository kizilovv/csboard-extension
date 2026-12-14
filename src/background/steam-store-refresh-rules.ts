/*
  The two requests of Steam's store-login renewal (see STEAM_LOGIN_REFRESH_URL in
  steam-read-session-provider.ts) carry the store's Origin and Referer, as they
  do when Steam's own page makes them. From the worker they would say
  `chrome-extension://…`, and Steam has no reason to renew a login for a caller
  it does not know.

  Session rules, set at every worker start, rather than the static ruleset: a
  rule Chrome refuses here costs only this renewal, while a refused static rule
  could take the trade-send Referer rule down with it. Restricted to our own
  extension id, so no page can borrow the rewrite, and to these two URLs.
*/

const STORE_ORIGIN = 'https://store.steampowered.com';

export const STEAM_STORE_REFRESH_RULE_IDS = [9101, 9102] as const;

export function steamStoreRefreshRules(extensionId: string): chrome.declarativeNetRequest.Rule[] {
  const urls = [
    '|https://login.steampowered.com/jwt/ajaxrefresh',
    '|https://store.steampowered.com/login/settoken',
  ];
  return urls.map((urlFilter, index) => ({
    id: STEAM_STORE_REFRESH_RULE_IDS[index] as number,
    priority: 1,
    action: {
      type: 'modifyHeaders' as chrome.declarativeNetRequest.RuleActionType,
      requestHeaders: [
        { header: 'origin', operation: 'set' as chrome.declarativeNetRequest.HeaderOperation, value: STORE_ORIGIN },
        { header: 'referer', operation: 'set' as chrome.declarativeNetRequest.HeaderOperation, value: `${STORE_ORIGIN}/` },
      ],
    },
    condition: {
      urlFilter,
      resourceTypes: ['xmlhttprequest' as chrome.declarativeNetRequest.ResourceType],
      initiatorDomains: [extensionId],
    },
  }));
}

export async function installSteamStoreRefreshRules(): Promise<void> {
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [...STEAM_STORE_REFRESH_RULE_IDS],
      addRules: steamStoreRefreshRules(chrome.runtime.id),
    });
  } catch {
    // Without them the renewal is still tried, with the worker's own headers.
  }
}
