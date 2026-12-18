"""Compiled WASM integration checks with LNbits, isolated SQLite and FakeWallet."""

import asyncio
import os
import sys
from datetime import UTC, datetime, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from uuid import uuid4

EXT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(EXT.parents[2]))
TEMP = TemporaryDirectory(prefix="lnbits-invoices-runtime-")
os.environ.update(
    DEBUG="false",
    LNBITS_DATA_FOLDER=TEMP.name,
    LNBITS_DATABASE_URL="",
    LNBITS_BACKEND_WALLET_CLASS="FakeWallet",
    LNBITS_WASM_EXTENSIONS_PATH=str(EXT.parent),
    LNBITS_EXTENSIONS_DEACTIVATE_ALL="false",
    LNBITS_EXTENSIONS_DEFAULT_INSTALL="[]",
)

from bolt11 import decode
from fastapi import FastAPI

from lnbits.core.crud.extensions import (
    create_installed_extension,
    update_installed_extension,
)
from lnbits.core.crud.payments import get_standalone_payment
from lnbits.core.crud.wallets import create_wallet
from lnbits.core.helpers import migrate_databases, migrate_extension_database
from lnbits.core.models.extensions import InstallableExtension
from lnbits.core.services.payments import update_pending_payment
from lnbits.core.wasm_ext.routes.register import register_wasm_extension
from lnbits.core.wasm_ext.wasm.events import dispatch_wasm_invoice_paid
from lnbits.core.wasm_ext.wasm.invoke import invoke_wasm_extension_export
from lnbits.core.wasm_ext.wasm.loader import load_wasm_extension
from lnbits.helpers import sha256s
from lnbits.wallets import get_funding_source, set_funding_source
from lnbits.wallets.fake import FakeWallet


async def main():
    set_funding_source("FakeWallet")
    fake = get_funding_source()
    assert isinstance(fake, FakeWallet)
    await migrate_databases()
    ext = load_wasm_extension(EXT.name)
    installed = InstallableExtension(
        id=ext.id,
        name=ext.name,
        version=ext.version,
        active=True,
        permissions=ext.config.permissions,
    )
    await create_installed_extension(installed)
    await migrate_extension_database(installed)
    wallet = await create_wallet(user_id=uuid4().hex)
    await register_wasm_extension(FastAPI(), ext.id)

    async def call(name, data=None, owner=wallet.user, public=False):
        # Exercise the actual invocation lock shared by owner routes and events.
        return await invoke_wasm_extension_export(
            ext.id,
            name,
            data or {},
            user=None if public else SimpleNamespace(id=owner),
            context="event" if public else "user",
            owner_id=sha256s(owner) if public else None,
        )

    def value(response):
        if not response["ok"]:
            raise RuntimeError(response)
        return response["data"]

    async def settle(invoice):
        p = await get_standalone_payment(invoice["payment_hash"], incoming=True)
        assert p and p.pending and p.wallet_id == wallet.id
        assert p.extension_context.source_id == invoice["attempt"]
        assert (await fake.pay_invoice(p.bolt11, 0)).ok
        # No listener runs here. Leave the event undelivered until explicitly replayed.
        p = await update_pending_payment(p)
        assert p.success
        return p

    data = {
        "wallet": wallet.id,
        "currency": "sats",
        "status": "open",
        "company_name": "Company",
        "items": [{"description": "Item", "amount": 21, "quantity": 2}],
    }
    source = value(await call("create-source", data))
    key = {"id": source["id"]}
    assert value(await call("list-sources"))["total"] == 1
    bob = uuid4().hex
    assert value(await call("list-sources", owner=bob))["total"] == 0
    assert not (await call("delete-source", key, owner=bob))["ok"]
    assert "wallet" not in value(await call("get-public", key, public=True))

    async def pay(amount):
        return await call("create-payment", {**key, "famount": amount}, public=True)

    # Two individually valid, overlapping attempts. Only one may reach FakeWallet.
    attempts = await asyncio.gather(pay(25), pay(25))
    assert sum(a["ok"] for a in attempts) == 1, attempts
    assert len(fake.payment_secrets) == 1
    first = value(next(a for a in attempts if a["ok"]))
    assert decode(first["payment_request"]).expiry == 300
    status = {"attempt": first["attempt"]}
    assert not value(await call("payment-status", status, public=True))["paid"]
    assert value(await call("get-public", key, public=True))["available"] == 17
    reduced = {
        **data,
        **key,
        "items": [{"description": "Item", "amount": 24, "quantity": 1}],
    }
    assert not (await call("update-source", reduced))["ok"]

    payment = await settle(first)
    assert value(await call("payment-status", status, public=True))["paid"]
    await asyncio.gather(
        dispatch_wasm_invoice_paid(payment), dispatch_wasm_invoice_paid(payment)
    )
    assert value(await call("list-records"))["total"] == 1
    second = value(await pay(17))
    assert not (await pay(1))["ok"]
    final = await settle(second)
    # A new attempt and the public read race to reconcile the second settlement.
    refused, page = await asyncio.gather(pay(1), call("get-public", key, public=True))
    assert not refused["ok"]
    assert value(page)["status"] == "paid"
    assert value(page)["payments"] == 42
    await dispatch_wasm_invoice_paid(final)
    assert value(await call("list-records"))["total"] == 2

    # Verify an ordinary paid event is sufficient without polling.
    other = value(await call("create-source", data))
    key = {"id": other["id"]}
    third = value(await pay(42))
    await dispatch_wasm_invoice_paid(await settle(third))
    assert value(await call("list-records"))["total"] == 3

    # Price a partial payment using a deterministic fiat quote. The amount
    # credited to the invoice stays in minor units even if the quote changes.
    fiat = value(await call("create-source", {**data, "currency": "USD"}))
    key = {"id": fiat["id"]}
    quote = AsyncMock(return_value=1234)
    with patch("lnbits.core.wasm_ext.api.utils.fiat_amount_as_satoshis", quote):
        fourth = value(await pay(155))
    quote.assert_awaited_once_with(1.55, "USD")
    assert fourth["sats"] == 1234
    await settle(fourth)
    assert value(await call("get-public", key, public=True))["payments"] == 155

    # A clock change alone must not release the reserved amount. Simulate
    # core marking the outstanding invoice failed after the BOLT11 expires.
    expired = value(await call("create-source", data))
    key = {"id": expired["id"]}
    last = value(await pay(42))
    payment = await get_standalone_payment(last["payment_hash"], incoming=True)
    clock = SimpleNamespace(time=lambda: last["expires_at"] + 1)
    with patch("lnbits.core.wasm_ext.api.host.time", clock):
        assert not (await pay(1))["ok"]
        payment.expiry = datetime.now(UTC) - timedelta(seconds=1)
        assert (await update_pending_payment(payment)).failed
        assert value(await call("get-public", key, public=True))["available"] == 42
    value(await pay(42))

    installed.permissions = []
    await update_installed_extension(installed)
    try:
        assert not (await call("list-sources"))["ok"]
    except PermissionError:
        pass
    await fake.cleanup()
    print(
        "Compiled component, SQLite, permissions, isolation, concurrent partial "
        "payments, FakeWallet settlement, fiat, expiry, missed events and replay OK"
    )


try:
    # Disable all external exchange-rate lookups for the wallet accounting currency.
    with patch(
        "lnbits.core.services.payments.satoshis_amount_as_fiat",
        AsyncMock(return_value=1),
    ):
        asyncio.run(main())
finally:
    TEMP.cleanup()
