"""The model gateway: one LiteLLM SDK process for every model call of this deployment.

It serves two planes on separate loopback ports. The data plane answers OpenAI's Chat, Responses and
Embeddings APIs for the models a lease allows; the control plane issues and revokes leases and lists a
connection's models. Only the runtime reaches the control plane, and the sandbox that runs an engine
reaches nothing but the data plane.

Client requests never choose the upstream: the model name must be in the lease, and its address, key,
timeout and retries come from the lease's entry. Anything a client sends under those names is dropped.
The model's output limit is enforced here too: a request without one gets it, a larger one is cut to it.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import signal
import socket
import sys
from typing import AsyncIterator

os.environ.setdefault("LITELLM_LOCAL_MODEL_COST_MAP", "true")

import litellm
import uvicorn
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse, Response, StreamingResponse
from starlette.routing import Route

from egress import Call, PreviewCaptured, install
from leases import LeaseStore, Model
from litellm.responses.main import _will_bridge_to_chat_completions
from litellm.types.utils import is_litellm_owned_kwarg

litellm.drop_params = True
litellm.suppress_debug_info = True
litellm.telemetry = False
install()

log = logging.getLogger("gateway")

REASONING_FIELDS = frozenset({"reasoning_effort", "reasoning", "thinking"})
LEASE_FIELDS = frozenset({
    "model", "api_key", "api_base", "base_url", "api_version", "api_type", "custom_llm_provider",
    "headers", "extra_headers", "timeout", "request_timeout", "max_retries", "num_retries", "dimensions",
})


class GatewayError(Exception):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.message = message


def error_body(error: BaseException) -> dict:
    status = getattr(error, "status_code", None)
    return {"error": {
        "message": str(error),
        "type": type(error).__name__,
        "code": getattr(error, "code", None) or (f"HTTP_{status}" if status else "GATEWAY_ERROR"),
    }}


def error_status(error: BaseException) -> int:
    status = getattr(error, "status_code", None)
    return status if isinstance(status, int) and 400 <= status < 600 else 502


def failure(error: BaseException) -> JSONResponse:
    log.warning("model call failed: %s", error)
    return JSONResponse(error_body(error), status_code=error_status(error))


def payload(value: object) -> str:
    return json.dumps(value.model_dump() if hasattr(value, "model_dump") else value)


def sse(data: str) -> bytes:
    return f"data: {data}\n\n".encode()


def authorized(request: Request) -> Model:
    """The lease's entry for the model this request names."""
    header = request.headers.get("authorization") or ""
    if not header.startswith("Bearer "):
        raise GatewayError(401, "A model lease token is required")
    lease = request.app.state.leases.by_token(header[len("Bearer "):])
    if lease is None:
        raise GatewayError(401, "Unknown or revoked model lease")
    return lease


def leased_model(lease, body: dict) -> Model:
    name = body.get("model")
    model = lease.models.get(name) if isinstance(name, str) else None
    if model is None:
        raise GatewayError(400, f"The lease does not include the model {name!r}")
    return model


# The request fields that bound one call's output, per API; the first is filled in when none is sent.
CHAT_OUTPUT_LIMITS = ("max_tokens", "max_completion_tokens")
RESPONSES_OUTPUT_LIMITS = ("max_output_tokens",)


def call_params(model: Model, body: dict, stream: bool, output_limits: tuple[str, ...]) -> dict:
    has_plan = "reasoning_plan" in model.model_info
    protected = LEASE_FIELDS | REASONING_FIELDS if has_plan else LEASE_FIELDS

    def forward_fields(fields: dict) -> dict:
        return {key: value for key, value in fields.items()
                if key not in protected and not is_litellm_owned_kwarg(key)}

    forwarded = forward_fields(body)
    extra = forwarded.get("extra_body")
    if extra is not None:
        if not isinstance(extra, dict):
            raise GatewayError(400, "extra_body must be a JSON object")
        forwarded["extra_body"] = forward_fields(extra)

    params = {key: value for key, value in model.litellm_params.items() if value is not None}
    params.update(forwarded)
    params["stream"] = stream
    limit = model.model_info.get("max_output_tokens")
    if isinstance(limit, int):
        sent = [key for key in output_limits if params.get(key) is not None]
        for key in sent:
            requested = params[key]
            params[key] = min(requested, limit) if isinstance(requested, int) else limit
        if not sent:
            params[output_limits[0]] = limit
    return params


