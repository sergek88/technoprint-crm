import asyncio
import contextvars
from contextlib import asynccontextmanager

import jwt
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.responses import Response
from sqlalchemy import event, text
from sqlalchemy.orm import Session as _SyncSession

from app.config import SECRET_KEY, ALGORITHM
from app.database import init_db
from app.ws import manager
from app.routers import users, auth, orders, clients, services, expenses, monthly_costs, advances, debts, dashboard, search, salary, internal, cartridges, documents, works, org, goods, audit, offline


@asynccontextmanager
async def lifespan(app: FastAPI):
    await init_db()
    from app.telegram_bot import start_bot, stop_bot
    await start_bot()
    yield
    await stop_bot()


app = FastAPI(title="TechnoPrint CRM", version="1.0.0", lifespan=lifespan)


_OP_PENDING = 0          # sync_ops.status: запрос выполняется, в базе ещё ничего не записано
_OP_COMMITTED = 1        # sync_ops.status: обработчик уже записал данные (commit), ответ ещё не сохранён
_OP_STALE_SEC = 120      # «выполняется» дольше — считаем брошенным (процесс упал посреди запроса)
_OP_WAIT_SEC = 30        # сколько дубль ждёт завершения оригинала
_OP_DONE_LOST = '{"detail": "Операция уже выполнена на сервере (ответ не дошёл)"}'

# op_id текущего запроса — видно обработчику (контекст копируется в задачу call_next)
_current_op: contextvars.ContextVar = contextvars.ContextVar("tp_op_id", default=None)


@event.listens_for(_SyncSession, "before_commit")
def _mark_op_committed(session):
    """Пометить op «данные записаны» В ТОЙ ЖЕ транзакции, что и сами данные.
    Тогда сбой ПОСЛЕ commit (ошибка в пересчёте, обрыв) не даёт повтору выполнить действие снова."""
    op = _current_op.get()
    if not op:
        return
    session.execute(text("UPDATE sync_ops SET status = :c WHERE op_id = :op AND status = :p"),
                    {"c": _OP_COMMITTED, "op": op, "p": _OP_PENDING})


async def _op_claim(op_id: str):
    """Атомарно занять op_id. → (True, None), если занят нами; иначе (False, (status, response) | None)."""
    from app.database import async_session
    async with async_session() as db:
        got = (await db.execute(text(
            "INSERT INTO sync_ops (op_id, status, response, created_at) VALUES (:op, :st, NULL, now()) "
            "ON CONFLICT (op_id) DO NOTHING RETURNING op_id"), {"op": op_id, "st": _OP_PENDING})).first()
        if got is None:
            stale = f"created_at < now() - interval '{int(_OP_STALE_SEC)} seconds'"
            # «выполняется» слишком давно и ничего не записано → оригинал умер, забираем себе
            got = (await db.execute(text(
                f"UPDATE sync_ops SET created_at = now() WHERE op_id = :op AND status = :p AND {stale} RETURNING op_id"),
                {"op": op_id, "p": _OP_PENDING})).first()
            # данные записаны, а ответ так и не сохранён (процесс упал) → действие НЕ повторяем
            await db.execute(text(
                f"UPDATE sync_ops SET status = 409, response = :r WHERE op_id = :op AND status = :c AND {stale}"),
                {"op": op_id, "c": _OP_COMMITTED, "r": _OP_DONE_LOST})
        await db.commit()
        if got is not None:
            return True, None
        row = (await db.execute(text("SELECT status, response FROM sync_ops WHERE op_id = :op"),
                                {"op": op_id})).first()
        return False, (tuple(row) if row else None)


async def _op_finish(op_id: str, status: int | None, body: str | None):
    """Сохранить ответ. Ошибка ДО записи данных → освободить op_id (повтор выполнится заново).
    Ошибка ПОСЛЕ записи → сохранить окончательный ответ, чтобы повтор не сделал действие второй раз."""
    from app.database import async_session
    async with async_session() as db:
        if status is not None and 200 <= status < 300:
            await db.execute(text("UPDATE sync_ops SET status = :s, response = :r WHERE op_id = :op"),
                             {"op": op_id, "s": status, "r": body})
        else:
            row = (await db.execute(text("SELECT status FROM sync_ops WHERE op_id = :op"), {"op": op_id})).first()
            if row and row[0] == _OP_COMMITTED:
                keep_4xx = status is not None and 400 <= status < 500
                await db.execute(text("UPDATE sync_ops SET status = :s, response = :r WHERE op_id = :op"),
                                 {"op": op_id, "s": status if keep_4xx else 409,
                                  "r": body if (keep_4xx and body) else _OP_DONE_LOST})
            else:
                await db.execute(text("DELETE FROM sync_ops WHERE op_id = :op AND status = :p"),
                                 {"op": op_id, "p": _OP_PENDING})
        await db.commit()


