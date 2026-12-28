'use client';

import { useMachine } from '@xstate/react';
import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import {
  web3TransactionMachine,
  type Web3TransactionContext,
  type Web3TransactionStatus,
} from '@/lib/web3/transactionMachine';
import { authAPI } from '@/lib/api';
import { getSessionBroadcastManager } from '@/services/session/broadcastSync';
import { storeEncryptedSession } from '@/lib/credentialStorage';

export type StellarNetwork = 'PUBLIC' | 'TESTNET' | 'FUTURENET';

export const NETWORK_PASSPHRASES: Record<StellarNetwork, string> = {
  PUBLIC: 'Public Global Stellar Network ; September 2015',
  TESTNET: 'Test SDF Network ; September 2015',
  FUTURENET: 'Test SDF Future Network ; October 2022',
};

export interface WalletProvider {
  id: string;
  name: string;
  icon: string;
  downloadUrl: string;
  description: string;
  recommended?: boolean;
  isInstalled: () => boolean;
  connect: () => Promise<string>;
  disconnect: () => Promise<void>;
  getPublicKey: () => Promise<string | null>;
  getNetwork?: () => Promise<StellarNetwork | string | null>;
  switchNetwork?: (network: StellarNetwork) => Promise<boolean>;
  signTransaction: (xdr: string, opts?: { networkPassphrase?: string }) => Promise<string>;
  checkConnection?: () => Promise<string | null>;
  onAccountChange?: (cb: (pk: string | null) => void) => () => void;
  onNetworkChange?: (cb: (net: StellarNetwork | string) => void) => () => void;
}

export class WalletNotInstalledError extends Error {
  constructor(walletName: string) {
    super(`${walletName} is not available in this browser.`);
    this.name = 'WalletNotInstalledError';
  }
}

declare global {
  interface Window {
    freighter?: {
      isConnected: () => Promise<boolean | { isConnected: boolean; error?: string }>;
      requestAccess?: () => Promise<{ address: string; error?: string }>;
      getAddress?: () => Promise<{ address: string; error?: string }>;
      getPublicKey?: () => Promise<string>;
      getNetwork?: () => Promise<string>;
      setNetwork?: (network: string) => Promise<boolean>;
      signTransaction: (
        xdr: string,
        opts?: object
      ) => Promise<string | { signedTxXdr: string; signerAddress: string; error?: string }>;
    };
    freighterApi?: {
      isConnected?: () => Promise<boolean | { isConnected: boolean; error?: string }>;
      requestAccess?: () => Promise<{ address: string; error?: string }>;
      getAddress?: () => Promise<{ address: string; error?: string }>;
      getPublicKey?: () => Promise<string>;
      getNetwork?: () => Promise<string>;
      signTransaction: (
        xdr: string,
        opts?: object
      ) => Promise<string | { signedTxXdr: string; signerAddress: string; error?: string }>;
    };
    stellar?: {
      freighter?: {
        isConnected?: () => Promise<boolean | { isConnected: boolean; error?: string }>;
        requestAccess?: () => Promise<{ address: string; error?: string }>;
        getAddress?: () => Promise<{ address: string; error?: string }>;
        getPublicKey?: () => Promise<string>;
        getNetwork?: () => Promise<string>;
        signTransaction: (
          xdr: string,
          opts?: object
        ) => Promise<string | { signedTxXdr: string; signerAddress: string; error?: string }>;
      };
      hana?: {
        connect: () => Promise<{ publicKey: string }>;
        getPublicKey: () => Promise<string>;
        signTransaction: (xdr: string) => Promise<string>;
      };
    };
    albedo?: {
      publicKey: (opts?: object) => Promise<{ pubkey: string }>;
      tx: (opts: { xdr: string; network: string }) => Promise<{ signed_envelope_xdr: string }>;
    };
    rabet?: {
      connect: () => Promise<{ publicKey: string }>;
      sign: (xdr: string, network: string) => Promise<{ xdr: string }>;
    };
    hana?: {
      connect: () => Promise<{ publicKey: string }>;
      getPublicKey: () => Promise<string>;
      signTransaction: (xdr: string) => Promise<string>;
    };
    xBull?: {
      connect: () => Promise<{ publicKey: string }>;
      getPublicKey: () => Promise<string>;
      sign: (xdr: string, opts?: object) => Promise<string>;
    };
    xBullSDK?: {
      connect: () => Promise<{ publicKey: string }>;
      getPublicKey: () => Promise<string>;
      sign: (xdr: string, opts?: object) => Promise<string>;
    };
    walletConnect?: {
      connect: () => Promise<{ account: string }>;
      sign: (xdr: string) => Promise<string>;
    };
  }
}

