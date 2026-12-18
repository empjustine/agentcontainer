"""The first OTel slice for llm-local-inference's Python tools.

WHY opt-in by environment: the unit's normal path runs PEP 723 self-contained
scripts with no telemetry dependency required when OTEL_EXPORTER_OTLP_ENDPOINT
is unset. When the supervisor (otel-flightrecorder) or a collector sets it, the
official OTel Python SDK exports traces and logs over OTLP/gRPC, including a
unix:// target; lib/log.py stays the d151 JSONL stream and the same record is
also emitted as an OTel log record with active trace context.
"""

import contextlib
import os

_state = None


def init_otel(service_name: str = "llm-local-inference") -> bool:
    """Install OTLP trace/log providers and return whether OTel is active."""
    global _state
    if not os.environ.get("OTEL_EXPORTER_OTLP_ENDPOINT"):
        return False
    if _state is not None:
        return True

    from opentelemetry import logs, trace
    from opentelemetry.exporter.otlp.proto.grpc.log_exporter import OTLPLogExporter
    from opentelemetry.exporter.otlp.proto.grpc.trace_exporter import OTLPSpanExporter
    from opentelemetry.sdk.logs import LoggerProvider
    from opentelemetry.sdk.logs.export import BatchLogRecordProcessor
    from opentelemetry.sdk.resources import Resource
    from opentelemetry.sdk.trace import TracerProvider
    from opentelemetry.sdk.trace.export import BatchSpanProcessor

    resource = Resource.create({"service.name": service_name})
    tracer_provider = TracerProvider(resource=resource)
    tracer_provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter()))
    trace.set_tracer_provider(tracer_provider)

    logger_provider = LoggerProvider(resource=resource)
    logger_provider.add_log_record_processor(BatchLogRecordProcessor(OTLPLogExporter()))
    logs.set_logger_provider(logger_provider)

    _state = (tracer_provider, logger_provider, trace.get_tracer(service_name))
    return True


@contextlib.contextmanager
def span(name: str, **attributes):
    """Run a block in an active span; failures set ERROR and record exception."""
    if _state is None:
        yield None
        return
    from opentelemetry.trace import Status, StatusCode

    with _state[2].start_as_current_span(name, attributes=attributes or None) as current:
        try:
            yield current
        except BaseException as exc:
            current.record_exception(exc)
            current.set_status(Status(StatusCode.ERROR, str(exc)))
            raise
        else:
            current.set_status(Status(StatusCode.OK))


def install_log_bridge() -> None:
    """Bridge lib/log.py's emit into OTel logs with the active trace context."""
    if _state is None:
        return
    import log as log_module
    from opentelemetry import context, logs, trace
    from opentelemetry.logs import LogRecord, SeverityNumber

    logger = logs.get_logger_provider().get_logger("llm-local-inference")

    def _context_fields():
        sc = trace.get_current_span().get_span_context()
        if not sc.is_valid:
            return {}
        return {
            "trace_id": format(sc.trace_id, "032x"),
            "span_id": format(sc.span_id, "016x"),
        }

    def _emit(level: str, msg: str, fields: dict, severity_number: int) -> None:
        attributes = {
            k: v if isinstance(v, (str, int, float, bool)) else str(v)
            for k, v in fields.items()
        }
        logger.emit(
            LogRecord(
                severity_number=SeverityNumber(severity_number),
                severity_text=level.upper(),
                body=msg,
                attributes=attributes,
                context=context.get_current(),
            )
        )

    log_module.set_otel_context(_context_fields)
    log_module.set_otel_emitter(_emit)


def shutdown_otel() -> None:
    """Flush both providers; a clean run emits its batch before exit."""
    global _state
    if _state is None:
        return
    current = _state
    _state = None
    current[0].shutdown()
    current[1].shutdown()
