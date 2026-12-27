export interface VaultFolderDto {
  id: string;
  parentId: string | null;
  encMeta: string;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export interface VaultFileDto {
  id: string;
  folderId: string | null;
  sizeBytes: number;
  encMeta: string;
  createdAt: string;
  updatedAt: string;
}

export interface AuthSessionDto {
  userId: string;
  vaultSalt: string;
  wrappedVaultKey: string;
  encProfile: string | null;
}

async function apiJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('Content-Type') && typeof init.body === 'string') {
    headers.set('Content-Type', 'application/json');
  }
  const res = await fetch(path, {
    ...init,
    headers,
    credentials: 'same-origin',
    cache: 'no-store',
  });
  let payload: unknown = null;
  const ct = res.headers.get('Content-Type') || '';
  if (ct.includes('application/json')) {
    payload = await res.json();
  }
  if (!res.ok) {
    const msg =
      payload && typeof payload === 'object' && 'error' in payload && typeof (payload as { error: unknown }).error === 'string'
        ? (payload as { error: string }).error
        : `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return payload as T;
}

export const api = {
  health(): Promise<{ ok: boolean; version: string }> {
    return apiJson('/api/health');
  },

  challenge(usernameHash: string): Promise<{ authSalt: string; vaultSalt: string }> {
    return apiJson('/api/auth/challenge', {
      method: 'POST',
      body: JSON.stringify({ usernameHash }),
    });
  },

  register(body: {
    usernameHash: string;
    authSalt: string;
    vaultSalt: string;
    authKeyHash: string;
    wrappedVaultKey: string;
    wrappedRecoveryKey: string;
    recoveryKeyHash: string;
    encProfile?: string | null;
  }): Promise<AuthSessionDto> {
    return apiJson('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  login(usernameHash: string, authKeyHash: string): Promise<AuthSessionDto> {
    return apiJson('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ usernameHash, authKeyHash }),
    });
  },

  recoverFetch(usernameHash: string, recoveryKeyHash: string): Promise<{ wrappedRecoveryKey: string }> {
    return apiJson('/api/auth/recover', {
      method: 'POST',
      body: JSON.stringify({ usernameHash, recoveryKeyHash, mode: 'fetch' }),
    });
  },

  recoverReset(body: {
    usernameHash: string;
    recoveryKeyHash: string;
    newAuthSalt: string;
    newVaultSalt: string;
    newAuthKeyHash: string;
    newWrappedVaultKey: string;
  }): Promise<AuthSessionDto & { ok: boolean }> {
    return apiJson('/api/auth/recover', {
      method: 'POST',
      body: JSON.stringify({ ...body, mode: 'reset' }),
    });
  },

  me(): Promise<{ authenticated: true } & AuthSessionDto> {
    return apiJson('/api/auth/me');
  },

  logout(): Promise<{ ok: boolean }> {
    return apiJson('/api/auth/logout', { method: 'POST' });
  },

  deleteAccount(authKeyHash: string): Promise<{ ok: boolean; deletedFiles: number }> {
    return apiJson('/api/auth/account', {
      method: 'DELETE',
      body: JSON.stringify({ authKeyHash }),
    });
  },

  getTree(): Promise<{ folders: VaultFolderDto[]; files: VaultFileDto[]; totalBytes: number }> {
    return apiJson('/api/vault/tree');
  },

  createFolder(body: {
    id?: string;
    parentId: string | null;
    encMeta: string;
    sortOrder?: number;
  }): Promise<VaultFolderDto> {
    return apiJson('/api/folders', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  updateFolder(
    id: string,
    body: { parentId?: string | null; encMeta?: string; sortOrder?: number }
  ): Promise<VaultFolderDto> {
    return apiJson(`/api/folders/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  },

  deleteFolder(id: string): Promise<{ deletedFolders: number; deletedFiles: number }> {
    return apiJson(`/api/folders/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },

  async uploadEncryptedFile(
    blob: ArrayBuffer,
    encMeta: string,
    folderId: string | null,
    signal?: AbortSignal
  ): Promise<VaultFileDto> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/octet-stream',
      'X-Enc-Meta': encMeta,
    };
    if (folderId) headers['X-Folder-Id'] = folderId;

    const res = await fetch('/api/files', {
      method: 'POST',
      headers,
      body: blob,
      credentials: 'same-origin',
      cache: 'no-store',
      signal,
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data?.error || `Upload fehlgeschlagen (HTTP ${res.status})`);
    }
    return data as VaultFileDto;
  },

  updateFile(id: string, body: { folderId?: string | null; encMeta?: string }): Promise<VaultFileDto> {
    return apiJson(`/api/files/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  },

  async downloadEncryptedBlob(id: string, signal?: AbortSignal): Promise<ArrayBuffer> {
    const res = await fetch(`/api/files/${encodeURIComponent(id)}/blob`, {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      signal,
    });
    if (!res.ok) {
      throw new Error(`Download fehlgeschlagen (HTTP ${res.status})`);
    }
    return res.arrayBuffer();
  },

  deleteFile(id: string): Promise<{ ok: boolean }> {
    return apiJson(`/api/files/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },
};

export async function runConcurrentQueue<T>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
  signal?: AbortSignal
): Promise<{ succeeded: number; failed: Array<{ index: number; error: string }> }> {
  let cursor = 0;
  let succeeded = 0;
  const failed: Array<{ index: number; error: string }> = [];

  async function next(): Promise<void> {
    while (cursor < items.length) {
      if (signal?.aborted) return;
      const idx = cursor++;
      try {
        await worker(items[idx], idx);
        succeeded++;
      } catch (err) {
        if (signal?.aborted) return;
        failed.push({
          index: idx,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  const runners = Array.from({ length: Math.min(concurrency, items.length) }, () => next());
  await Promise.all(runners);
  return { succeeded, failed };
}