const resolveInjectedFreighter = () =>
  typeof window === 'undefined'
    ? null
    : window.freighterApi || window.freighter || window.stellar?.freighter || null;

const freighterAdapter: WalletProvider = {
  id: 'freighter',
  name: 'Freighter',
  icon: '🚀',
  downloadUrl: 'https://www.freighter.app',
  description: 'Browser extension wallet for the Stellar network.',
  isInstalled: () =>
    typeof window !== 'undefined' &&
    (!!window.freighter || !!window.freighterApi || !!window.stellar?.freighter),
  connect: async () => {
    let access;
    try {
      const { requestAccess } = await import('@stellar/freighter-api');
      access = await requestAccess();
    } catch (e) {
      throw new Error(
        'Failed to request access from Freighter. Make sure the extension is unlocked and enabled for this site.'
      );
    }

    if (!access || access.error || !access.address) {
      throw new Error(
        access?.error ||
          'Freighter did not return an address. Please unlock your wallet and try again.'
      );
    }

    return access.address;
  },
  disconnect: async () => {},
  getPublicKey: async () => {
    const injected = resolveInjectedFreighter();
    if (injected?.getAddress) {
      const injectedAddress = await injected.getAddress();
      return injectedAddress.error || !injectedAddress.address ? null : injectedAddress.address;
    }
    if (injected?.getPublicKey) {
      return injected.getPublicKey();
    }

    const { getAddress } = await import('@stellar/freighter-api');
    const address = await getAddress();
    if (address.error || !address.address) {
      return null;
    }

    return address.address;
  },
  getNetwork: async () => {
    const injected = resolveInjectedFreighter();
    if (injected?.getNetwork) {
      try {
        const net = await injected.getNetwork();
        const upper = net.toUpperCase();
        if (upper.includes('PUBLIC') || upper.includes('MAIN')) return 'PUBLIC';
        if (upper.includes('FUTURE')) return 'FUTURENET';
        return 'TESTNET';
      } catch {
        return 'TESTNET';
      }
    }
    return 'TESTNET';
  },
  checkConnection: async () => {
    const injected = resolveInjectedFreighter();
    const status = injected?.isConnected ? await injected.isConnected() : false;
    const connected = typeof status === 'boolean' ? status : status.isConnected;
    return connected ? freighterAdapter.getPublicKey() : null;
  },
  switchNetwork: async (network: StellarNetwork) => {
    if (window.freighter?.setNetwork) {
      try {
        return await window.freighter.setNetwork(network);
      } catch {
        return false;
      }
    }
    return false;
  },
  signTransaction: async (xdr: string, opts?: { networkPassphrase?: string }) => {
    const injected = resolveInjectedFreighter();
    if (injected?.signTransaction) {
      const result = await injected.signTransaction(xdr, opts);
      if (typeof result === 'string') {
        return result;
      }
      if (result.error || !result.signedTxXdr) {
        throw new Error(result.error || 'Freighter could not sign the transaction');
      }
      return result.signedTxXdr;
    }

    const { signTransaction } = await import('@stellar/freighter-api');
    const result = await signTransaction(xdr, opts);
    if (result.error || !result.signedTxXdr) {
      throw new Error(result.error || 'Freighter could not sign the transaction');
    }

    return result.signedTxXdr;
  },
};