def embedding_params(model: Model, body: dict) -> dict:
    params = {key: value for key, value in model.litellm_params.items() if value is not None}
    prefix, _, upstream = str(params["model"]).partition("/")
    # LiteLLM routes these providers' embedding endpoints through the OpenAI-compatible handler.
    if prefix in ("custom_openai", "bigmodel"):
        params["model"] = f"openai/{upstream}"
        if prefix == "bigmodel":
            params.setdefault("api_base", "https://open.bigmodel.cn/api/paas/v4")
    params["input"] = body.get("input")
    if model.model_info.get("dimensions") is not None and model.model_info.get("send_dimensions", True):
        params["dimensions"] = model.model_info["dimensions"]
        # LiteLLM's OpenAI path drops dimensions for arbitrary model IDs unless explicitly allowed.
        if prefix in ("openai", "custom_openai", "bigmodel"):
            params["allowed_openai_params"] = ["dimensions"]
    return params


async def first_chunk(iterator: AsyncIterator) -> object | None:
    try:
        return await iterator.__anext__()
    except StopAsyncIteration:
        return None


def event_frame(event: dict) -> bytes:
    name = getattr(event.get("type"), "value", event.get("type"))
    return f"event: {name}\n".encode() + sse(json.dumps(event))


async def close(iterator: object) -> None:
    closer = getattr(iterator, "aclose", None)
    if closer is not None:
        await closer()


def prepare(model: Model, body: dict, api: str) -> tuple[dict, Call]:
    is_chat = api == "chat"
    downstream_stream = bool(body.get("stream"))
    info = model.model_info
    upstream_stream = downstream_stream and info.get("response_mode", "stream") != "complete"
    params = call_params(
        model, body, upstream_stream,
        CHAT_OUTPUT_LIMITS if is_chat else RESPONSES_OUTPUT_LIMITS,
    )
    plan = None
    if "reasoning_plan" in info:
        _, provider, _, api_base = litellm.get_llm_provider(model=params["model"], api_base=params.get("api_base"))
        endpoint = (
            {"anthropic": "anthropic-messages", "gemini": "google-generate-content"}
            .get(provider, "openai-chat-completions")
        )
        if not is_chat and not _will_bridge_to_chat_completions(
            params["model"], provider, False, info, api_base,
        ):
            endpoint = "openai-responses"
        plan = info["reasoning_plan"][endpoint]
        if "error" in plan:
            log.info("%s: selected %s, sending no request", endpoint, plan["selected"])
            raise GatewayError(400, plan["error"])
        if plan["kind"] != "omit" and plan["selected"] != plan["actual"]:
            log.info("%s: selected %s, sending %s", endpoint, plan["selected"], plan["actual"])
        if plan["kind"] == "standard":
            if is_chat:
                params["reasoning_effort"] = plan["actual"]
            else:
                params["reasoning"] = {"effort": plan["actual"]}
            if "levels" in plan:
                params["model_info"] = {"reasoning_effort_levels": plan["levels"]}
    wire = plan if plan and plan["kind"] == "wire" else None
    call = Call(
        wire, info.get("additional_request_parameters"),
        selected=plan.get("selected", "default") if plan else None,
        actual=plan.get("actual") if plan else None,
    )
    call.tag_headers(params)
    return params, call