class IdempotencyMiddleware(BaseHTTPMiddleware):
    """Дедупликация офлайн-записей по заголовку X-Op-Id.

    Запрос сначала АТОМАРНО занимает op_id (INSERT … ON CONFLICT DO NOTHING), и только потом
    выполняется. Повтор того же op_id получает сохранённый ответ, а одновременный дубль
    (две вкладки / двойная отправка очереди) ждёт, пока оригинал закончит, и тоже получает его
    ответ — действие выполняется ровно один раз. Раньше проверка и запись были разнесены,
    и два одновременных запроса оба проходили проверку (задвоение заправки 28.10.2026).
    Отметка «данные записаны» ставится в транзакции обработчика (before_commit), поэтому сбой
    после записи не превращается в повторное выполнение."""

    async def dispatch(self, request, call_next):
        op_id = (request.headers.get("x-op-id") or "")[:64]
        if not op_id or request.method not in ("POST", "PUT", "DELETE", "PATCH"):
            return await call_next(request)

        try:
            claimed, prev = await _op_claim(op_id)
        except Exception:
            return await call_next(request)   # таблицы ещё нет / БД недоступна — выполняем как обычно

        waited = 0.0
        while not claimed:
            if prev is not None and prev[0] not in (_OP_PENDING, _OP_COMMITTED):
                return Response(content=prev[1] or "", status_code=prev[0], media_type="application/json")
            if waited >= _OP_WAIT_SEC:
                # оригинал всё ещё выполняется — пусть клиент повторит позже (5xx = временный сбой)
                return Response(content='{"detail": "Операция ещё выполняется — повторите позже"}',
                                status_code=503, media_type="application/json")
            await asyncio.sleep(0.25)
            waited += 0.25
            claimed, prev = await _op_claim(op_id)   # оригинал упал до записи и освободил op → выполним сами

        token = _current_op.set(op_id)
        try:
            resp = await call_next(request)
            body = b""
            async for chunk in resp.body_iterator:
                body += chunk
        except BaseException:
            _current_op.reset(token)
            try:
                await _op_finish(op_id, None, None)
            except Exception:
                pass
            raise
        _current_op.reset(token)

        try:
            await _op_finish(op_id, resp.status_code, body.decode("utf-8", "ignore"))
        except Exception:
            pass

        headers = dict(resp.headers)
        headers.pop("content-length", None)
        return Response(content=body, status_code=resp.status_code, headers=headers,
                        media_type=resp.media_type)


app.add_middleware(IdempotencyMiddleware)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["https://tp.fixpo.ru", "http://localhost:3000", "http://127.0.0.1:3000"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(auth.router)
app.include_router(orders.router)
app.include_router(clients.router)
app.include_router(services.router)
app.include_router(expenses.router)
app.include_router(monthly_costs.router)
app.include_router(advances.router)
app.include_router(debts.router)
app.include_router(dashboard.router)
app.include_router(search.router)
app.include_router(salary.router)
app.include_router(internal.router)
app.include_router(cartridges.router)
app.include_router(documents.router)
app.include_router(works.router)
app.include_router(org.router)
app.include_router(goods.router)
app.include_router(audit.router)
app.include_router(offline.router)
app.include_router(users.router)
app.include_router(org.app_info)


@app.websocket("/api/ws")
async def websocket_endpoint(ws: WebSocket):
    # Аутентификация: токен в query (?token=...). Без валидного JWT — отказ.
    token = ws.query_params.get("token", "")
    try:
        jwt.decode(token, SECRET_KEY, algorithms=[ALGORITHM])
    except jwt.InvalidTokenError:
        await ws.close(code=1008)  # policy violation
        return
    await manager.connect(ws)
    try:
        while True:
            await ws.receive_text()
    except WebSocketDisconnect:
        manager.disconnect(ws)


@app.get("/health")
async def health():
    return {"status": "ok"}
