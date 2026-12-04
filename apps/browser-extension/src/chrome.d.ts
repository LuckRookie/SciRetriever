/** The parts of the extension API the popup and the background use (Chrome and Edge, Manifest V3). */
declare namespace chrome {
  interface Event<T extends (...args: never[]) => unknown> {
    addListener(listener: T): void;
  }
  namespace storage {
    const local: {
      get(keys: string[]): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
      remove(keys: string[]): Promise<void>;
    };
    const onChanged: Event<
      (
        changes: Record<string, { oldValue?: unknown; newValue?: unknown }>,
        area: string,
      ) => void
    >;
  }
  namespace alarms {
    interface Alarm {
      name: string;
    }
    function create(
      name: string,
      info: { periodInMinutes: number },
    ): Promise<void>;
    function clear(name: string): Promise<boolean>;
    const onAlarm: Event<(alarm: Alarm) => void>;
  }
  namespace runtime {
    const onMessage: Event<
      (
        message: { type?: unknown } & Record<string, unknown>,
        sender: unknown,
        reply: (response: unknown) => void,
      ) => boolean | void
    >;
    const onStartup: Event<() => void>;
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
  }
  namespace scripting {
    function executeScript<T>(injection: {
      target: { tabId: number };
      func: () => T;
    }): Promise<{ result?: T }[]>;
  }
}
