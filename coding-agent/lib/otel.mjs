/**
 * @fileoverview otel.mjs — the first OTel slice for coding-agent's node tools.
 *
 * WHY dynamic imports: the unit's normal run path must stay usable from a
 * copied-out folder with no node_modules (docs/d113, d244). When
 * OTEL_EXPORTER_OTLP_ENDPOINT is set the official OTel JS SDK is loaded and
 * exported over OTLP/gRPC (including otel-flightrecorder's unix:// endpoint);
 * without it the module is inert and every helper degrades to a direct call.
 *
 * The existing d151 JSONL/logfmt stream stays the primary log; the same record
 * is also emitted through the OTel Logs API with the active trace context, and
 * active trace_id/span_id fields are added to the JSONL record by log.mjs.
 *
 * Env: OTEL_EXPORTER_OTLP_ENDPOINT, OTEL_EXPORTER_OTLP_PROTOCOL=grpc,
 *      OTEL_EXPORTER_OTLP_INSECURE=true, OTEL_SERVICE_NAME.
 */

/** @typedef {{ tracerProvider: import("@opentelemetry/sdk-trace-node").NodeTracerProvider, loggerProvider: import("@opentelemetry/sdk-logs").LoggerProvider, tracer: import("@opentelemetry/api").Tracer }} OtelState */

/** @type {OtelState | null} */
let state = null;
/** @type {typeof import("./log.mjs") | null} */
let logModule = null;
/** @type {typeof import("@opentelemetry/api") | null} */
let api = null;

/**
 * @param {{serviceName?: string, version?: string}} [options]
 * @returns {Promise<boolean>} true when OTel was activated
 */
export async function initOtel(options = {}) {
	if (!process.env.OTEL_EXPORTER_OTLP_ENDPOINT) {
		return false;
	}
	if (state) {
		return true;
	}
	const { serviceName = "coding-agent", version = "dev" } = options;
	const [
		apiMod,
		apiLogs,
		core,
		resources,
		traceNode,
		traceBase,
		traceExporter,
		sdkLogs,
		logExporter,
	] = await Promise.all([
		import("@opentelemetry/api"),
		import("@opentelemetry/api-logs"),
		import("@opentelemetry/core"),
		import("@opentelemetry/resources"),
		import("@opentelemetry/sdk-trace-node"),
		import("@opentelemetry/sdk-trace-base"),
		import("@opentelemetry/exporter-trace-otlp-grpc"),
		import("@opentelemetry/sdk-logs"),
		import("@opentelemetry/exporter-logs-otlp-grpc"),
	]);
	api = apiMod;
	const semconv = await import("@opentelemetry/semantic-conventions");
	const resource = resources.resourceFromAttributes({
		[semconv.ATTR_SERVICE_NAME]: serviceName,
		"service.version": version,
		"telemetry.sdk.name": "opentelemetry",
	});
	const tracerProvider = new traceNode.NodeTracerProvider({
		resource,
		spanProcessors: [
			new traceBase.BatchSpanProcessor(new traceExporter.OTLPTraceExporter()),
		],
	});
	tracerProvider.register();
	const loggerProvider = new sdkLogs.LoggerProvider({
		resource,
		processors: [
			new sdkLogs.BatchLogRecordProcessor({
				exporter: new logExporter.OTLPLogExporter(),
			}),
		],
	});
	apiLogs.logs.setGlobalLoggerProvider(loggerProvider);
	api.propagation.setGlobalPropagator(new core.W3CTraceContextPropagator());
	state = {
		tracerProvider,
		loggerProvider,
		tracer: api.trace.getTracer(serviceName, version),
	};
	return true;
}

/**
 * Install the log.mjs bridge: OTel log records join the active span, and the
 * JSONL stream records gain trace_id/span_id fields from the same context.
 * @returns {Promise<void>}
 */
export async function installLogBridge() {
	if (!state || !api) {
		return;
	}
	const apiMod = api;
	logModule ??= await import("./log.mjs");
	const { logs } = await import("@opentelemetry/api-logs");
	const logger = logs.getLogger("coding-agent");
	logModule.setOtelEmitter((level, msg, fields, severityNumber) => {
		/** @type {Record<string, string | number | boolean>} */
		const attributes = {};
		for (const [k, v] of Object.entries(fields)) {
			if (
				typeof v === "string" ||
				typeof v === "number" ||
				typeof v === "boolean"
			) {
				attributes[k] = v;
			} else {
				attributes[k] = JSON.stringify(v);
			}
		}
		logger.emit({
			severityNumber,
			severityText: String(level).toUpperCase(),
			body: msg,
			attributes,
			context: apiMod.context.active(),
		});
	});
	logModule.setOtelContext(() => {
		const sc = apiMod.trace.getSpanContext(apiMod.context.active());
		return sc?.traceId ? { trace_id: sc.traceId, span_id: sc.spanId } : {};
	});
}

/**
 * Run an async function inside a span, marking exceptions as error status.
 * @template T
 * @param {string} name
 * @param {() => Promise<T>} fn
 * @param {Record<string, string | number | boolean>} [attributes]
 * @returns {Promise<T>}
 */
export async function withSpan(name, fn, attributes = {}) {
	if (!state || !api) {
		return await fn();
	}
	const current = state;
	const apiMod = api;
	return await current.tracer.startActiveSpan(
		name,
		{ attributes },
		async (span) => {
			try {
				const result = await fn();
				span.setStatus({ code: apiMod.SpanStatusCode.OK });
				return result;
			} catch (error) {
				span.recordException(/** @type {Error} */ (error));
				span.setStatus({
					code: apiMod.SpanStatusCode.ERROR,
					message: error instanceof Error ? error.message : String(error),
				});
				throw error;
			} finally {
				span.end();
			}
		},
	);
}

/**
 * Flush and stop the OTel providers; a clean run waits for the batch.
 * @returns {Promise<void>}
 */
export async function shutdownOtel() {
	if (!state) {
		return;
	}
	const current = state;
	state = null;
	await Promise.allSettled([
		current.tracerProvider.shutdown(),
		current.loggerProvider.shutdown(),
	]);
}