const albedoAdapter: WalletProvider = {
  id: 'albedo',
  name: 'Albedo',
  icon: '🌐',
  downloadUrl: 'https://albedo.link',
  description: 'Web-based delegated signing key management for Stellar.',
  isInstalled: () => true,
  connect: async () => {
    if (!window.albedo) throw new Error('Albedo not available');
    const res = await window.albedo.publicKey({});
    return res.pubkey;
  },
  disconnect: async () => {},
  getPublicKey: async () => {
    if (!window.albedo) return null;
    try {
      const res = await window.albedo.publicKey({});
      return res.pubkey;
    } catch {
      return null;
    }
  },
  getNetwork: async () => 'TESTNET',
  signTransaction: async (xdr: string, opts?: { networkPassphrase?: string }) => {
    if (!window.albedo) throw new Error('Albedo not available');
    const net = opts?.networkPassphrase?.includes('Public') ? 'public' : 'testnet';
    const res = await window.albedo.tx({ xdr, network: net });
    return res.signed_envelope_xdr;
  },
};

const rabetAdapter: WalletProvider = {
  id: 'rabet',
  name: 'Rabet',
  icon: '🔷',
  downloadUrl: 'https://rabet.io',
  description: 'Lightweight browser extension wallet for Stellar.',
  isInstalled: () => typeof window !== 'undefined' && !!window.rabet,
  connect: async () => {
    if (!window.rabet) throw new Error('Rabet not installed');
    const res = await window.rabet.connect();
    return res.publicKey;
  },
  disconnect: async () => {},
  getPublicKey: async () => {
    if (!window.rabet) return null;
    try {
      const res = await window.rabet.connect();
      return res.publicKey;
    } catch {
      return null;
    }
  },
  getNetwork: async () => 'TESTNET',
  signTransaction: async (xdr: string, opts?: { networkPassphrase?: string }) => {
    if (!window.rabet) throw new Error('Rabet not installed');
    const net = opts?.networkPassphrase?.includes('Public') ? 'PUBLIC' : 'TESTNET';
    const res = await window.rabet.sign(xdr, net);
    return res.xdr;
  },
};

const hanaAdapter: WalletProvider = {
  id: 'hana',
  name: 'Hana',
  icon: '🌸',
  downloadUrl: 'https://hanawallet.io',
  description: 'Multi-chain non-custodial Web3 wallet extension.',
  isInstalled: () => typeof window !== 'undefined' && (!!window.hana || !!window.stellar?.hana),
  connect: async () => {
    const provider = window.hana || window.stellar?.hana;
    if (!provider) throw new Error('Hana wallet is not installed');
    const res = await provider.connect();
    return res.publicKey;
  },
  disconnect: async () => {},
  getPublicKey: async () => {
    const provider = window.hana || window.stellar?.hana;
    if (!provider) return null;
    try {
      return await provider.getPublicKey();
    } catch {
      return null;
    }
  },
  checkConnection: () => hanaAdapter.getPublicKey(),
  getNetwork: async () => 'TESTNET',
  signTransaction: async (xdr: string) => {
    const provider = window.hana || window.stellar?.hana;
    if (!provider) throw new Error('Hana wallet is not installed');
    return await provider.signTransaction(xdr);
  },
};

const xBullAdapter: WalletProvider = {
  id: 'xbull',
  name: 'xBull',
  icon: '🐂',
  downloadUrl: 'https://xbull.app',
  description: 'Powerful privacy-focused Stellar extension wallet.',
  isInstalled: () => typeof window !== 'undefined' && (!!window.xBull || !!window.xBullSDK),
  connect: async () => {
    const provider = window.xBull || window.xBullSDK;
    if (!provider) throw new Error('xBull wallet is not installed');
    const res = await provider.connect();
    return res.publicKey;
  },
  disconnect: async () => {},
  getPublicKey: async () => {
    const provider = window.xBull || window.xBullSDK;
    if (!provider) return null;
    try {
      return await provider.getPublicKey();
    } catch {
      return null;
    }
  },
  checkConnection: () => xBullAdapter.getPublicKey(),
  getNetwork: async () => 'TESTNET',
  signTransaction: async (xdr: string, opts?: { networkPassphrase?: string }) => {
    const provider = window.xBull || window.xBullSDK;
    if (!provider) throw new Error('xBull wallet is not installed');
    return await provider.sign(xdr, opts);
  },
};

