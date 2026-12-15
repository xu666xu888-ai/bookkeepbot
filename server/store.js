/**
 * Firestore-backed ledger store.
 *
 * 以 row/document collections 實作，取代 production SQLite：
 *   accounts/{id}, categories/{id}, transactions/{id}, bot_users/{chatId},
 *   idempotency_keys/{sha256}, meta/sequences（數字 ID high-water mark）,
 *   以及 account_names / category_names 唯一性索引。
 *
 * 所有多步驟變更都使用 Firestore transaction，確保計數器、關聯一致性、
 * 冪等與分類刪除（unlink + delete）具原子性。
 */
const {
    COLLECTIONS,
    META_DOCS,
    getFirestore,
    sha256Hex,
    idempotencyDocId,
    nameDocId,
    localDateTimeString,
    healthCheck,
    terminateFirestore,
    assertFirestoreConfig,
} = require('./firestore');
const {
    ValidationError,
    NotFoundError,
    ConflictError,
    IdempotencyConflictError,
    AccountHasTransactionsError,
} = require('./errors');

assertFirestoreConfig();

// 單一 Firestore transaction 的寫入上限為 500，保留餘裕給序號與冪等紀錄。
const MAX_BATCH_SIZE = 50;

function toAccount(data) {
    return {
        id: Number(data.id),
        name: String(data.name),
        created_at: data.created_at === undefined ? null : data.created_at,
    };
}

function toCategory(data) {
    return { id: Number(data.id), name: String(data.name) };
}

function toTransaction(data) {
    return {
        id: Number(data.id),
        date: String(data.date),
        time: String(data.time),
        item: String(data.item),
        amount: Number(data.amount),
        type: data.type === undefined || data.type === null ? 'expense' : String(data.type),
        description: data.description === undefined || data.description === null ? '' : String(data.description),
        account_id: Number(data.account_id),
        category_id: data.category_id === undefined || data.category_id === null ? null : Number(data.category_id),
        created_at: data.created_at === undefined ? null : data.created_at,
    };
}

function toBotUser(data) {
    return {
        chat_id: String(data.chat_id),
        authorized: Number(data.authorized || 0),
        authorized_at: data.authorized_at === undefined ? null : data.authorized_at,
    };
}

function joinTransaction(row, account, category) {
    return {
        ...row,
        account_name: account ? account.name : null,
        category_name: category ? category.name : null,
    };
}

function hashPayload(payload) {
    const canonical = JSON.stringify({
        account_id: Number(payload.account_id),
        amount: Number(payload.amount),
        category_id: payload.category_id === null || payload.category_id === undefined ? null : Number(payload.category_id),
        date: String(payload.date),
        description: payload.description === undefined || payload.description === null ? '' : String(payload.description),
        item: String(payload.item),
        time: String(payload.time),
        type: payload.type || 'expense',
    });
    return sha256Hex(canonical);
}

function replayResult(record, requestHash) {
    if (record.request_hash && record.request_hash !== requestHash) {
        throw new IdempotencyConflictError('Idempotency-Key 已用於不同的請求內容');
    }
    return {
        replay: true,
        status_code: Number(record.status_code),
        body: JSON.parse(record.response_body),
        request_hash: record.request_hash || null,
    };
}

function nextSeq(data, key) {
    return Number((data && data[key]) || 0) + 1;
}