def chat_terminal_chunks(response: dict):
    base = {key: value for key, value in response.items() if key not in {"object", "choices", "usage"}}
    first, ending = [], []
    for choice in response.get("choices", []):
        delta = {key: value for key, value in choice.items() if key not in {"message", "finish_reason"}}
        delta["delta"] = choice.get("message") or {}
        delta["finish_reason"] = None
        first.append(delta)
        ending.append({"index": choice.get("index", 0), "delta": {}, "finish_reason": choice.get("finish_reason")})
    yield {**base, "object": "chat.completion.chunk", "choices": first}
    yield {**base, "object": "chat.completion.chunk", "choices": ending}
    if response.get("usage") is not None:
        yield {**base, "object": "chat.completion.chunk", "choices": [], "usage": response["usage"]}


def responses_terminal_events(response: dict):
    created = {**response, "status": "in_progress", "output": []}
    yield {"type": "response.created", "response": created}
    for output_index, item in enumerate(response.get("output", [])):
        added = dict(item)
        if "status" in added:
            added["status"] = "in_progress"
        yield {"type": "response.output_item.added", "output_index": output_index, "item": added}
        if item.get("type") == "message":
            for content_index, part in enumerate(item.get("content", [])):
                if part.get("type") == "output_text":
                    yield {
                        "type": "response.output_text.delta", "output_index": output_index,
                        "content_index": content_index, "item_id": item.get("id"), "delta": part.get("text", ""),
                    }
        yield {"type": "response.output_item.done", "output_index": output_index, "item": item}
    yield {"type": "response.completed", "response": response}


def terminal_stream(result: object, is_chat: bool) -> StreamingResponse:
    response = result.model_dump()

    async def frames() -> AsyncIterator[bytes]:
        if is_chat:
            for chunk in chat_terminal_chunks(response):
                yield sse(json.dumps(chunk))
            yield sse("[DONE]")
        else:
            for event in responses_terminal_events(response):
                yield event_frame(event)

    return StreamingResponse(frames(), media_type="text/event-stream")


async def complete(request: Request, api: str) -> Response:
    body = await request.json()
    model = leased_model(authorized(request), body)
    params, call = prepare(model, body, api)
    is_chat = api == "chat"
    invoke = litellm.acompletion if is_chat else litellm.aresponses
    downstream_stream = bool(body.get("stream"))
    try:
        with call.active():
            result = await invoke(**params)
            if not downstream_stream:
                call.check()
                return JSONResponse(result.model_dump())
            if not params["stream"]:
                call.check()
                return terminal_stream(result, is_chat)
            try:  # Close lazy provider streams that fail before opening the response.
                first = await first_chunk(result)
                call.check()
            except BaseException:
                await close(result)
                raise
    except Exception as error:  # noqa: BLE001 - before the first frame a status is still possible
        return failure(error)

    frame = (lambda chunk: sse(payload(chunk))) if is_chat else (lambda chunk: event_frame(chunk.model_dump()))

    async def frames() -> AsyncIterator[bytes]:
        chunk = first
        try:
            while chunk is not None:
                yield frame(chunk)
                with call.active():
                    chunk = await first_chunk(result)
        except Exception as error:  # noqa: BLE001 - the stream has started; report inside it
            log.warning("%s stream broke: %s", api, error)
            yield sse(payload(error_body(error))) if is_chat else event_frame({"type": "error", **error_body(error)})
        finally:
            with call.active():
                await close(result)
        if is_chat:
            yield sse("[DONE]")

    return StreamingResponse(frames(), media_type="text/event-stream")


async def chat(request: Request) -> Response:
    return await complete(request, "chat")


async def responses(request: Request) -> Response:
    return await complete(request, "responses")


async def embeddings(request: Request) -> Response:
    body = await request.json()
    model = leased_model(authorized(request), body)
    call = Call(None, model.model_info.get("additional_request_parameters"))
    params = embedding_params(model, body)
    call.tag_headers(params)
    try:
        with call.active():
            response = await litellm.aembedding(**params)
            call.check()
    except Exception as error:  # noqa: BLE001
        return failure(error)
    return JSONResponse(response.model_dump())


