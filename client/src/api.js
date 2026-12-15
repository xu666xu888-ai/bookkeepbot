/**
 * API 封裝層
 * - 自動攜帶 JWT Token
 * - 自動讀取 X-New-Token 實現滑動視窗刷新
 */

let token = localStorage.getItem('token');

export function getToken() {
    return token;
}

export function setToken(newToken) {
    token = newToken;
    if (newToken) {
        localStorage.setItem('token', newToken);
    } else {
        localStorage.removeItem('token');
    }
}

export function isLoggedIn() {
    return !!token;
}

export function logout() {
    setToken(null);
    window.location.reload();
}

async function request(path, options = {}) {
    const { idempotencyKey, ...fetchOptions } = options;
    const headers = {
        'Content-Type': 'application/json',
        ...(fetchOptions.headers || {})
    };

    if (token) {
        headers['Authorization'] = `Bearer ${token}`;
    }
    if (idempotencyKey) {
        headers['Idempotency-Key'] = idempotencyKey;
    }

    const res = await fetch(path, { ...fetchOptions, headers });

    // 滑動視窗：讀取新 Token
    const newToken = res.headers.get('X-New-Token');
    if (newToken) {
        setToken(newToken);
    }

    // 401 → 登出。只在「帶著登入 token 的請求被拒」時才登出重載；
    // 登入流程本身的 401（驗證碼或存取碼錯誤）要把訊息留在畫面上。
    if (res.status === 401 && token && !path.startsWith('/api/auth/')) {
        setToken(null);
        window.location.reload();
        throw new Error('未授權');
    }

    const contentType = res.headers.get('content-type') || '';
    const isJson = contentType.includes('application/json');
    const payload = isJson ? await res.json() : await res.text();

    if (!res.ok) {
        const message = isJson
            ? (payload.error || '請求失敗')
            : (typeof payload === 'string' && payload.trim() ? payload.trim() : `請求失敗 (${res.status})`);
        const error = new Error(message);
        error.status = res.status;
        if (isJson && payload.code) error.code = payload.code;
        // 5xx 可能發生在 commit 後，必須保留原 key。
        // 網路層錯誤不會有此標記，呼叫端必須沿用同一個 key 重試。
        error.definitive = res.status >= 400 && res.status < 500;
        throw error;
    }

    return payload;
}

// === Auth ===
export const api = {
    login: (code, preAuth) => request('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ code, preAuth })
    }),

    telegramAuth: (initData, accessToken) => request('/api/auth/telegram', {
        method: 'POST',
        body: JSON.stringify({ initData, accessToken })
    }),

    // === Transactions ===
    getTransactions: (params = {}) => {
        const qs = new URLSearchParams(params).toString();
        return request(`/api/transactions${qs ? '?' + qs : ''}`);
    },
    createTransaction: (data, options = {}) => request('/api/transactions', {
        method: 'POST',
        body: JSON.stringify(data),
        idempotencyKey: options.idempotencyKey,
    }),
    createTransactionsBatch: (transactions, options = {}) => request('/api/transactions/batch', {
        method: 'POST',
        body: JSON.stringify({ transactions }),
        idempotencyKey: options.idempotencyKey,
    }),
    updateTransaction: (id, data) => request(`/api/transactions/${id}`, {
        method: 'PUT',
        body: JSON.stringify(data)
    }),
    deleteTransaction: (id) => request(`/api/transactions/${id}`, {
        method: 'DELETE'
    }),

    // === Accounts ===
    getAccounts: () => request('/api/accounts'),
    createAccount: (name) => request('/api/accounts', {
        method: 'POST',
        body: JSON.stringify({ name })
    }),
    updateAccount: (id, name) => request(`/api/accounts/${id}`, {
        method: 'PUT',
        body: JSON.stringify({ name })
    }),
    deleteAccount: (id) => request(`/api/accounts/${id}`, {
        method: 'DELETE'
    }),

    // === Categories ===
    getCategories: () => request('/api/categories'),
    createCategory: (name) => request('/api/categories', {
        method: 'POST',
        body: JSON.stringify({ name })
    }),
    deleteCategory: (id) => request(`/api/categories/${id}`, {
        method: 'DELETE'
    }),

    // === AI ===
    aiParse: (text) => request('/api/ai/parse', {
        method: 'POST',
        body: JSON.stringify({ text })
    }),
};
