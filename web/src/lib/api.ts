const TOKEN_KEY = 'cm.token';

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}
export function setToken(t: string | null) {
  if (t) localStorage.setItem(TOKEN_KEY, t);
  else localStorage.removeItem(TOKEN_KEY);
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

type Listener = () => void;
const unauthorizedListeners = new Set<Listener>();
export function onUnauthorized(fn: Listener) {
  unauthorizedListeners.add(fn);
  return () => {
    unauthorizedListeners.delete(fn);
  };
}

async function request(method: string, path: string, body?: unknown): Promise<Response> {
  const headers: Record<string, string> = {};
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  let payload: BodyInit | undefined;
  if (body instanceof FormData) payload = body;
  else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(`/api${path}`, { method, headers, body: payload });
  if (res.status === 401 && !path.startsWith('/auth/login')) {
    setToken(null);
    unauthorizedListeners.forEach((fn) => fn());
  }
  if (!res.ok) {
    let msg = `请求失败（${res.status}）`;
    try {
      const data = await res.json();
      msg = data.error || msg;
    } catch {
      /* ignore */
    }
    throw new ApiError(res.status, msg);
  }
  return res;
}

export const api = {
  get: async <T>(path: string) => (await request('GET', path)).json() as Promise<T>,
  post: async <T>(path: string, body?: unknown) => (await request('POST', path, body ?? {})).json() as Promise<T>,
  patch: async <T>(path: string, body?: unknown) => (await request('PATCH', path, body ?? {})).json() as Promise<T>,
  del: async <T>(path: string) => (await request('DELETE', path)).json() as Promise<T>,
  blob: async (path: string) => (await request('GET', path)).blob(),
};

export interface UploadOptions {
  /** 已上传字节数、文件总字节数 */
  onProgress?: (loaded: number, total: number) => void;
  signal?: AbortSignal;
}

/**
 * 直接以原始请求体上传单个文件（不走 multipart）。
 * 后端可以边收边写入 R2，避免全部缓冲后再写一遍。
 */
export function uploadFile<T>(path: string, file: File, options: UploadOptions = {}): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api${path}`);
    const token = getToken();
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    xhr.setRequestHeader('X-File-Name', encodeURIComponent(file.name));
    if (file.type) xhr.setRequestHeader('Content-Type', file.type);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) options.onProgress?.(e.loaded, e.total);
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(xhr.responseText) as T);
        } catch {
          reject(new ApiError(xhr.status, '服务器返回了无法解析的响应'));
        }
        return;
      }
      let msg = `请求失败（${xhr.status}）`;
      try {
        msg = (JSON.parse(xhr.responseText) as { error?: string }).error || msg;
      } catch {
        /* ignore */
      }
      if (xhr.status === 401) {
        setToken(null);
        unauthorizedListeners.forEach((fn) => fn());
      }
      reject(new ApiError(xhr.status, msg));
    };
    xhr.onerror = () => reject(new ApiError(0, '网络错误，附件上传失败'));
    xhr.onabort = () => reject(new ApiError(0, '上传已取消'));
    if (options.signal) {
      if (options.signal.aborted) {
        reject(new DOMException('上传已取消', 'AbortError'));
        return;
      }
      options.signal.addEventListener('abort', () => xhr.abort(), { once: true });
    }
    // 直接发送 File：浏览器自动带上 Content-Length，进度也能按真实上传字节更新
    xhr.send(file);
  });
}

/** 通过带鉴权的 fetch 下载文件（不把 Token 放进 URL） */
export async function downloadFile(path: string, filename: string) {
  const blob = await api.blob(path);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