async def preview(request: Request) -> Response:
    body = await request.json()
    model = Model(**body["entry"])
    api = body["api"]
    example = "Preview"
    if api == "embeddings":
        params = embedding_params(model, {"input": [example]})
        call = Call(None, model.model_info.get("additional_request_parameters"))
        invoke = litellm.aembedding
    else:
        sample = {"messages": [{"role": "user", "content": example}]} if api == "chat" else {"input": example}
        params, call = prepare(model, sample, api)
        invoke = litellm.acompletion if api == "chat" else litellm.aresponses
    params.pop("extra_headers", None)
    params.update(api_key="preview-key", max_retries=0)
    call.preview = True
    call.tag_headers(params)
    try:
        with call.active():
            await invoke(**params)
            call.check()
    except PreviewCaptured:
        return JSONResponse(call.projection)
    except Exception as error:
        raise GatewayError(502, "The model request could not be encoded for preview") from error


async def issue_lease(request: Request) -> Response:
    body = await request.json()
    models = {name: Model(**entry) for name, entry in body["models"].items()}
    lease = request.app.state.leases.issue(models)
    return JSONResponse({"id": lease.id, "token": lease.token})


async def replace_lease(request: Request) -> Response:
    body = await request.json()
    models = {name: Model(**entry) for name, entry in body["models"].items()}
    try:
        request.app.state.leases.replace(request.path_params["id"], models)
    except KeyError:
        raise GatewayError(404, "Unknown or revoked model lease")
    return Response(status_code=204)


async def revoke_lease(request: Request) -> Response:
    request.app.state.leases.revoke(request.path_params["id"])
    return Response(status_code=204)


async def discover(request: Request) -> Response:
    body = await request.json()
    connection = body["connection"]
    provider = connection["provider"]
    # All model calls are async; listing models is the only sync call and runs in to_thread without patches.
    names = await asyncio.to_thread(
        litellm.get_valid_models,
        custom_llm_provider="openai" if provider == "custom_openai" else provider,
        api_base=connection.get("apiBase"),
        api_key=connection["apiKey"],
        check_provider_endpoint=True,
    )
    if names is None:
        raise GatewayError(502, "The provider returned no model list")
    return JSONResponse({"models": [{"id": name} for name in names]})


def refuse(request: Request, error: Exception) -> JSONResponse:
    return JSONResponse(error_body(error), status_code=error.status)


def app(routes: list, store: LeaseStore) -> Starlette:
    application = Starlette(routes=routes, exception_handlers={GatewayError: refuse})
    application.state.leases = store
    return application


DATA = [
    Route("/v1/chat/completions", chat, methods=["POST"]),
    Route("/v1/responses", responses, methods=["POST"]),
    Route("/v1/embeddings", embeddings, methods=["POST"]),
]
CONTROL = [
    Route("/leases", issue_lease, methods=["POST"]),
    Route("/leases/{id}", replace_lease, methods=["PUT"]),
    Route("/leases/{id}", revoke_lease, methods=["DELETE"]),
    Route("/discover", discover, methods=["POST"]),
    Route("/preview", preview, methods=["POST"]),
]


def listening() -> socket.socket:
    handle = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    handle.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    handle.bind(("127.0.0.1", 0))
    handle.listen(2048)
    return handle


async def serve(routes: list, store: LeaseStore, handle: socket.socket) -> uvicorn.Server:
    server = uvicorn.Server(uvicorn.Config(app(routes, store), log_config=None, lifespan="off"))
    asyncio.get_running_loop().create_task(server.serve(sockets=[handle]))
    while not server.started:
        await asyncio.sleep(0.01)
    return server


async def main() -> None:
    logging.basicConfig(stream=sys.stderr, level=logging.INFO, format="gateway %(levelname)s %(message)s")
    store = LeaseStore()
    control, data = listening(), listening()
    servers = [
        await serve(CONTROL, store, control),
        await serve(DATA, store, data),
    ]
    print(json.dumps({"control": control.getsockname()[1], "data": data.getsockname()[1]}), flush=True)
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for received in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(received, stop.set)
    await stop.wait()
    for server in servers:
        await server.shutdown()


if __name__ == "__main__":
    asyncio.run(main())
