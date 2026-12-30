"""Sends LiteLLM's traces with only the fields listed here. LiteLLM loads this file from beside its config.

Errors can quote prompts, and spans name the Clerk user, the key and the client's address. Everyone who can sign in to
SigNoz can read every trace, so a field that is not listed stays in the gateway.
"""

from litellm.integrations.custom_logger import CustomLogger
from litellm.integrations.otel.plumbing.providers import parse_headers, register_exporter_factory
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.sdk.trace import Event, ReadableSpan
from opentelemetry.trace import Link, Status

# The OTEL_EXPORTER value that selects this exporter.
KIND = "redacted_otlp"

KEPT_ATTRIBUTES = frozenset(
    {
        "db.collection.name",
        "db.operation.name",
        "db.system.name",
        "error.type",
        "gen_ai.operation.name",
        "gen_ai.provider.name",
        "gen_ai.request.max_tokens",
        "gen_ai.request.model",
        "gen_ai.response.finish_reasons",
        "gen_ai.response.model",
        "gen_ai.response.time_to_first_chunk",
        "gen_ai.usage.cache_creation.input_tokens",
        "gen_ai.usage.cache_read.input_tokens",
        "gen_ai.usage.input_tokens",
        "gen_ai.usage.output_tokens",
        "http.method",
        "http.request.method",
        "http.response.status_code",
        "http.route",
        "http.status_code",
        # The x-litellm-call-id a client gets with an error, which the gate logs too.
        "litellm.call_id",
        "litellm.call_type",
        "litellm.cost.input",
        "litellm.cost.output",
        "litellm.cost.total",
        "litellm.provider.error.code",
        "litellm.provider.model",
        "litellm.request.route",
        "litellm.request.streaming",
        "litellm.request.tools.declared",
        "litellm.service.call_type",
        "litellm.service.name",
        "litellm.service.target",
        "server.address",
    }
)
KEPT_EVENT_ATTRIBUTES = frozenset({"exception.type"})


def _kept(attributes, allowed):
    return {key: value for key, value in (attributes or {}).items() if key in allowed}


def redact(span):
    return ReadableSpan(
        name=span.name.split("?", 1)[0],
        context=span.context,
        parent=span.parent,
        resource=span.resource,
        attributes=_kept(span.attributes, KEPT_ATTRIBUTES),
        events=[Event(e.name, _kept(e.attributes, KEPT_EVENT_ATTRIBUTES), e.timestamp) for e in span.events],
        links=[Link(link.context) for link in span.links],
        kind=span.kind,
        status=Status(span.status.status_code),
        start_time=span.start_time,
        end_time=span.end_time,
        instrumentation_scope=span.instrumentation_scope,
    )


class RedactingExporter(OTLPSpanExporter):
    def export(self, spans):
        return super().export([redact(span) for span in spans])


def _exporter(spec):
    return RedactingExporter(endpoint=f"{spec.endpoint.rstrip('/')}/v1/traces", headers=parse_headers(spec.headers))


register_exporter_factory(KIND, _exporter)

# LiteLLM imports this file to load a callback, so it needs one to name. This one does nothing.
loaded = CustomLogger()