// Match the previous SQLite LIKE contract, including ASCII-only case folding.
function searchMatcher(search) {
    const fold = value => String(value).replace(/[A-Z]/g, c => c.toLowerCase());
    const pattern = [...fold(search)].map(c => c === '%' ? '[\\s\\S]*' : c === '_' ? '[\\s\\S]' :
        c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('');
    const regex = new RegExp(pattern, 'u');
    return value => regex.test(fold(value));
}

function createStore({ firestore }) {
    const accountsCol = () => firestore.collection(COLLECTIONS.accounts);
    const accountNamesCol = () => firestore.collection(COLLECTIONS.accountNames);
    const categoriesCol = () => firestore.collection(COLLECTIONS.categories);
    const categoryNamesCol = () => firestore.collection(COLLECTIONS.categoryNames);
    const transactionsCol = () => firestore.collection(COLLECTIONS.transactions);
    const botUsersCol = () => firestore.collection(COLLECTIONS.botUsers);
    const idempotencyCol = () => firestore.collection(COLLECTIONS.idempotencyKeys);
    const sequencesRef = () => firestore.collection(COLLECTIONS.meta).doc(META_DOCS.sequences);

    // ---------- Transactions ----------

    async function listTransactions(params = {}) {
        const [txSnap, accSnap, catSnap] = await Promise.all([
            transactionsCol().get(),
            accountsCol().get(),
            categoriesCol().get(),
        ]);

        const accountNames = new Map(accSnap.docs.map(d => [Number(d.data().id), String(d.data().name)]));
        const categoryNames = new Map(catSnap.docs.map(d => [Number(d.data().id), String(d.data().name)]));

        const matchesSearch = params.search ? searchMatcher(params.search) : null;
        const accountId = params.account_id !== undefined && params.account_id !== '' ? Number(params.account_id) : null;
        const categoryId = params.category_id !== undefined && params.category_id !== '' ? Number(params.category_id) : null;
        const dateFrom = params.date_from ? String(params.date_from) : null;
        const dateTo = params.date_to ? String(params.date_to) : null;

        const filtered = txSnap.docs.map(d => toTransaction(d.data())).filter(t => {
            if (matchesSearch && !matchesSearch(t.item) && !matchesSearch(t.description)) return false;
            if (accountId !== null && t.account_id !== accountId) return false;
            if (categoryId !== null && t.category_id !== categoryId) return false;
            if (dateFrom !== null && !(t.date >= dateFrom)) return false;
            if (dateTo !== null && !(t.date <= dateTo)) return false;
            return true;
        });

        filtered.sort((a, b) => {
            if (a.date !== b.date) return a.date < b.date ? 1 : -1;
            if (a.time !== b.time) return a.time < b.time ? 1 : -1;
            return b.id - a.id;
        });

        const parsedLimit = Math.min(Math.max(Number(params.limit) || 500, 1), 1000);
        const parsedPage = Math.max(Number(params.page) || 1, 1);
        const offset = (parsedPage - 1) * parsedLimit;

        const data = filtered.slice(offset, offset + parsedLimit).map(t => ({
            ...t,
            account_name: accountNames.has(t.account_id) ? accountNames.get(t.account_id) : null,
            category_name: t.category_id !== null && categoryNames.has(t.category_id) ? categoryNames.get(t.category_id) : null,
        }));

        return { data, total: filtered.length, page: parsedPage, limit: parsedLimit };
    }

    async function getTransactionById(id) {
        const numId = Number(id);
        if (!Number.isFinite(numId)) return null;
        const doc = await transactionsCol().doc(String(numId)).get();
        return doc.exists ? toTransaction(doc.data()) : null;
    }

    async function getJoinedTransaction(id) {
        const numId = Number(id);
        const doc = await transactionsCol().doc(String(numId)).get();
        if (!doc.exists) return null;
        const row = toTransaction(doc.data());
        const [accDoc, catDoc] = await Promise.all([
            accountsCol().doc(String(row.account_id)).get(),
            row.category_id === null ? Promise.resolve(null) : categoriesCol().doc(String(row.category_id)).get(),
        ]);
        return joinTransaction(row, accDoc && accDoc.exists ? toAccount(accDoc.data()) : null,
            catDoc && catDoc.exists ? toCategory(catDoc.data()) : null);
    }

    async function createTransaction(payload, options = {}) {
        const { idempotencyKey = null, method = 'POST', path = '/api/transactions/' } = options;
        const requestHash = hashPayload(payload);
        const idemRef = idempotencyKey
            ? idempotencyCol().doc(idempotencyDocId(method, path, idempotencyKey))
            : null;

        if (idemRef) {
            const existing = await idemRef.get();
            if (existing.exists) return replayResult(existing.data(), requestHash);
        }

        let result = null;
        await firestore.runTransaction(async (tx) => {
            if (idemRef) {
                const idemDoc = await tx.get(idemRef);
                if (idemDoc.exists) {
                    result = replayResult(idemDoc.data(), requestHash);
                    return;
                }
            }

            const accountRef = accountsCol().doc(String(payload.account_id));
            const accountDoc = await tx.get(accountRef);
            if (!accountDoc.exists) throw new ValidationError('帳戶不存在');

            let categoryDoc = null;
            if (payload.category_id !== null && payload.category_id !== undefined) {
                categoryDoc = await tx.get(categoriesCol().doc(String(payload.category_id)));
                if (!categoryDoc.exists) throw new ValidationError('分類不存在');
            }

            const seqDoc = await tx.get(sequencesRef());
            const nextId = nextSeq(seqDoc.data(), 'transactions');
            const account = toAccount(accountDoc.data());
            const category = categoryDoc ? toCategory(categoryDoc.data()) : null;

            const row = {
                id: nextId,
                date: String(payload.date),
                time: String(payload.time),
                item: String(payload.item),
                amount: Number(payload.amount),
                type: payload.type || 'expense',
                description: payload.description === undefined || payload.description === null ? '' : String(payload.description),
                account_id: Number(payload.account_id),
                category_id: payload.category_id === null || payload.category_id === undefined ? null : Number(payload.category_id),
                created_at: localDateTimeString(),
            };

            tx.set(transactionsCol().doc(String(nextId)), row);
            tx.set(sequencesRef(), { transactions: nextId }, { merge: true });

            const joined = joinTransaction(row, account, category);
            if (idemRef) {
                tx.set(idemRef, {
                    key: idempotencyKey,
                    method,
                    path,
                    status_code: 201,
                    response_body: JSON.stringify(joined),
                    request_hash: requestHash,
                    created_at: row.created_at,
                });
            }
            result = { replay: false, row: joined };
        });

        if (result && !result.replay) {
            cleanupExpiredIdempotency().catch(() => { /* 清理失敗不影響財務寫入 */ });
        }
        return result;
    }

    async function updateTransaction(id, patch = {}) {
        const numId = Number(id);
        let output = null;

        await firestore.runTransaction(async (tx) => {
            const ref = transactionsCol().doc(String(numId));
            const doc = await tx.get(ref);
            if (!doc.exists) throw new NotFoundError('交易記錄不存在');
            const existing = toTransaction(doc.data());

            const accountId = patch.account_id ? Number(patch.account_id) : existing.account_id;
            const categoryId = patch.category_id !== undefined
                ? (patch.category_id ? Number(patch.category_id) : null)
                : existing.category_id;

            const accountDoc = await tx.get(accountsCol().doc(String(accountId)));
            if (!accountDoc.exists) throw new ValidationError('帳戶不存在');

            let categoryDoc = null;
            if (categoryId !== null) {
                categoryDoc = await tx.get(categoriesCol().doc(String(categoryId)));
                if (!categoryDoc.exists) throw new ValidationError('分類不存在');
            }

            const row = {
                ...existing,
                date: patch.date || existing.date,
                time: patch.time || existing.time,
                item: patch.item || existing.item,
                amount: patch.amount !== undefined ? Math.abs(Number(patch.amount)) : existing.amount,
                type: patch.type || existing.type || 'expense',
                description: patch.description !== undefined ? patch.description : existing.description,
                account_id: accountId,
                category_id: categoryId,
            };

            tx.set(ref, row, { merge: true });
            output = joinTransaction(row, toAccount(accountDoc.data()),
                categoryDoc ? toCategory(categoryDoc.data()) : null);
        });

        return output;
    }

    async function deleteTransaction(id) {
        const numId = Number(id);
        const ref = transactionsCol().doc(String(numId));
        await firestore.runTransaction(async (tx) => {
            const doc = await tx.get(ref);
            if (!doc.exists) throw new NotFoundError('交易記錄不存在');
            tx.delete(ref);
        });
        return true;
    }

    /**
     * 原子性批次建立：全部成功或全部不寫入，整批共用一個 idempotency key。
     * 回傳 { replay, rows } 或重播結果。
     */
    async function createTransactionsBatch(payloads, options = {}) {
        const { idempotencyKey = null, method = 'POST', path = '/api/transactions/batch' } = options;
        if (!Array.isArray(payloads) || payloads.length === 0) throw new ValidationError('批次內容不可為空');
        if (payloads.length > MAX_BATCH_SIZE) throw new ValidationError(`單次批次最多 ${MAX_BATCH_SIZE} 筆`);

        const requestHash = sha256Hex(payloads.map(hashPayload).join('\n'));
        const idemRef = idempotencyKey
            ? idempotencyCol().doc(idempotencyDocId(method, path, idempotencyKey))
            : null;

        let result = null;
        await firestore.runTransaction(async (tx) => {
            if (idemRef) {
                const idemDoc = await tx.get(idemRef);
                if (idemDoc.exists) {
                    result = replayResult(idemDoc.data(), requestHash);
                    return;
                }
            }

            const accountIds = [...new Set(payloads.map(p => Number(p.account_id)))];
            const categoryIds = [...new Set(payloads
                .filter(p => p.category_id !== null && p.category_id !== undefined)
                .map(p => Number(p.category_id)))];

            const accounts = new Map();
            for (const id of accountIds) {
                const doc = await tx.get(accountsCol().doc(String(id)));
                if (!doc.exists) throw new ValidationError('帳戶不存在');
                accounts.set(id, toAccount(doc.data()));
            }
            const categories = new Map();
            for (const id of categoryIds) {
                const doc = await tx.get(categoriesCol().doc(String(id)));
                if (!doc.exists) throw new ValidationError('分類不存在');
                categories.set(id, toCategory(doc.data()));
            }

            const seqDoc = await tx.get(sequencesRef());
            let nextId = nextSeq(seqDoc.data(), 'transactions');
            const createdAt = localDateTimeString();

            const rows = payloads.map(payload => {
                const categoryId = payload.category_id === null || payload.category_id === undefined
                    ? null : Number(payload.category_id);
                const row = {
                    id: nextId++,
                    date: String(payload.date),
                    time: String(payload.time),
                    item: String(payload.item),
                    amount: Number(payload.amount),
                    type: payload.type || 'expense',
                    description: payload.description === undefined || payload.description === null ? '' : String(payload.description),
                    account_id: Number(payload.account_id),
                    category_id: categoryId,
                    created_at: createdAt,
                };
                tx.set(transactionsCol().doc(String(row.id)), row);
                return joinTransaction(row, accounts.get(row.account_id),
                    categoryId === null ? null : categories.get(categoryId));
            });

            tx.set(sequencesRef(), { transactions: nextId - 1 }, { merge: true });

            if (idemRef) {
                tx.set(idemRef, {
                    key: idempotencyKey,
                    method,
                    path,
                    status_code: 201,
                    response_body: JSON.stringify({ data: rows }),
                    request_hash: requestHash,
                    created_at: createdAt,
                });
            }
            result = { replay: false, rows };
        });

        if (result && !result.replay) {
            cleanupExpiredIdempotency().catch(() => { /* 清理失敗不影響財務寫入 */ });
        }
        return result;
    }

    // ---------- Accounts ----------

    async function listAccounts() {
        const [accSnap, txSnap] = await Promise.all([accountsCol().get(), transactionsCol().get()]);
        const stats = new Map();

        for (const d of txSnap.docs) {
            const t = toTransaction(d.data());
            const entry = stats.get(t.account_id) || { spent: 0, income: 0 };
            if (t.type === 'income') entry.income += t.amount;
            else entry.spent += t.amount;
            stats.set(t.account_id, entry);
        }

        return accSnap.docs.map(d => toAccount(d.data()))
            .sort((a, b) => {
                if (a.created_at !== b.created_at) return (a.created_at || '') < (b.created_at || '') ? -1 : 1;
                return a.id - b.id;
            })
            .map(a => {
                const entry = stats.get(a.id) || { spent: 0, income: 0 };
                return {
                    id: a.id,
                    name: a.name,
                    created_at: a.created_at,
                    total_spent: entry.spent,
                    balance: entry.income - entry.spent,
                };
            });
    }

    async function listAccountNames() {
        const snap = await accountsCol().get();
        return snap.docs.map(d => ({ id: Number(d.data().id), name: String(d.data().name) }))
            .sort((a, b) => a.id - b.id);
    }

    async function createAccount(name) {
        const existingAccount = await accountNamesCol().doc(nameDocId(name)).get();
        if (existingAccount.exists) throw new ConflictError('帳戶名稱已存在');

        let account = null;
        await firestore.runTransaction(async (tx) => {
            const nameRef = accountNamesCol().doc(nameDocId(name));
            const nameDoc = await tx.get(nameRef);
            if (nameDoc.exists) throw new ConflictError('帳戶名稱已存在');

            const seqDoc = await tx.get(sequencesRef());
            const nextId = nextSeq(seqDoc.data(), 'accounts');
            account = { id: nextId, name, created_at: localDateTimeString() };

            tx.set(accountsCol().doc(String(nextId)), account);
            tx.set(nameRef, { name, id: nextId });
            tx.set(sequencesRef(), { accounts: nextId }, { merge: true });
        });

        return { ...account, balance: 0 };
    }

    async function updateAccount(id, name) {
        const numId = Number(id);
        let updated = null;

        await firestore.runTransaction(async (tx) => {
            const ref = accountsCol().doc(String(numId));
            const doc = await tx.get(ref);
            if (!doc.exists) throw new NotFoundError('帳戶不存在');
            const existing = toAccount(doc.data());

            if (existing.name === name) {
                updated = existing;
                return;
            }

            const newNameRef = accountNamesCol().doc(nameDocId(name));
            const newNameDoc = await tx.get(newNameRef);
            if (newNameDoc.exists) throw new ConflictError('帳戶名稱已存在');

            tx.set(ref, { name }, { merge: true });
            tx.delete(accountNamesCol().doc(nameDocId(existing.name)));
            tx.set(newNameRef, { name, id: numId });
            updated = { ...existing, name };
        });

        return updated;
    }

    async function deleteAccount(id) {
        const numId = Number(id);

        const linked = await transactionsCol().where('account_id', '==', numId).get();
        if (linked.size > 0) {
            throw new AccountHasTransactionsError(`此帳戶有 ${linked.size} 筆交易，無法刪除`, linked.size);
        }

        await firestore.runTransaction(async (tx) => {
            const ref = accountsCol().doc(String(numId));
            const doc = await tx.get(ref);
            if (!doc.exists) throw new NotFoundError('帳戶不存在');
            const account = toAccount(doc.data());

            const innerLinked = await tx.get(transactionsCol().where('account_id', '==', numId).limit(1));
            if (!innerLinked.empty) {
                throw new AccountHasTransactionsError('此帳戶有關聯交易，無法刪除', 1);
            }

            tx.delete(ref);
            tx.delete(accountNamesCol().doc(nameDocId(account.name)));
        });

        return true;
    }

    // ---------- Categories ----------

    async function listCategories() {
        const snap = await categoriesCol().get();
        return snap.docs.map(d => toCategory(d.data()))
            .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    }

    async function createCategory(name) {
        const existing = await categoryNamesCol().doc(nameDocId(name)).get();
        if (existing.exists) throw new ConflictError('分類名稱已存在');

        let category = null;
        await firestore.runTransaction(async (tx) => {
            const nameRef = categoryNamesCol().doc(nameDocId(name));
            const nameDoc = await tx.get(nameRef);
            if (nameDoc.exists) throw new ConflictError('分類名稱已存在');

            const seqDoc = await tx.get(sequencesRef());
            const nextId = nextSeq(seqDoc.data(), 'categories');
            category = { id: nextId, name };

            tx.set(categoriesCol().doc(String(nextId)), category);
            tx.set(nameRef, { name, id: nextId });
            tx.set(sequencesRef(), { categories: nextId }, { merge: true });
        });

        return category;
    }

    async function deleteCategory(id) {
        const numId = Number(id);

        await firestore.runTransaction(async (tx) => {
            const ref = categoriesCol().doc(String(numId));
            const doc = await tx.get(ref);
            if (!doc.exists) throw new NotFoundError('分類不存在');
            const category = toCategory(doc.data());

            const linked = await tx.get(transactionsCol().where('category_id', '==', numId));
            for (const linkedDoc of linked.docs) {
                tx.set(linkedDoc.ref, { category_id: null }, { merge: true });
            }

            tx.delete(ref);
            tx.delete(categoryNamesCol().doc(nameDocId(category.name)));
        });

        return true;
    }

    // ---------- bot_users ----------

    async function getBotUser(chatId) {
        const doc = await botUsersCol().doc(String(chatId)).get();
        return doc.exists ? toBotUser(doc.data()) : null;
    }

    async function authorizeBotUser(chatId) {
        const ref = botUsersCol().doc(String(chatId));
        const authorized_at = new Date().toISOString();
        await ref.set({ chat_id: String(chatId), authorized: 1, authorized_at }, { merge: true });
        return { chat_id: String(chatId), authorized: 1, authorized_at };
    }

    // ---------- idempotency ----------

    async function getIdempotency(method, path, key) {
        const doc = await idempotencyCol().doc(idempotencyDocId(method, path, key)).get();
        return doc.exists ? doc.data() : null;
    }

    async function cleanupExpiredIdempotency(max = 200) {
        const cutoff = localDateTimeString(new Date(Date.now() - 2 * 24 * 60 * 60 * 1000));
        const snap = await idempotencyCol().where('created_at', '<', cutoff).limit(max).get();
        if (snap.empty) return 0;
        const batch = firestore.batch();
        snap.docs.forEach(d => batch.delete(d.ref));
        await batch.commit();
        return snap.size;
    }

    // ---------- sequences / raw ledger ----------

    async function getSequences() {
        const doc = await sequencesRef().get();
        const data = doc.exists ? doc.data() : {};
        return {
            accounts: Number(data.accounts || 0),
            categories: Number(data.categories || 0),
            transactions: Number(data.transactions || 0),
        };
    }

    async function readLedgerRows() {
        const [accSnap, catSnap, txSnap, botSnap, idemSnap] = await Promise.all([
            accountsCol().get(),
            categoriesCol().get(),
            transactionsCol().get(),
            botUsersCol().get(),
            idempotencyCol().get(),
        ]);
        return {
            sequences: await getSequences(),
            accounts: accSnap.docs.map(d => toAccount(d.data())),
            categories: catSnap.docs.map(d => toCategory(d.data())),
            transactions: txSnap.docs.map(d => toTransaction(d.data())),
            bot_users: botSnap.docs.map(d => toBotUser(d.data())),
            idempotency_keys: idemSnap.docs.map(d => ({
                key: String(d.data().key),
                ...(d.data().request_hash ? { request_hash: String(d.data().request_hash) } : {}),
                method: String(d.data().method),
                path: String(d.data().path),
                status_code: Number(d.data().status_code),
                response_body: String(d.data().response_body),
                created_at: d.data().created_at === undefined ? null : d.data().created_at,
            })),
        };
    }

    /**
     * 一致性讀取快照：所有集合在同一個 read-only transaction 內讀取。
     */
    async function readConsistentSnapshot({ allocateSequence = false } = {}) {
        return firestore.runTransaction(async (tx) => {
            const accSnap = await tx.get(accountsCol());
            const catSnap = await tx.get(categoriesCol());
            const txSnap = await tx.get(transactionsCol());
            const botSnap = await tx.get(botUsersCol());
            const idemSnap = await tx.get(idempotencyCol());
            const seqDoc = await tx.get(sequencesRef());

            const snapshotRef = firestore.collection(COLLECTIONS.meta).doc(META_DOCS.snapshotSeq);
            const snapshotDoc = allocateSequence ? await tx.get(snapshotRef) : null;
            const snapshotSeq = snapshotDoc ? Number(snapshotDoc.data()?.seq || 0) + 1 : null;
            if (allocateSequence) tx.set(snapshotRef, { seq: snapshotSeq });
            const seq = seqDoc.exists ? seqDoc.data() : {};
            return {
                snapshot_seq: snapshotSeq,
                sequences: {
                    accounts: Number(seq.accounts || 0),
                    categories: Number(seq.categories || 0),
                    transactions: Number(seq.transactions || 0),
                },
                accounts: accSnap.docs.map(d => toAccount(d.data())),
                categories: catSnap.docs.map(d => toCategory(d.data())),
                transactions: txSnap.docs.map(d => toTransaction(d.data())),
                bot_users: botSnap.docs.map(d => toBotUser(d.data())),
                idempotency_keys: idemSnap.docs.map(d => ({
                    key: String(d.data().key),
                ...(d.data().request_hash ? { request_hash: String(d.data().request_hash) } : {}),
                    method: String(d.data().method),
                    path: String(d.data().path),
                    status_code: Number(d.data().status_code),
                    response_body: String(d.data().response_body),
                    created_at: d.data().created_at === undefined ? null : d.data().created_at,
                })),
            };
        });
    }

    return {
        listTransactions,
        getTransactionById,
        getJoinedTransaction,
        createTransaction,
        updateTransaction,
        deleteTransaction,
        createTransactionsBatch,
        listAccounts,
        listAccountNames,
        createAccount,
        updateAccount,
        deleteAccount,
        listCategories,
        createCategory,
        deleteCategory,
        getBotUser,
        authorizeBotUser,
        getIdempotency,
        cleanupExpiredIdempotency,
        getSequences,
        readLedgerRows,
        readConsistentSnapshot,
    };
}

const defaultStore = createStore({ firestore: getFirestore() });

module.exports = {
    ...defaultStore,
    createStore,
    healthCheck,
    terminateFirestore,
    idempotencyDocId,
    nameDocId,
    hashPayload,
    assertFirestoreConfig,
    MAX_BATCH_SIZE,
};
