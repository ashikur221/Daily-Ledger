import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import { useAuth } from './AuthContext';

const VaultSessionContext = createContext(null);

/**
 * Keeps decrypted vault secrets strictly in React memory for the current session
 * so switching between /tasks, /vault, and other routes preserves unlock state
 * without ever writing secrets to Web Storage.
 * Automatically locks and clears secrets on logout, auth expiration, or user-data clear.
 */
/**
 * Keying the inner provider by userIdentity lets React reset all in-memory
 * vault secrets atomically whenever the user signs out or switches accounts,
 * avoiding synchronous setState inside effects.
 */
function VaultSessionInner({ children }) {
  const [masterPin, setMasterPin] = useState('');
  const [isVaultUnlocked, setIsVaultUnlocked] = useState(false);
  const [unlockedSecrets, setUnlockedSecrets] = useState({});
  const [visiblePins, setVisiblePins] = useState({});

  const lockVault = useCallback(() => {
    setIsVaultUnlocked(false);
    setUnlockedSecrets({});
    setVisiblePins({});
    setMasterPin('');
  }, []);

  useEffect(() => {
    const handleLogout = () => lockVault();
    const handleDataUpdated = (e) => {
      if (e?.detail?.cleared) {
        lockVault();
      }
    };
    window.addEventListener('auth:logout', handleLogout);
    window.addEventListener('daily_ledger:data_updated', handleDataUpdated);
    return () => {
      window.removeEventListener('auth:logout', handleLogout);
      window.removeEventListener('daily_ledger:data_updated', handleDataUpdated);
    };
  }, [lockVault]);

  return (
    <VaultSessionContext.Provider
      value={{
        masterPin,
        setMasterPin,
        isVaultUnlocked,
        setIsVaultUnlocked,
        unlockedSecrets,
        setUnlockedSecrets,
        visiblePins,
        setVisiblePins,
        lockVault,
      }}
    >
      {children}
    </VaultSessionContext.Provider>
  );
}

export function VaultSessionProvider({ children }) {
  const { user } = useAuth();
  const userIdentity = String(user?._id || user?.id || user?.email || 'guest');

  return <VaultSessionInner key={userIdentity}>{children}</VaultSessionInner>;
}

export function useVaultSession() {
  return useContext(VaultSessionContext);
}
