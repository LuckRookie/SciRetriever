/** The parts of the extension API the popup and the service worker use (Chrome and Edge, Manifest V3). */
declare namespace chrome {
  namespace storage {
    const local: {
      get(keys: string[]): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
      remove(keys: string[]): Promise<void>;
    };
    /** In memory until the browser closes or the extension is reloaded. */
    const session: {
      /** `null` reads every item. */
      get(keys: string[] | null): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
      remove(keys: string[]): Promise<void>;
      onChanged: {
        addListener(
          listener: (
            changes: Record<string, { oldValue?: unknown; newValue?: unknown }>,
          ) => void,
        ): void;
      };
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
    const onRemoved: {
      addListener(listener: (tabId: number) => void): void;
    };
  }
  namespace scripting {
    function executeScript<T>(injection: {
      target: { tabId: number };
      func: () => T;
    }): Promise<{ result?: T }[]>;
  }
  namespace runtime {
    function sendMessage(message: unknown): Promise<unknown>;
    /** Return true to answer through `respond` later. */
    const onMessage: {
      addListener(
        listener: (
          message: unknown,
          sender: unknown,
          respond: (answer: unknown) => void,
        ) => boolean | undefined,
      ): void;
    };
    /** Any extension API call; used to keep the service worker awake. */
    function getPlatformInfo(): Promise<unknown>;
  }
  namespace action {
    /** With a tab, only on that tab; reset when the tab closes. */
    function setBadgeText(details: {
      tabId: number;
      text: string;
    }): Promise<void>;
    function setBadgeBackgroundColor(details: {
      tabId: number;
      color: string;
    }): Promise<void>;
  }
}
