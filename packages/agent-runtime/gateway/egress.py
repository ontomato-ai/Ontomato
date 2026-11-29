"""Encode final model JSON at the gateway's HTTP egress.

The only private egress hook is httpx.AsyncClient._send_single_request.
requirements-py310.txt pins LiteLLM 1.110.2 and httpx 0.28.1. Calls outside
httpx can only be detected by Call.check() after the call. Gateway model calls
are async. The synchronous model-list lookup runs in to_thread without a patch.
"""

from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
import json
from copy import deepcopy
from secrets import token_hex

import httpx
from litellm.constants import (
    DEFAULT_REASONING_EFFORT_MINIMAL_THINKING_BUDGET,
    DEFAULT_REASONING_EFFORT_LOW_THINKING_BUDGET,
    DEFAULT_REASONING_EFFORT_MEDIUM_THINKING_BUDGET,
    DEFAULT_REASONING_EFFORT_HIGH_THINKING_BUDGET,
    DEFAULT_REASONING_EFFORT_XHIGH_THINKING_BUDGET,
    DEFAULT_REASONING_EFFORT_MAX_THINKING_BUDGET,
)

TICKET_HEADER = "x-ontomato-gateway-egress-ticket"

BUDGETS = dict(
    minimal=DEFAULT_REASONING_EFFORT_MINIMAL_THINKING_BUDGET,
    low=DEFAULT_REASONING_EFFORT_LOW_THINKING_BUDGET,
    medium=DEFAULT_REASONING_EFFORT_MEDIUM_THINKING_BUDGET,
    high=DEFAULT_REASONING_EFFORT_HIGH_THINKING_BUDGET,
    xhigh=DEFAULT_REASONING_EFFORT_XHIGH_THINKING_BUDGET,
    max=DEFAULT_REASONING_EFFORT_MAX_THINKING_BUDGET,
)


def merge(body: dict, patch: dict) -> dict:
    for key, value in patch.items():
        if value is None:
            body.pop(key, None)
        elif isinstance(value, dict):
            current = body.get(key)
            body[key] = merge(current if isinstance(current, dict) else {}, value)
        else:
            body[key] = value
    return body


def wire_patch(plan: dict, body: dict) -> dict:
    mode = plan["mode"]
    effort = plan["actual"]
    budget = None
    if "budget" in mode:
        limits = mode["budget"]
        minimum = limits.get("min")
        maximum = limits.get("max")
        if limits.get("clampToMaxTokens") and "max_tokens" in body:
            max_budget = body["max_tokens"] - 1
            maximum = max_budget if maximum is None else min(maximum, max_budget)
        budget = BUDGETS.get(effort)
        missing = limits["missing"]
        if budget is None and missing["type"] == "fallback":
            budget = missing["value"]
        if budget is not None:
            if minimum is not None:
                budget = max(budget, minimum)
            if maximum is not None:
                budget = min(budget, maximum)
            if minimum is not None and budget < minimum:
                if missing["type"] == "fallback":
                    raise ValueError("The requested output limit leaves no room for the model's minimum thinking budget")
                budget = None
        if budget is None and missing["type"] == "omit-mode":
            return {}
    result = {}
    for operation in mode["operations"]:
        path = operation["target"].split(".")
        value = operation["value"]
        source = value["source"]
        if source == "assistant-summary" or (source == "budget" and budget is None):
            continue
        leaf = {
            "literal": value.get("value"),
            "effort": mode.get("effortMap", {}).get(effort, effort),
            "budget": budget,
        }[source]
        parent = result
        for segment in path[:-1]:
            parent = parent.setdefault(segment, {})
        parent[path[-1]] = leaf
    return result


class MissingEgress(RuntimeError):
    pass


class PreviewCaptured(BaseException):
    """Unwind the provider call before any transport sees the preview."""


@dataclass
class Call:
    wire: dict | None
    additional: dict | None
    preview: bool = False
    sent: bool = False
    projection: dict | None = None
    selected: str | None = None
    actual: str | None = None
    ticket: str = field(default_factory=lambda: token_hex(16), init=False, repr=False)

    def tag_headers(self, params: dict) -> None:
        headers = {name: value for name, value in params.get("extra_headers", {}).items()
                   if name.lower() != TICKET_HEADER}
        params["extra_headers"] = {**headers, TICKET_HEADER: self.ticket}

    @property
    def needs_egress(self) -> bool:
        return bool(self.wire or self.additional or self.preview)

    def check(self) -> None:
        if self.needs_egress and not self.sent:
            raise MissingEgress("The model call bypassed the gateway's JSON egress")

    @contextmanager
    def active(self):
        token = current_call.set(self)
        try:
            yield
        finally:
            current_call.reset(token)


current_call: ContextVar[Call | None] = ContextVar("model_egress_call", default=None)

REASONING_FIELDS = frozenset({"reasoning_effort", "reasoning", "thinking", "output_config", "generationConfig"})


async def encode_request(request: httpx.Request, call: Call) -> httpx.Request:
    body = json.loads(await request.aread())
    wire = wire_patch(call.wire, body) if call.wire else {}
    if call.preview:
        keys = REASONING_FIELDS | wire.keys() | (call.additional or {}).keys()
        before = deepcopy({key: body[key] for key in keys if key in body})
    merge(body, wire)
    merge(body, call.additional or {})
    call.sent = True
    if call.preview:
        call.projection = {
            "selected": call.selected,
            "actual": call.actual,
            "before": before,
            "after": {key: body[key] for key in keys if key in body},
            "max_tokens": body.get("max_tokens"),
        }
        raise PreviewCaptured
    headers = request.headers.copy()
    del headers["content-length"]
    return httpx.Request(
        request.method, request.url, headers=headers, extensions=request.extensions,
        content=json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode(),
    )


# Keep the original clients, mounts, request lifecycle and close methods. Install
# on the final single-send so redirects and retries retain the same transport.
_original_send = httpx.AsyncClient._send_single_request


async def send(client: httpx.AsyncClient, request: httpx.Request) -> httpx.Response:
    call = current_call.get()
    ticket = request.headers.get(TICKET_HEADER)
    if ticket is not None and (call is None or ticket != call.ticket):
        raise MissingEgress("The model request carried a ticket outside its issuing call")
    if call is not None and call.needs_egress and request.method == "POST":
        if ticket is None:
            raise MissingEgress("The model POST bypassed the gateway's JSON egress ticket")
        request = await encode_request(request, call)
    if ticket is not None:
        del request.headers[TICKET_HEADER]
    return await _original_send(client, request)


def install() -> None:
    httpx.AsyncClient._send_single_request = send
