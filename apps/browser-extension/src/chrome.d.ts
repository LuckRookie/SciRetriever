/** The parts of the extension API the popup and the service worker use (Chrome and Edge, Manifest V3). */
declare namespace chrome {
  namespace storage {
    const local: {
      get(keys: string[]): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
      remove(keys: string[]): Promise<void>;
    };
  }
  namespace permissions {
    function request(permissions: { origins: string[] }): Promise<boolean>;
    function contains(permissions: { origins: string[] }): Promise<boolean>;
  }
  namespace tabs {
    interface Tab {
      id?: number;
      url?: string;
    }
    function query(query: {
      active: boolean;
      currentWindow: boolean;
    }): Promise<Tab[]>;
    function create(properties: { url: string }): Promise<Tab>;
    function remove(tabId: number): Promise<void>;
    function update(
      tabId: number,
      properties: { active: boolean },
    ): Promise<Tab>;
    /** `url` is given only for pages on a host the extension may reach. */
    const onUpdated: {
      addListener(
        listener: (tabId: number, change: { url?: string }, tab: Tab) => void,
      ): void;
    };
  }
  namespace scripting {
    function executeScript<T>(injection: {
      target: { tabId: number };
      func: () => T;
    }): Promise<{ result?: T }[]>;
  }
}