const walletConnectAdapter: WalletProvider = {
  id: 'walletconnect',
  name: 'WalletConnect',
  icon: '🔗',
  downloadUrl: 'https://walletconnect.com',
  description: 'Open protocol connecting mobile wallets with Web3 apps.',
  isInstalled: () => typeof window !== 'undefined' && !!window.walletConnect,
  connect: async () => {
    if (typeof window === 'undefined' || !window.walletConnect) {
      throw new WalletNotInstalledError('WalletConnect');
    }
    const res = await window.walletConnect.connect();
    return res.account;
  },
  disconnect: async () => {},
  getPublicKey: async () => {
    if (typeof window === 'undefined' || !window.walletConnect) {
      throw new WalletNotInstalledError('WalletConnect');
    }
    const res = await window.walletConnect.connect();
    return res.account;
  },
  getNetwork: async () => 'TESTNET',
  signTransaction: async (xdr: string) => {
    if (typeof window === 'undefined' || !window.walletConnect) {
      throw new WalletNotInstalledError('WalletConnect');
    }
    return await window.walletConnect.sign(xdr);
  },
};

const mockAdapter: WalletProvider = {
  id: 'mock',
  name: 'Dev Mock Wallet',
  icon: '🛠️',
  downloadUrl: 'https://stellar.org',
  description: 'Development sandbox wallet for isolated local testing.',
  isInstalled: () => true,
  connect: async () => 'GBRPYHIL2CI3FYQMWVUGE62KMGOBQKLCYJ3HLKBUBIW5VZH4S4MNOWT',
  disconnect: async () => {},
  getPublicKey: async () => 'GBRPYHIL2CI3FYQMWVUGE62KMGOBQKLCYJ3HLKBUBIW5VZH4S4MNOWT',
  getNetwork: async () => 'TESTNET',
  signTransaction: async (xdr) => xdr,
};

export const WALLET_PROVIDERS: WalletProvider[] = [
  freighterAdapter,
  albedoAdapter,
  rabetAdapter,
  hanaAdapter,
  xBullAdapter,
  walletConnectAdapter,
  ...(process.env.NODE_ENV === 'development' ||
  process.env.NEXT_PUBLIC_ENABLE_MOCK_WALLET === 'true'
    ? [mockAdapter]
    : []),
];

// ---------------------------------------------------------------------------
// Session Persistence Helpers
//
// The public key is stored in sessionStorage so it survives same-tab page
// reloads but is automatically cleared when the browser tab is closed.
// The full wallet record (wallet name + network preference) stays in
// localStorage so long-lived preferences are preserved across sessions.
// ---------------------------------------------------------------------------
export const SESSION_PK_KEY = 'stellar_session_pk';
const WATCHDOG_INTERVAL_MS = 3_000;

function saveSessionKey(pk: string): void {
  if (typeof window === 'undefined') return;
  sessionStorage.setItem(SESSION_PK_KEY, pk);
}

function loadSessionKey(): string | null {
  if (typeof window === 'undefined') return null;
  return sessionStorage.getItem(SESSION_PK_KEY);
}

function clearSessionKey(): void {
  if (typeof window === 'undefined') return;
  sessionStorage.removeItem(SESSION_PK_KEY);
}

interface WalletContextType {
  publicKey: string | null;
  activeWallet: string | null;
  isConnecting: boolean;
  isConnected: boolean;
  isWalletReconnecting: boolean;
  connected: boolean;
  error: string | null;
  activeNetwork: StellarNetwork;
  walletNetwork: StellarNetwork | null;
  isNetworkDivergent: boolean;
  blockHeight: number | null;
  balances: Record<StellarNetwork, string>;
  availableWallets: WalletProvider[];
  detectedWallets: WalletProvider[];
  transactionState: Web3TransactionStatus;
  transactionContext: Web3TransactionContext;
  connect: (providerName: string) => Promise<void>;
  authenticateWithWallet: (providerName: string) => Promise<any>;
  disconnect: () => Promise<void>;
  signTransaction: (xdr: string, opts?: { networkPassphrase?: string }) => Promise<string>;
  switchNetwork: (network: StellarNetwork) => Promise<void>;
  setAppNetwork: (network: StellarNetwork) => void;
}

