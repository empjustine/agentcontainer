package com.example.sbex.lakehouse;

import java.io.InputStream;
import java.io.UncheckedIOException;
import java.time.Instant;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;
import tools.jackson.core.JacksonException;
import tools.jackson.core.JsonParser;
import tools.jackson.core.JsonToken;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

/**
 * POST /ingest/v1: the managed write-only ingress of docs/d291. No read-back,
 * no update and no delete; every valid record is appended with a server-assigned
 * append identity.
 *
 * WHY no dedupe: a client-supplied key is payload identity, not permission to
 * suppress a later row. The trusted fold owns first-write-wins and the
 * changed-row quarantine, so a replay is accepted and appended again.
 */
@Component
class SessionIngest {

	private static final Logger log = LoggerFactory.getLogger(SessionIngest.class);

	private static final DateTimeFormatter RECEIVED_AT =
		DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'").withZone(ZoneOffset.UTC);

	private static final String RECORDS = "records";

	private final SessionSpool spool;
	private final LakehouseProperties properties;
	private final JsonMapper mapper;

	SessionIngest(SessionSpool spool, LakehouseProperties properties, JsonMapper mapper) {
		this.spool = spool;
		this.properties = properties;
		this.mapper = mapper;
	}

	record Ack(int accepted, List<String> appendIds) {}

	Ack ingest(InputStream body) {
		List<String> appendIds = new ArrayList<>();
		try (SessionSpool.Append append = spool.append();
				JsonParser parser = mapper.createParser(body)) {
			try {
				read(parser, append, appendIds);
			} catch (JacksonException exception) {
				// A malformed body is the client's error, not a handler failure.
				append.fail();
				throw new LakehouseProblems.BadRequestException("invalid json", exception);
			} catch (RuntimeException refusal) {
				// The body was refused after some rows had landed: truncate the
				// tail back to where this batch started on close, so no partial
				// batch is ever consumed.
				append.fail();
				throw refusal;
			}
		} catch (UncheckedIOException cannotAppend) {
			log.error("cannot append to the managed log", cannotAppend);
			throw new LakehouseProblems.StoreUnavailableException(
				"cannot append to the managed log", cannotAppend);
		}
		if (!appendIds.isEmpty()) {
			spool.fold(false);
		}
		return new Ack(appendIds.size(), List.copyOf(appendIds));
	}

	private void read(JsonParser parser, SessionSpool.Append append, List<String> appendIds) {
		JsonToken first = parser.nextToken();
		if (first == null) {
			throw new LakehouseProblems.BadRequestException("empty body");
		}
		if (first == JsonToken.START_ARRAY) {
			readRecords(parser, append, appendIds);
		} else if (first == JsonToken.START_OBJECT) {
			readEnvelope(parser, append, appendIds);
		} else {
			throw new LakehouseProblems.BadRequestException("the body needs a records array");
		}
		if (parser.nextToken() != null) {
			throw new LakehouseProblems.BadRequestException("invalid json");
		}
	}

	private void readEnvelope(JsonParser parser, SessionSpool.Append append, List<String> appendIds) {
		boolean recordsSeen = false;
		while (parser.nextToken() == JsonToken.PROPERTY_NAME) {
			String field = parser.currentName();
			parser.nextToken();
			if (RECORDS.equals(field)) {
				if (parser.currentToken() != JsonToken.START_ARRAY) {
					throw new LakehouseProblems.BadRequestException("the body needs a records array");
				}
				readRecords(parser, append, appendIds);
				recordsSeen = true;
			} else {
				parser.skipChildren();
			}
		}
		if (parser.currentToken() != JsonToken.END_OBJECT) {
			throw new LakehouseProblems.BadRequestException("invalid json");
		}
		if (!recordsSeen) {
			throw new LakehouseProblems.BadRequestException("the body needs a records array");
		}
	}

	private void readRecords(JsonParser parser, SessionSpool.Append append, List<String> appendIds) {
		JsonToken token = parser.nextToken();
		while (token != JsonToken.END_ARRAY) {
			if (token == null) {
				throw new LakehouseProblems.BadRequestException("invalid json");
			}
			appendRecord(parser.readValueAsTree(), append, appendIds);
			token = parser.nextToken();
		}
	}

	private void appendRecord(JsonNode row, SessionSpool.Append append, List<String> appendIds) {
		JsonNode source = row == null ? null : row.get("source");
		JsonNode kind = row == null ? null : row.get("kind");
		if (row == null || !row.isObject() || source == null || !source.isString()
				|| source.asString().isBlank() || kind == null || !kind.isString()
				|| kind.asString().isBlank()) {
			throw new LakehouseProblems.BadRequestException(
				"each record needs a non-empty source and kind");
		}
		if (appendIds.size() >= properties.ingestMaxRows()) {
			throw new LakehouseProblems.PayloadTooLargeException("too many rows");
		}
		String id = UUID.randomUUID().toString();
		ObjectNode appended = (ObjectNode) row;
		ObjectNode metadata = appended.putObject("append");
		metadata.put("id", id);
		metadata.put("received_at", RECEIVED_AT.format(Instant.now()));
		append.line(JsJson.compact(appended));
		appendIds.add(id);
	}
}
