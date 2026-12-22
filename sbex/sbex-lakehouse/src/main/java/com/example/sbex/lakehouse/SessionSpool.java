package com.example.sbex.lakehouse;

import jakarta.annotation.PostConstruct;
import jakarta.annotation.PreDestroy;
import java.io.BufferedWriter;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.channels.Channels;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.NoSuchFileException;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.nio.file.attribute.PosixFilePermissions;
import java.util.List;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.stream.Stream;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;

/**
 * The managed ingest leg's transport (docs/d291): an append-only NDJSON tail
 * and the one shared sender. The server appends every accepted record without
 * dedupe; the trusted fold owns first-write-wins and the changed-row quarantine.
 *
 * WHY the tail is appended by path and never through a held file handle: the
 * sender freezes the tail by renaming it (`spool.rm.<pid>`), so a process
 * holding the old inode would keep writing a file nobody reads. Every append
 * opens the path and syncs before the ack.
 */
@Component
final class SessionSpool {

	private static final Logger log = LoggerFactory.getLogger(SessionSpool.class);

	/** The sender's exit for "another sender holds the lock": busy, not failed. */
	private static final int SENDER_BUSY = 75;

	private final LakehouseProperties properties;
	private final Path spool;
	private final ScheduledExecutorService timer;
	private volatile boolean sending;
	private volatile long retryAt;
	private final java.util.concurrent.atomic.AtomicReference<Process> activeChild =
		new java.util.concurrent.atomic.AtomicReference<>();
	private volatile boolean shuttingDown;

	SessionSpool(LakehouseProperties properties) throws IOException {
		this.properties = properties;
		this.spool = Path.of(properties.spool()).toAbsolutePath();
		this.timer = Executors.newSingleThreadScheduledExecutor(runnable -> {
			Thread thread = new Thread(runnable, "spool-fold");
			thread.setDaemon(true);
			return thread;
		});
		prepareDirectory(spool);
		repairPartialTail(spool);
	}

	@PostConstruct
	void start() {
		makePrivate(spool);
		log.info("spool={} max_bytes={} sender={}", spool, properties.spoolMaxBytes(),
			properties.spoolSender().isEmpty() ? "off" : properties.spoolSender());
		// Startup is the one moment nobody is appending, so a tail an earlier run
		// left is folded before it grows further, over the ceiling or not. An
		// empty tail is left alone, as the reference daemon does.
		fold(pendingBytes() > 0);
	}

	@PreDestroy
	void stop() {
		shuttingDown = true;
		timer.shutdownNow();
		Process child = activeChild.get();
		if (child != null && child.isAlive()) {
			// A fold is a child writing to the warehouse; let it finish so the
			// sender removes its own lock rather than leaving it stale.
			child.onExit().orTimeout(5, TimeUnit.SECONDS);
		}
	}

	// --- the tail ----------------------------------------------------------

	/** One batch's append; opening is lazy so a rejected body touches no file. */
	final class Append implements AutoCloseable {

		private long start;
		private FileChannel channel;
		private BufferedWriter writer;
		private volatile boolean rolledBack;

		private void open() throws IOException {
			if (channel != null) {
				return;
			}
			// ONE handle answers both questions: `start` is the size of the very
			// file this batch appends to, and a refused batch truncates that same
			// handle. Sizing the path first left the two describing different files
			// whenever rotation renamed the spool in between, and the rollback then
			// truncated a tail it never wrote (docs/d228).
			channel = FileChannel.open(spool, StandardOpenOption.CREATE,
				StandardOpenOption.WRITE, StandardOpenOption.APPEND);
			start = channel.size();
			writer = new BufferedWriter(Channels.newWriter(channel, StandardCharsets.UTF_8));
			makePrivate(spool);
		}

		void line(String json) {
			try {
				open();
				writer.write(json);
				writer.write("\n");
			} catch (IOException exception) {
				throw new UncheckedIOException(exception);
			}
		}

		/**
		 * Mark the batch refused: closing then truncates the tail back to where
		 * the batch started, so no partial row is ever consumed.
		 */
		void fail() {
			rolledBack = true;
		}

		@Override
		public void close() {
			if (channel == null) {
				return;
			}
			try {
				// Flush, then truncate, then close: the buffered lines must reach the
				// channel before the truncate, and closing first would take the handle
				// the truncate needs with it.
				writer.flush();
				if (rolledBack) {
					channel.truncate(start);
				}
				// The ack follows this close: sync the data before the caller sees
				// a 200, as the reference daemon's fdatasync does.
				channel.force(false);
				writer.close();
			} catch (IOException exception) {
				throw new UncheckedIOException(exception);
			}
		}
	}

	Append append() {
		return new Append();
	}

