/**
 * 應用層錯誤：附帶 HTTP status，讓路由能對應到既有狀態碼語意。
 */
class AppError extends Error {
    constructor(message, status = 500) {
        super(message);
        this.name = this.constructor.name;
        this.status = status;
    }
}

class ValidationError extends AppError {
    constructor(message) { super(message, 400); }
}

class NotFoundError extends AppError {
    constructor(message) { super(message, 404); }
}

class ConflictError extends AppError {
    constructor(message) { super(message, 409); }
}

class IdempotencyConflictError extends AppError {
    constructor(message) { super(message, 409); }
}

class AccountHasTransactionsError extends AppError {
    constructor(message, count) {
        super(message, 409);
        this.count = count;
    }
}

/** 將 store 丟出的錯誤轉成既有 API 的 JSON 形狀。 */
function sendError(res, err) {
    if (err && typeof err.status === 'number') {
        return res.status(err.status).json({ error: err.message });
    }
    return res.status(500).json({ error: err.message });
}

module.exports = {
    AppError,
    ValidationError,
    NotFoundError,
    ConflictError,
    IdempotencyConflictError,
    AccountHasTransactionsError,
    sendError,
};
