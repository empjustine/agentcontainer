package com.example.sbex.lakehouse;

import java.io.IOException;
import java.io.InputStream;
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
		List<String> lines = new ArrayList<>();
		List<String> appendIds = new ArrayList<>();
		try (JsonParser parser = mapper.createParser(body)) {
			try {
				read(parser, lines, appendIds);
			} catch (JacksonException exception) {
				// A malformed body is the client's error, not a handler failure.
				throw new LakehouseProblems.BadRequestException("invalid json", exception);
			}
		}
		try {
			// Nothing is written while the body is parsed: a refused body
			// touches no file, and the append is one locked write burst
			// (SessionSpool.append).
			spool.append(lines);
		} catch (IOException cannotAppend) {
			log.error("cannot append to the managed log", cannotAppend);
			throw new LakehouseProblems.StoreUnavailableException(
				"cannot append to the managed log", cannotAppend);
		}
		if (!appendIds.isEmpty()) {
			spool.fold(false);
		}
		return new Ack(appendIds.size(), List.copyOf(appendIds));
	}

	private void read(JsonParser parser, List<String> lines, List<String> appendIds) {
		JsonToken first = parser.nextToken();
		if (first == null) {
			throw new LakehouseProblems.BadRequestException("empty body");
		}
		if (first == JsonToken.START_ARRAY) {
			readRecords(parser, lines, appendIds);
		} else if (first == JsonToken.START_OBJECT) {
			readEnvelope(parser, lines, appendIds);
		} else {
			throw new LakehouseProblems.BadRequestException("the body needs a records array");
		}
		if (parser.nextToken() != null) {
			throw new LakehouseProblems.BadRequestException("invalid json");
		}
	}

	private void readEnvelope(JsonParser parser, List<String> lines, List<String> appendIds) {
		boolean recordsSeen = false;
		while (parser.nextToken() == JsonToken.PROPERTY_NAME) {
			String field = parser.currentName();
			parser.nextToken();
			if (RECORDS.equals(field)) {
				if (parser.currentToken() != JsonToken.START_ARRAY) {
					throw new LakehouseProblems.BadRequestException("the body needs a records array");
				}
				readRecords(parser, lines, appendIds);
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

	private void readRecords(JsonParser parser, List<String> lines, List<String> appendIds) {
		JsonToken token = parser.nextToken();
		while (token != JsonToken.END_ARRAY) {
			if (token == null) {
				throw new LakehouseProblems.BadRequestException("invalid json");
			}
			appendRecord(parser.readValueAsTree(), lines, appendIds);
			token = parser.nextToken();
		}
	}

	private void appendRecord(JsonNode row, List<String> lines, List<String> appendIds) {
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
		lines.add(JsJson.compact(appended));
		appendIds.add(id);
	}
}