	private void repairPartialTail(Path file) throws IOException {
		try (var channel = FileChannel.open(file, StandardOpenOption.READ)) {
			// The handle answers the size, so a tail that is absent, empty or emptied
			// between open and position is the same "nothing to repair" — no stat of
			// the path decides it (docs/d228).
			long size = channel.size();
			if (size == 0) {
				return;
			}
			channel.position(size - 1);
			var last = java.nio.ByteBuffer.allocate(1);
			channel.read(last);
			if (last.get(0) != (byte) '\n') {
				Files.writeString(file, "\n", StandardCharsets.UTF_8, StandardOpenOption.APPEND);
				log.warn("{} ended mid-line; appended a newline so the partial row is reported",
					file);
			}
		} catch (NoSuchFileException absent) {
			// The spool is created by the first append, and rotation may rename it at
			// any moment: there is nothing here to repair (docs/d228).
			log.debug("{} rotated before its partial tail could be repaired", file);
		}
	}

	// --- the fold ----------------------------------------------------------

	/**
	 * Fold the tail when it is over the ceiling, or whenever asked (startup). The
	 * sender is the shared shell script, so the daemon, an operator run and the
	 * sync's direct leg contend on the same `<spool>.lock`; a second sender exits
	 * 75 and that is busy, not a failure.
	 */
	void fold(boolean foldAnyTail) {
		String sender = properties.spoolSender();
		if (shuttingDown || sending || sender.isEmpty() || properties.spoolMaxBytes() <= 0
				|| properties.warehouseToken().isEmpty()) {
			return;
		}
		if (System.currentTimeMillis() < retryAt) {
			armRetry();
			return;
		}
		long pending = pendingBytes();
		if (!foldAnyTail && pending < properties.spoolMaxBytes()) {
			return;
		}
		sending = true;
		long bytesAtStart = pending;
		log.info("spool is {} bytes, folding it into the warehouse", pending);
		Process child;
		try {
			child = new ProcessBuilder("bash", sender, "--managed", "--spool", spool.toString())
				.inheritIO().start();
		} catch (IOException cannotStart) {
			sending = false;
			log.error("cannot run the sender {}: {}", sender, cannotStart.getMessage());
			backOff();
			return;
		}
		activeChild.set(child);
		child.onExit().thenAccept(finished -> {
			sending = false;
			activeChild.set(null);
			if (shuttingDown) {
				return;
			}
			// Measure what is left instead of subtracting what this process
			// counted: a fold freezes the old tail and a new append creates a new
			// one, and a failed fold leaves the whole tail behind.
			long remaining = pendingBytes();
			int code = finished.exitValue();
			if (code == 0) {
				log.info("spool folded ({} bytes remain)", remaining);
				if (remaining < bytesAtStart) {
					fold(false);
				} else if (remaining > 0) {
					log.warn("spool folded but {} bytes remain; not folding again until the next append",
						remaining);
				}
			} else if (code == SENDER_BUSY) {
				log.warn("another sender holds the spool lock; retrying in {}",
					properties.spoolSendRetry());
				backOff();
			} else {
				log.error("spool send failed ({}); spool kept, retrying in {}", code,
					properties.spoolSendRetry());
				backOff();
			}
		});
	}

	private void backOff() {
		retryAt = System.currentTimeMillis() + properties.spoolSendRetry().toMillis();
		armRetry();
	}

	/**
	 * A failed fold ends in this timer, not in the next POST: an idle daemon
	 * would otherwise leave the tail growing while the backoff expired silently.
	 */
	private void armRetry() {
		long delay = Math.max(0, retryAt - System.currentTimeMillis()) + 10;
		try {
			timer.schedule(() -> fold(false), delay, TimeUnit.MILLISECONDS);
		} catch (java.util.concurrent.RejectedExecutionException ignored) {
			// The daemon is stopping; the tail waits for the next run.
		}
	}

	/** Bytes pending across the live tail and every frozen one. */
	long pendingBytes() {
		long total = 0;
		Path directory = java.util.Objects.requireNonNull(spool.getParent(), "spool directory");
		String base = java.util.Objects.requireNonNull(spool.getFileName(), "spool file name").toString();
		try (Stream<Path> files = Files.list(directory)) {
			for (Path file : files.toList()) {
				Path fileName = file.getFileName();
				String name = fileName == null ? "" : fileName.toString();
				if (name.equals(base) || name.startsWith(base + ".rm.")) {
					total += Files.size(file);
				}
			}
		} catch (IOException unreadable) {
			log.warn("cannot measure the spool: {}", unreadable.getMessage());
		}
		return total;
	}

	private static void prepareDirectory(Path file) throws IOException {
		Path directory = java.util.Objects.requireNonNull(file.getParent(), "spool directory");
		Files.createDirectories(directory);
		Path name = directory.getFileName();
		if (name != null && "managed-warehouse".equals(name.toString())) {
			Files.setPosixFilePermissions(directory, PosixFilePermissions.fromString("rwx------"));
		}
	}

	private static void makePrivate(Path file) {
		try {
			Files.setPosixFilePermissions(file, PosixFilePermissions.fromString("rw-------"));
		} catch (IOException ignored) {
			// A filesystem without POSIX modes keeps its mode; Java has no umask.
		}
	}
}
