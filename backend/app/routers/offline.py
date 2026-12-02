"""Офлайн-справочник: всё, что нужно ЦРМ, чтобы искать и заводить без интернета.

Фронт скачивает его при связи (раз в несколько минут и после синхронизации), Service Worker
кладёт ответ в кэш `tp-api`. Без связи поиск картриджа по штрих-коду, поиск клиента, каталог
товаров, подсказка цены и «пустые» карточки строятся на устройстве из этого снимка.

Формат компактный (массивы вместо объектов) — 5 тыс. картриджей не должны весить мегабайты.
"""
from datetime import datetime

from fastapi import APIRouter, Depends
from sqlalchemy import select, func, desc
from sqlalchemy.ext.asyncio import AsyncSession

from app.database import get_db
from app.auth import get_current_user, User
from app.models import (Cartridge, CartridgeRefill, CartridgeModel, CartridgePrice, Client, Good)

router = APIRouter(prefix="/api/offline", tags=["offline"])

_eff = func.coalesce(CartridgeRefill.last_date, CartridgeRefill.work_date, CartridgeRefill.first_date)


def _d(v):
    return v.date().isoformat() if isinstance(v, datetime) else (v.isoformat() if v else None)


def _f(v):
    return float(v) if v is not None else None


@router.get("/snapshot")
async def offline_snapshot(db: AsyncSession = Depends(get_db), user: User = Depends(get_current_user)):
    # справочники форм (модели, мастера, типы операций, виды работ) — те же ответы, что у /refs,
    # чтобы формы заправки и работ не были пустыми, даже если раздел ни разу не открывали при связи
    from app.routers.cartridges import cartridge_refs
    from app.routers.works import work_refs
    cart_refs = await cartridge_refs(db=db, _user=user)
    work_refs_ = await work_refs(db=db, _user=user)
    clients = (await db.execute(
        select(Client.id, Client.name, Client.client_type, Client.full_name, Client.inn, Client.kpp, Client.address)
        .order_by(Client.name))).all()

    models = (await db.execute(select(CartridgeModel.id, CartridgeModel.name).order_by(CartridgeModel.name))).all()

    agg = (await db.execute(
        select(Cartridge.id, Cartridge.barcode, Cartridge.client_id, Cartridge.model_id,
               Cartridge.is_eternal, Cartridge.is_china, Cartridge.remark,
               func.count(CartridgeRefill.id).label("cnt"), func.max(_eff).label("last"),
               func.count(CartridgeRefill.id).filter(CartridgeRefill.is_billed == False).label("unbilled"))
        .select_from(Cartridge)
        .join(CartridgeRefill, CartridgeRefill.cartridge_id == Cartridge.id, isouter=True)
        .group_by(Cartridge.id))).all()

    # цена последней оценённой заправки каждого картриджа (как last_price в карточке клиента)
    last_price = dict((await db.execute(
        select(CartridgeRefill.cartridge_id, CartridgeRefill.price)
        .where(CartridgeRefill.price.isnot(None))
        .distinct(CartridgeRefill.cartridge_id)
        .order_by(CartridgeRefill.cartridge_id, desc(_eff), desc(CartridgeRefill.id)))).all())

    # подсказка цены = ручная (прайс) → последняя по истории; клиент повторяет логику _effective_price
    overrides = (await db.execute(
        select(CartridgePrice.model_id, CartridgePrice.spec_type_id, CartridgePrice.price))).all()
    history = (await db.execute(
        select(Cartridge.model_id, CartridgeRefill.spec_type_id, CartridgeRefill.price)
        .join(Cartridge, Cartridge.id == CartridgeRefill.cartridge_id)
        .where(CartridgeRefill.price.isnot(None), Cartridge.model_id.isnot(None),
               CartridgeRefill.spec_type_id.isnot(None))
        .distinct(Cartridge.model_id, CartridgeRefill.spec_type_id)
        .order_by(Cartridge.model_id, CartridgeRefill.spec_type_id, desc(_eff), desc(CartridgeRefill.id)))).all()

    goods = (await db.execute(
        select(Good.id, Good.code, Good.name, Good.category, Good.unit, Good.last_price)
        .where(Good.is_active == True).order_by(Good.name))).all()

    return {
        "v": 1,
        "generated_at": datetime.now().isoformat(timespec="seconds"),
        "cart_refs": cart_refs,
        "work_refs": work_refs_,
        # [id, name, client_type, full_name, inn, kpp, address]
        "clients": [[c.id, c.name, c.client_type, c.full_name, c.inn, c.kpp, c.address] for c in clients],
        # [id, name]
        "models": [[m.id, m.name] for m in models],
        # [id, barcode, client_id, model_id, is_eternal, is_china, remark, count, last_date, unbilled, last_price]
        "cartridges": [[r.id, r.barcode, r.client_id, r.model_id, bool(r.is_eternal), bool(r.is_china), r.remark,
                        int(r.cnt or 0), _d(r.last), int(r.unbilled or 0), _f(last_price.get(r.id))] for r in agg],
        # [model_id, spec_type_id, price]
        "price_manual": [[o.model_id, o.spec_type_id, _f(o.price)] for o in overrides],
        "price_history": [[h.model_id, h.spec_type_id, _f(h.price)] for h in history],
        # [id, code, name, category, unit, last_price]
        "goods": [[g.id, g.code, g.name, g.category, g.unit, _f(g.last_price)] for g in goods],
    }
