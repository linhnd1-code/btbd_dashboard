import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { clearSession, getStoredUser, getToken, setSession } from '../httpClient';
import { IS_STATIC, IS_VAULT, STATIC_USER, setVaultData } from '../staticSnapshot';
import { forgetVault, restoreVault, unlockVault } from '../vault';
import { changeMyPassword, fetchMe, login as loginApi, register as registerApi } from '../authApi';

const AuthContext = createContext(null);

// Tài khoản đăng nhập bản online là Quản trị viên — thao tác nào không có server để lưu (lập
// phiếu, duyệt tài khoản) sẽ báo rõ lý do; đồng bộ Sheet + cài đặt ngưỡng chạy được (staticSnapshot.writeFleet).
function vaultUser(username) {
  return { id: 0, email: username, full_name: username, role: 'admin', status: 'active' };
}

export function AuthProvider({ children }) {
  const [user, setUser] = useState(() => (IS_VAULT ? null : IS_STATIC ? STATIC_USER : getStoredUser()));
  // "ready" tách biệt với "user" vì lúc mới tải trang, ta có sẵn user cũ trong localStorage
  // nhưng CHƯA biết token đó còn hợp lệ hay không (có thể đã hết hạn/bị Admin khoá) — phải chờ
  // gọi /me xác nhận rồi mới cho ProtectedRoute quyết định redirect hay không, tránh nháy màn hình.
  const [ready, setReady] = useState(false);

  useEffect(() => {
    if (IS_VAULT) {
      restoreVault()
        .then((data) => {
          if (!data) return;
          setVaultData(data);
          setUser(vaultUser(data.username));
        })
        .finally(() => setReady(true));
      return;
    }
    const token = getToken();
    // Bản xem tĩnh không có backend để xác thực — luôn là khách xem.
    if (IS_STATIC || !token) {
      setReady(true);
      return;
    }
    fetchMe()
      .then((freshUser) => {
        setUser(freshUser);
        setSession(token, freshUser);
      })
      .catch(() => {
        clearSession();
        setUser(null);
      })
      .finally(() => setReady(true));
  }, []);

  useEffect(() => {
    function onSessionExpired() {
      setUser(null);
    }
    window.addEventListener('fleet:session-expired', onSessionExpired);
    return () => window.removeEventListener('fleet:session-expired', onSessionExpired);
  }, []);

  const login = useCallback(async (email, password) => {
    if (IS_VAULT) {
      const data = await unlockVault(email, password);
      setVaultData(data);
      const vaultLoggedIn = vaultUser(data.username);
      setUser(vaultLoggedIn);
      return vaultLoggedIn;
    }
    const { access_token, user: loggedInUser } = await loginApi(email, password);
    setSession(access_token, loggedInUser);
    setUser(loggedInUser);
    return loggedInUser;
  }, []);

  const register = useCallback((payload) => registerApi(payload), []);

  const logout = useCallback(() => {
    if (IS_VAULT) {
      forgetVault();
      setVaultData(null);
      setUser(null);
      return;
    }
    if (IS_STATIC) return;
    clearSession();
    setUser(null);
  }, []);

  const changePassword = useCallback(async (oldPassword, newPassword) => {
    const updated = await changeMyPassword(oldPassword, newPassword);
    setUser(updated);
    setSession(getToken(), updated);
    return updated;
  }, []);

  const hasRole = useCallback((...roles) => !!user && roles.includes(user.role), [user]);

  const value = { user, ready, login, register, logout, changePassword, hasRole };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}
