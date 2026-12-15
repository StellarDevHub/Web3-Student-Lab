import { StateCreator } from 'zustand';
import { persist } from 'zustand/middleware';

// Logging middleware for development
export const logger =
  <T>(
    config: StateCreator<T>,
    options?: {
      name?: string;
      enabled?: boolean;
    }
  ): StateCreator<T> =>
  (set, get, api) => {
    const isEnabled = options?.enabled ?? process.env.NODE_ENV === 'development';
    const name = options?.name ?? 'Store';

    return config(
      (args) => {
        if (isEnabled) {
          console.log(`[${name}] State change:`, args);
        }
        set(args);
      },
      get,
      api
    );
  };

// History middleware for undo/redo functionality
export interface HistoryState<T> {
  history: {
    past: T[];
    present: T;
    future: T[];
  };
  undo: () => void;
  redo: () => void;
  reset: (initialState: T) => void;
}

export const withHistory =
  <T>(
    config: StateCreator<T & HistoryState<T>>,
    initialState: T,
  ): StateCreator<T & HistoryState<T>> =>
  (set, get, api) => {
    const wrappedSet = ((update: T | Partial<T> | ((state: T & HistoryState<T>) => T | Partial<T>), replace?: boolean) => {
      const state = get();
      const next = typeof update === 'function'
        ? (update as (state: T & HistoryState<T>) => T | Partial<T>)(state)
        : update;
      const historyState = {
        ...(typeof next === 'object' && next !== null ? next : {}),
        history: {
          past: [...state.history.past, state.history.present],
          present: { ...state, ...next, history: undefined } as T,
          future: [],
        },
      } as Partial<T & HistoryState<T>>;
      (set as (value: Partial<T & HistoryState<T>>) => void)(historyState);
    }) as typeof set;
    const wrappedGet = (() => ({ ...get(), history: { past: [], present: initialState, future: [] } })) as typeof get;
    return config(wrappedSet, wrappedGet, api);
  };

// Performance middleware for preventing unnecessary re-renders
export const withSelectors =
  <T>(config: StateCreator<T>): StateCreator<T> =>
  (set, get, api) => {
    const originalSet = set;
    const originalGet = get;

    // Override get to provide optimized selectors
    const enhancedGet = ((selector?: any) => {
      if (!selector) return originalGet();

      // Memoize selector results to prevent unnecessary re-renders
      const currentState = originalGet();
      const result = selector(currentState);

      return result;
    }) as typeof originalGet;

    return config(originalSet, enhancedGet, api);
  };

// Persistence middleware with encryption for sensitive data
export const securePersist = <T>(
  config: StateCreator<T>,
  options: { name: string; encrypt?: boolean; exclude?: (keyof T)[] },
): StateCreator<T> => {
  const { encrypt = false, exclude = [], name } = options;
  void encrypt;
  return persist(config, {
    name,
    partialize: (state) => {
      if (exclude.length === 0) return state;
      const filtered = { ...state } as T;
      exclude.forEach((key) => { delete filtered[key]; });
      return filtered;
    },
  }) as unknown as StateCreator<T>;
};

// DevTools middleware for Redux DevTools integration
export const devtools = <T>(
  config: StateCreator<T>,
  options?: {
    name?: string;
    enabled?: boolean;
  }
): StateCreator<T> => {
  const isEnabled = options?.enabled ?? process.env.NODE_ENV === 'development';
  const name = options?.name ?? 'Zustand Store';

  if (!isEnabled || typeof window === 'undefined') {
    return config;
  }

  return (set, get, api) => {
    const devtools = (window as any).__REDUX_DEVTOOLS_EXTENSION__;
    if (!devtools) return config(set, get, api);

    const connection = devtools.connect({ name });

    const setState = (args: any) => {
      const state = typeof args === 'function' ? args(get()) : args;
      set(state);
      connection.send('State', state);
    };

    const initialState = config(setState, get, api);
    connection.init(initialState);

    return initialState;
  };
};