const WalletContext = createContext<WalletContextType | undefined>(undefined);

export function WalletProvider({ children }: { children: React.ReactNode }) {
  const [publicKey, setPublicKey] = useState<string | null>(null);
  const [activeWallet, setActiveWallet] = useState<string | null>(null);
  const [isConnecting, setIsConnecting] = useState(false);
  const [isWalletReconnecting, setIsWalletReconnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeNetwork, setActiveNetwork] = useState<StellarNetwork>('TESTNET');
  const [walletNetwork, setWalletNetwork] = useState<StellarNetwork | null>(null);
  const [blockHeight, setBlockHeight] = useState<number | null>(4819200);
  const [detectedWallets, setDetectedWallets] = useState<WalletProvider[]>([]);
  const [transactionSnapshot, sendTransaction] = useMachine(web3TransactionMachine);

  const [balances, setBalances] = useState<Record<StellarNetwork, string>>({
    PUBLIC: '0.0000000 XLM',
    TESTNET: '10000.0000000 XLM (Testnet)',
    FUTURENET: '1000.0000000 XLM (Futurenet)',
  });

  // Refs used by the watchdog so closures always read the latest values without
  // re-scheduling the interval on every render.
  const activeWalletRef = useRef<string | null>(null);
  const publicKeyRef = useRef<string | null>(null);
  const activeNetworkRef = useRef<StellarNetwork>('TESTNET');
  const walletNetworkRef = useRef<StellarNetwork | null>(null);
  const walletCheckInFlightRef = useRef(false);

  useEffect(() => {
    activeWalletRef.current = activeWallet;
    publicKeyRef.current = publicKey;
    activeNetworkRef.current = activeNetwork;
    walletNetworkRef.current = walletNetwork;
  }, [activeWallet, publicKey, activeNetwork, walletNetwork]);

  const scanWallets = useCallback(() => {
    const installed = WALLET_PROVIDERS.filter((p) => p.isInstalled());
    setDetectedWallets(installed);
  }, []);

  useEffect(() => {
    const initialScan = setTimeout(scanWallets, 0);
    const timer = setInterval(scanWallets, 3000);
    return () => {
      clearTimeout(initialScan);
      clearInterval(timer);
    };
  }, [scanWallets]);

  useEffect(() => {
    const interval = setInterval(() => {
      setBlockHeight((prev) => (prev !== null ? prev + 1 : 4819200));
    }, 5000);
    return () => clearInterval(interval);
  }, []);

  // ---------------------------------------------------------------------------
  // Session Restore: on mount, attempt to rehydrate wallet state without
  // blocking the UI. Priority order:
  //   1. sessionStorage public key — still valid for this browser tab
  //   2. localStorage wallet record — for full context (wallet name, network)
  //
  // After rehydrating from storage we validate the persisted key against the
  // live extension to detect a key rotation that happened while the page was
  // closed.  If the keys diverge we evict the stale entry rather than silently
  // operating with the wrong account.
  // ---------------------------------------------------------------------------
  useEffect(() => {
    const restoreSession = async () => {
      const sessionPk = loadSessionKey();
      const storage =
        typeof window !== 'undefined' && typeof localStorage !== 'undefined' ? localStorage : null;
      const saved = storage ? storage.getItem('stellar_wallet') : null;

      if (!saved) return;

      let walletName: string | undefined;
      let storedPk: string | undefined;
      let network: string | undefined;

      try {
        ({ wallet: walletName, pk: storedPk, network } = JSON.parse(saved));
      } catch {
        storage?.removeItem('stellar_wallet');
        clearSessionKey();
        return;
      }

      if (!walletName || !storedPk) return;

      // Use the sessionStorage key if available (it's the most recent tab value).
      const restoredPk = sessionPk ?? storedPk;

      if (network && ['PUBLIC', 'TESTNET', 'FUTURENET'].includes(network)) {
        setActiveNetwork(network as StellarNetwork);
      }

      // Optimistically restore state so the UI is responsive immediately.
      setActiveWallet(walletName);
      setPublicKey(restoredPk);
      saveSessionKey(restoredPk);
      sendTransaction({ type: 'WALLET_CONNECTED', walletName, publicKey: restoredPk });

      // ---------------------------------------------------------------------------
      // Key Validation: query the live extension in the background.
      // Only Freighter supports this check; other adapters are trusted as-is.
      // ---------------------------------------------------------------------------
      if (walletName.toLowerCase() === 'freighter') {
        try {
          const liveAddress = await freighterAdapter.getPublicKey();
          if (liveAddress && liveAddress !== restoredPk) {
            // The user rotated their key while the tab was closed — update everything.
            setPublicKey(liveAddress);
            saveSessionKey(liveAddress);
            storage?.setItem(
              'stellar_wallet',
              JSON.stringify({ wallet: walletName, pk: liveAddress, network })
            );
            sendTransaction({
              type: 'WALLET_CONNECTED',
              walletName,
              publicKey: liveAddress,
            });
          } else if (!liveAddress) {
            // Extension is locked / disconnected — evict stale session.
            setPublicKey(null);
            setActiveWallet(null);
            clearSessionKey();
            storage?.removeItem('stellar_wallet');
            sendTransaction({ type: 'DISCONNECT_WALLET' });
          }
        } catch {
          // Extension unavailable — keep the restored state; watchdog will reconcile later.
        }
      }
    };

    restoreSession();
  }, [sendTransaction]);

  // ---------------------------------------------------------------------------
  // Background Watchdog
  //
  // Poll authorized providers with non-prompting checks. On temporary
  // unavailability, keep the wallet session and expose reconnect status.
  //
  // Only providers with a non-prompting connection check are polled.
  // ---------------------------------------------------------------------------
  useEffect(() => {
    const tick = async () => {
      if (document.visibilityState !== 'visible') return;
      if (!publicKeyRef.current) return;
      const provider = WALLET_PROVIDERS.find(
        (candidate) => candidate.name.toLowerCase() === activeWalletRef.current?.toLowerCase()
      );
      if (!provider?.checkConnection) return;
      if (walletCheckInFlightRef.current) return;

      walletCheckInFlightRef.current = true;
      try {
        // --- Account change detection ---
        const liveAddress = await provider.checkConnection();
        if (!liveAddress) {
          setIsWalletReconnecting(true);
          return;
        }
        setIsWalletReconnecting(false);
        if (liveAddress && liveAddress !== publicKeyRef.current) {
          setPublicKey(liveAddress);
          saveSessionKey(liveAddress);
          const saved = localStorage.getItem('stellar_wallet');
          if (saved) {
            try {
              const parsed = JSON.parse(saved);
              localStorage.setItem(
                'stellar_wallet',
                JSON.stringify({ ...parsed, pk: liveAddress })
              );
            } catch {}
          }
          sendTransaction({
            type: 'WALLET_CONNECTED',
            walletName: activeWalletRef.current ?? provider.name,
            publicKey: liveAddress,
          });
        }

        // --- Network change detection ---
        if (provider.getNetwork) {
          const liveNet = (await provider.getNetwork()) as StellarNetwork | null;
          if (liveNet && liveNet !== walletNetworkRef.current) {
            setWalletNetwork(liveNet);
          }
        }
      } catch {
        setIsWalletReconnecting(true);
      } finally {
        walletCheckInFlightRef.current = false;
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') void tick();
    };
    const id = setInterval(() => void tick(), WATCHDOG_INTERVAL_MS);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      clearInterval(id);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
    // All latest values are read via refs; no reactive deps needed.
  }, [sendTransaction]);

  // Synchronize wallet connect and disconnect across browser tabs
  useEffect(() => {
    const manager = getSessionBroadcastManager();
    const unsubDisconnect = manager.on('WALLET_DISCONNECTED', () => {
      setPublicKey(null);
      setActiveWallet(null);
      setWalletNetwork(null);
      clearSessionKey();
      localStorage.removeItem('stellar_wallet');
      sendTransaction({ type: 'DISCONNECT_WALLET' });
    });

    const unsubConnect = manager.on(
      'WALLET_CONNECTED',
      (payload: { wallet: string; publicKey: string; network?: StellarNetwork }) => {
        if (payload?.publicKey && payload.publicKey !== publicKeyRef.current) {
          setActiveWallet(payload.wallet);
          setPublicKey(payload.publicKey);
          saveSessionKey(payload.publicKey);
          if (payload.network) {
            setActiveNetwork(payload.network as StellarNetwork);
          }
          sendTransaction({
            type: 'WALLET_CONNECTED',
            walletName: payload.wallet,
            publicKey: payload.publicKey,
          });
        }
      }
    );

    return () => {
      unsubDisconnect();
      unsubConnect();
    };
  }, [sendTransaction]);

  const updateWalletNetwork = useCallback(async (provider: WalletProvider) => {
    if (provider.getNetwork) {
      try {
        const net = await provider.getNetwork();
        if (net && ['PUBLIC', 'TESTNET', 'FUTURENET'].includes(net.toUpperCase())) {
          setWalletNetwork(net.toUpperCase() as StellarNetwork);
        }
      } catch {
        setWalletNetwork(null);
      }
    }
  }, []);

  const connect = useCallback(
    async (providerName: string) => {
      const provider = WALLET_PROVIDERS.find(
        (p) => p.name.toLowerCase() === providerName.toLowerCase() || p.id === providerName
      );
      if (!provider) throw new Error(`Unknown wallet: ${providerName}`);
      setIsConnecting(true);
      setError(null);
      sendTransaction({ type: 'CONNECT_WALLET', walletName: provider.name });
      try {
        const pk = await provider.connect();
        setIsWalletReconnecting(false);
        setPublicKey(pk);
        setActiveWallet(provider.name);
        await updateWalletNetwork(provider);
        saveSessionKey(pk);
        localStorage.setItem(
          'stellar_wallet',
          JSON.stringify({ wallet: provider.name, pk, network: activeNetwork })
        );
        sendTransaction({ type: 'WALLET_CONNECTED', walletName: provider.name, publicKey: pk });
        try {
          getSessionBroadcastManager().broadcast('WALLET_CONNECTED', {
            wallet: provider.name,
            publicKey: pk,
            network: activeNetwork,
          });
        } catch {}
      } catch (e) {
        const msg = e instanceof Error ? e.message : 'Connection failed';
        setError(msg);
        sendTransaction({ type: 'FAIL', error: msg });
        throw e;
      } finally {
        setIsConnecting(false);
      }
    },
    [activeNetwork, sendTransaction, updateWalletNetwork]
  );

  const authenticateWithWallet = useCallback(
    async (providerName: string) => {
      const provider = WALLET_PROVIDERS.find((p) => p.name === providerName);
      if (!provider) throw new Error(`Unknown wallet: ${providerName}`);

      setIsConnecting(true);
      setError(null);
      sendTransaction({ type: 'CONNECT_WALLET', walletName: providerName });

      try {
        const pk = await provider.connect();
        setPublicKey(pk);
        setActiveWallet(providerName);
        saveSessionKey(pk);
        localStorage.setItem('stellar_wallet', JSON.stringify({ wallet: providerName, pk }));
        sendTransaction({ type: 'WALLET_CONNECTED', walletName: providerName, publicKey: pk });

        // 1. Request SEP-0010 Challenge Transaction from Backend
        const challengeRes = await authAPI.getSep10Challenge(pk);
        if (!challengeRes?.transaction) {
          throw new Error('Server failed to generate SEP-0010 challenge');
        }

        // 2. Sign Challenge Transaction with Wallet
        sendTransaction({ type: 'REQUEST_SIGNATURE', transactionXdr: challengeRes.transaction });
        const signedXdr = await provider.signTransaction(challengeRes.transaction);
        sendTransaction({ type: 'SIGNATURE_APPROVED', signedTransactionXdr: signedXdr });

        // 3. Submit Signed Challenge to Backend for Verification & Token Issuance
        const authResponse = await authAPI.verifySep10Challenge(signedXdr);

        if (authResponse?.token) {
          await storeEncryptedSession({
            token: authResponse.token,
            accessToken: authResponse.accessToken,
            refreshToken: authResponse.refreshToken ?? null,
            user: authResponse.user,
          });
        }

        return authResponse;
      } catch (e) {
        const msg = e instanceof Error ? e.message : 'Wallet authentication failed';
        setError(msg);
        sendTransaction({ type: 'FAIL', error: msg });
        throw e;
      } finally {
        setIsConnecting(false);
      }
    },
    [sendTransaction]
  );

  const disconnect = useCallback(async () => {
    const provider = WALLET_PROVIDERS.find((p) => p.name === activeWallet);
    await provider?.disconnect();
    setPublicKey(null);
    setActiveWallet(null);
    setWalletNetwork(null);
    setIsWalletReconnecting(false);
    clearSessionKey();
    localStorage.removeItem('stellar_wallet');
    sendTransaction({ type: 'DISCONNECT_WALLET' });
    try {
      getSessionBroadcastManager().broadcast('WALLET_DISCONNECTED', { reason: 'user_action' });
    } catch {}
  }, [activeWallet, sendTransaction]);

  const setAppNetwork = useCallback((network: StellarNetwork) => {
    setActiveNetwork(network);
    if (typeof window !== 'undefined') {
      const saved = localStorage.getItem('stellar_wallet');
      if (saved) {
        try {
          const parsed = JSON.parse(saved);
          localStorage.setItem('stellar_wallet', JSON.stringify({ ...parsed, network }));
        } catch {}
      }
    }
  }, []);

  const switchNetwork = useCallback(
    async (targetNetwork: StellarNetwork) => {
      const provider = WALLET_PROVIDERS.find((p) => p.name === activeWallet);
      if (provider?.switchNetwork) {
        const success = await provider.switchNetwork(targetNetwork);
        if (success) {
          setWalletNetwork(targetNetwork);
        }
      }
      setAppNetwork(targetNetwork);
    },
    [activeWallet, setAppNetwork]
  );

  const isNetworkDivergent = walletNetwork !== null && walletNetwork !== activeNetwork;

  const signTransaction = useCallback(
    async (xdr: string, opts?: { networkPassphrase?: string }) => {
      if (isNetworkDivergent) {
        throw new Error(
          `Network mismatch: Application is set to ${activeNetwork} while wallet is connected to ${walletNetwork}. Please switch networks before signing.`
        );
      }
      const provider = WALLET_PROVIDERS.find((p) => p.name === activeWallet);
      if (!provider) throw new Error('No wallet connected');
      sendTransaction({ type: 'REQUEST_SIGNATURE', transactionXdr: xdr });
      try {
        const targetPassphrase = opts?.networkPassphrase || NETWORK_PASSPHRASES[activeNetwork];
        const signedXdr = await provider.signTransaction(xdr, {
          networkPassphrase: targetPassphrase,
        });
        sendTransaction({ type: 'SIGNATURE_APPROVED', signedTransactionXdr: signedXdr });
        return signedXdr;
      } catch (e) {
        const msg = e instanceof Error ? e.message : 'Transaction signing failed';
        sendTransaction({ type: 'FAIL', error: msg });
        throw e;
      }
    },
    [activeNetwork, activeWallet, isNetworkDivergent, sendTransaction, walletNetwork]
  );

  return (
    <WalletContext.Provider
      value={{
        publicKey,
        activeWallet,
        isConnecting,
        isConnected: !!publicKey,
        isWalletReconnecting,
        connected: !!publicKey,
        error,
        activeNetwork,
        walletNetwork,
        isNetworkDivergent,
        blockHeight,
        balances,
        availableWallets: WALLET_PROVIDERS,
        detectedWallets,
        transactionState: transactionSnapshot.value as Web3TransactionStatus,
        transactionContext: transactionSnapshot.context,
        connect,
        authenticateWithWallet,
        disconnect,
        signTransaction,
        switchNetwork,
        setAppNetwork,
      }}
    >
      {children}
    </WalletContext.Provider>
  );
}

export function useWallet() {
  const ctx = useContext(WalletContext);
  if (!ctx) throw new Error('useWallet must be used within WalletProvider');
  return ctx;
}
