---
id: sharing-and-durability
type: module-design
status: draft
title: "File-level sharing and per-folder durability markers"
parent: juntapanelas
references: [files-and-volumes, microvm-composition, multi-uid-data-access, storage-overlay]
tags: ["research", "storage", "sharing", "durability"]
---

# File-level sharing and per-folder durability markers

Three questions from the storage design, answered together because the same
component answers all three: what is the least vulnerable way to share files at
file granularity with acceptable performance and per-file confidentiality, how
the `.quadronegro-*` marker files change the persistence guarantee of the
folder that contains them, and where compression and small-file coalescing sit
in the stack? It does not cover the index, the abstraction ladder or a
workload's view of the pool — [the smallest single-node storage
system](storage-overlay.md) owns those — and it assumes the gocryptfs
volume-and-domain vocabulary of [the candidate
design](../quadronegro/quadronegro-at-home-design.md). Read it before designing the write path,
because the marker contract here is the specification that path must satisfy.

## Short answers

- **A small FUSE daemon, one mount per workload, is the least vulnerable shape
  that still gives gocryptfs-compatible encryption.** Network filesystems
  (NFS, SMB, 9p) are excluded on the same host; `virtio-fs` is for VMs and only
  over a plain directory; a plain per-workload LUKS volume is the fast path for
  trusted bulk data with no per-file keys.
- **Markers are defaults for new objects, recorded per object at creation, and
  enforced at the write barrier, not retroactively.** They cannot work without
  a policy point in the write path, and on POSIX that point is the FUSE daemon.
- **What a write acknowledges and what the system eventually guarantees are
  separate facts, as in SnapRAID.** The default acknowledges only when N
  copies are durable; `.quadronegro-ack<K>` lets a folder acknowledge at K < N
  and records `acked K/N` in the manifest while a background copier makes up
  the rest. The system never reports a write as fully committed when only one
  replica exists, and it never fails the write merely because the other
  replicas have not caught up.
- **`-single` means encryption only**: one encrypted copy, no parity, no
  replication. It exists for data that already has redundancy elsewhere, where
  adding more would spend storage and CPU for nothing.
- **`-fec` means PAR2-style parity over each copy's raw ciphertext**, aimed at
  repairing about 1 % of blocks. It is bitrot repair, not erasure coding: it
  repairs damage inside a surviving object and cannot resurrect a deleted one.
  Over ciphertext, a blind restorer can verify a repair without the key.
- **Copies are straight, verified copies of the same sealed object.** The
  ciphertext keeps gocryptfs's block and name format: one master key per
  volume, a separate volume per trust domain, and stock gocryptfs can mount
  the raw files for validation. Copy counting is by distinct declared domain,
  not by ciphertext difference; naive cross-storage dedup is an operator
  error that the scrub reports as too few domains.
- **Compression, packing and POSIX metadata are other layers, not crypto.**
  An archive layer produces the bytes the crypto layer seals; a metadata layer
  carries mode/uid/gid/times where a backend does not. Neither is visible in
  the gocryptfs raw-data view, just as it would not be under a WebDAV backend.
- **A bucket API is a second front over the same durability layer**, with
  WebDAV as a file-shaped fallback for clients that cannot speak S3. `PUT`
  becomes the commit boundary and carries the same honest `acked K/N` state
  that `fsync` carries on the mount.

Normative words (**MUST**, **SHOULD**, **MAY**) are used only in the marker
contract, because that section is a specification rather than a discussion.

## Part 1 — the sharing interface

### What is being compared

| mechanism                               | attacker-reachable code             | privileges                     | large-file throughput                 | per-file keys                   | plain ciphertext files           |
| --------------------------------------- | ----------------------------------- | ------------------------------ | ------------------------------------- | ------------------------------- | -------------------------------- |
| bind mount of a plain directory on LUKS | kernel only                         | none extra                     | native                                | no                              | no (LUKS image)                  |
| fscrypt on ext4/f2fs                    | kernel only                         | keyring                        | near-native                           | per directory                   | no (inside the filesystem)       |
| FUSE daemon, ours or gocryptfs-shaped   | one userspace FS                    | unprivileged daemon            | good for large I/O, weak for metadata | yes                             | yes                              |
| virtio-fs (for VMs only)                | virtiofsd (root) + guest driver     | root/fake root                 | good, DAX for large files             | only if the guest holds the key | yes, if the export is ciphertext |
| NFS server                              | kernel `nfsd` or a userspace server | root, Kerberos for `sec=krb5p` | good                                  | no                              | no                               |
| SMB/Samba                               | `smbd`                              | root or per-share uid          | good                                  | no                              | no                               |
| 9p                                      | guest/host driver                   | root                           | poor                                  | no                              | no                               |
| object API with a client in the guest   | the client                          | unprivileged                   | network-bound                         | yes                             | yes                              |

Two rows deserve their verdict stated plainly. **NFS and SMB are network
protocols**: they bring a large parser surface, an identity model (`sec=sys`
trusts numeric uids; `sec=krb5p` needs a KDC), and a server that can read every
exported plaintext. On one host they buy nothing that a bind mount does not,
and they cost the most attack surface per byte. **9p** has the weakest security
story of the three and is not worth considering for untrusted guests.

### The recommendation

**One small FUSE daemon per host, one mount per workload, mounted in that
workload's mount namespace.** It is simultaneously the encryption point and the
durability-policy point, which is the whole reason to accept a userspace
filesystem in the path.

The design constraints that keep it least vulnerable:

- **No network listener.** The only socket is outbound to the object backends.
  There is no RPC surface to authenticate, no port to expose, no protocol to
  version.
- **Unprivileged.** A dedicated uid, no root, no `CAP_SYS_ADMIN`. The mount is
  created by the host service and bind-mounted into the workload's namespace;
  rootless Podman cannot create it itself, and does not need to.
- **One mount per workload, and the mount is the capability.** The daemon
  selects the key from the mount instance, not from the uid in the request. A
  uid inside a container is not a trustworthy identity; a mount namespace is.
  This also makes sharing explicit: a folder shared by two workloads gets one
  folder key wrapped for each, and no other key reaches either mount.
- **No `allow_other`.** It requires `user_allow_other`, it makes one mount
  reachable by every uid on the host, and it turns every permission decision
  into daemon logic. Per-workload mounts avoid it entirely.
- **`default_permissions` on**, so the kernel enforces mode bits from the
  attributes the daemon reports, and the daemon's own checks are a second gate
  rather than the only one.
- **Path resolution with `openat2(RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS |
  RESOLVE_NO_MAGICLINKS)`**, so a symlink or a `..` in a request cannot leave
  the workload's subtree even if a bug lets the request through.
- **Small and boring.** Rust, `fuser`/`polyfuse`, no plugins, no scripting, no
  configuration language in the data path. Fuzz the request handler; run
  `cargo audit` in the gate; keep the op set to what the rung needs.
- **Systemd sandboxing** on the daemon unit: `NoNewPrivileges=yes`,
  `ProtectSystem=strict`, `ProtectHome=yes`, `PrivateNetwork=yes` except the
  backend, `SystemCallFilter=@system-service`, `MemoryMax=`, `TasksMax=`,
  `LimitNOFILE=`.

### What the encryption layer is

The engine uses **gocryptfs's on-disk format and key model verbatim**. The
format is the validation surface: a stock `gocryptfs` mount can read the raw
ciphertext files. What differs is the software around it — the engine adds a
write barrier, a durability layer and sidecars kept in other layers.

|                  | stock gocryptfs                                                                                                                       | this design                                                                                                                                                       |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| key hierarchy    | one master key per volume, wrapped by a password (scrypt) or FIDO2 in `gocryptfs.conf`, or supplied through `-extpass` / `-masterkey` | the same: one master key per volume; the offline root key only wraps and unwraps volume keys outside the mount                                                    |
| residency        | the master key lives for the mount's lifetime; `-idle` unmounts and drops it                                                          | the same; no key is fetched per I/O                                                                                                                               |
| rotation         | `-passwd` rewraps the master key; the data is not re-encrypted                                                                        | the same; rewrap the volume key, never re-encrypt the data                                                                                                        |
| revocation       | unmount; the volume key is unchanged                                                                                                  | revoke or drop that volume's wrap — crypto-shred is per volume, not per object                                                                                    |
| format           | 18-byte header (version, file id) plus 4 KiB independently encrypted blocks with a per-block nonce and tag                            | identical, including EME/diriv names, `gocryptfs.diriv`, long-name files and encrypted symlink targets                                                            |
| version identity | an in-place rewrite keeps the file id; a new file gets a fresh one                                                                    | the engine never rewrites in place: each committed version is a new gocryptfs file with a fresh file id, and the manifest maps the logical object to that version |
| `fsync`          | passes through to the backing filesystem                                                                                              | intercepted by the ack coordinator: copies, parity, manifest, markers                                                                                             |

**Key lifetimes**, concretely — this is about residency, not fetching a key
per I/O:

| key               | held where                                | lifetime  | released by                                   |
| ----------------- | ----------------------------------------- | --------- | --------------------------------------------- |
| root key          | offline (paper, HSM, sealed credential)   | forever   | never in RAM                                  |
| volume master key | the key daemon / mount process, `mlock`ed | the mount | unmount, idle timeout, TTL expiry, revocation |

The volume master key is injected through the `-extpass` path or unwrapped
locally from the root key's wrap; no per-file key exists. Rotation is a rewrap,
not a re-encryption. A separate trust domain is a separate volume with its own
master key and cipherdir; wrapping one volume key for several workloads shares
that key and is explicitly _not_ domain separation.

### Straight copies, counted by domain

A copy is only a copy if it fails independently. That is a placement promise,
not a cryptographic property: each copy is a byte-identical sealed object
placed in a distinct declared domain. The operator MUST NOT dedupe between
those domains; a provider-side collapse is a too-few-domains condition that
the scrub reports, not something the crypto layer tries to prevent.

The crypto layer therefore seals once, with gocryptfs's own random per-block
nonces and a volume-level cipher (AES-GCM, AES-SIV or XChaCha20-Poly1305 chosen
at volume init). Every copy of a version has the same ciphertext and the same
ciphertext digest; the PAR2 set is copied with it and verifies the same bytes.
Cross-copy keyed re-seal is not part of this design: a damaged block is repaired
blind from that copy's parity, or the copy is replaced from another domain by
the scrub.

Consequences:

- **Copy counting is by domain.** The manifest records a locator and domain id
  per copy; `verify` counts distinct domains, not distinct digests. Identical
  digests in distinct domains are the normal case.
- **No dedupe alarm from equal ciphertext.** If two locators claim different
  domains but read back one physical extent, the scrub reports too few domains
  and re-places a copy; it does not re-seal.
- **Parity travels with the bytes.** A copied object can use the same PAR2 set;
  a blind restorer verifies the object and its repair without the key.
- **Versions are new files.** A committed version gets a fresh gocryptfs file
  id and a newly sealed block set; the manifest maps the logical object to it.
  Freshness comes from the signed manifest version, not from the AEAD tag.

The other face of the coin is accepted: host-level failure still takes every
local `data_dir`. This is a permanently degraded Garage, not HA.

**Validation mount.** Because the nonce is in the block header and the AAD is
`blockNo || fileID`, stock gocryptfs can mount any copy directly; the
names and directory iv files are gocryptfs's own. Replication metadata —
manifests, parity sets, policy, copy state — MUST live in the replication
layer's directory, never as stray files in the cipherdir, where gocryptfs
would try to decrypt them and report corruption. What a gocryptfs mount cannot
show is archive-layer bytes (zstd packs, SquashFS/EROFS images) and any POSIX
metadata a backend layer fails to preserve; neither is a confidentiality
property. It is a read-only validation view, not the policy point: `fsync` is a
passthrough there and it knows nothing about markers.

### Archive layer: compress, pack, or rebuild an image

zstd over ciphertext is wasted work: sealed blocks are pseudorandom, so it
cannot compress them and may expand them. **Compression and deduplication
belong in an archive layer before the seal**, like an archive backend: its
output is the byte stream the crypto layer seals and durability copies. For a
hand-picked payload the preferred shape is a read-only filesystem image — build
the plaintext tree into SquashFS or EROFS, seal the image as one blob, and hand
it to durability. To a gocryptfs validation mount that image is just another
ciphertext file; rehydrating it is the archive layer's job, not crypto's.

|                   | SquashFS                                                                                                                                                                                                                                                   | EROFS                                                                                                                                                                                                                                                                          | custom pack (composefs-shaped metadata)             |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------- |
| tools and readers | `mksquashfs`, kernel reader on essentially every host; zlib/lz4/lzo/xz/zstd; 4 KiB–1 MiB blocks (128 KiB default), tail fragments, sparse files; duplicate-block checking on by default (`-no-duplicates` disables); xattrs and hard links; no ACL support | `mkfs.erofs` plus kernel 5.4+; LZ4/MicroLZMA/DEFLATE/Zstd per inode; `-E dedupe`, `-E fragments`, chunk-based and rolling-hash dedup; xattrs, POSIX ACLs, inline data, 48-bit addressing; `mkfs.erofs` can even source from a directory, tar, S3 prefix or another EROFS image | our schema, our zstd frames, our reader             |
| random access     | kernel or FUSE parses the image; no custom index                                                                                                                                                                                                           | same                                                                                                                                                                                                                                                                           | we implement offset lookup                          |
| metadata          | mode, uid/gid, mtime, xattrs, links, devices inside the image                                                                                                                                                                                              | same plus ACLs                                                                                                                                                                                                                                                                 | composefs-shaped metadata tree with digest pointers |
| cost of a change  | rebuild the whole image                                                                                                                                                                                                                                    | rebuild the whole image (rebuild mode can reuse blobs)                                                                                                                                                                                                                         | rewrite a pack or one frame                         |
| feature caveats   | broadly portable; zstd needs a recent `mksquashfs`                                                                                                                                                                                                         | advanced options need recent kernels (`dedupe` 6.1+, zstd 48-bit 6.15+, metabox 6.17+)                                                                                                                                                                                         | nothing external, nothing vetted                    |

Both compress plaintext before sealing, so zstd sees real redundancy instead
of ciphertext; dedup acts _inside_ the image. The N sealed copies of the image
are byte-identical blobs in distinct domains; that is normal, and copy counting
uses domain locators, not ciphertext difference.
SquashFS is the conservative default — mature tools, broad kernel support,
fragments for tiny files. EROFS earns its place where its newer kernel features
are present and compressed dedup, ACLs or external blob sharing actually buy
something; it is not a drop-in everywhere. A kernel mount needs `CAP_SYS_ADMIN`
and a loop/file-backed mount; `squashfuse` and `erofsfuse` give unprivileged
mounts at the price of another userspace parser. Host-side mount in the
workload's namespace stays the default.

**Atomicity is image replacement.** Any content change — excluding atime,
which a read-only image cannot record — rebuilds a new image from the plaintext
tree, seals it, replicates and parity-encodes it, then
publishes a new manifest entry. The manifest rename or conditional PUT is the
atomic commit: readers with open handles keep the old image, new opens see the
new version, and no in-place mutation is ever acknowledged. Mount presentation
is a separate concern: swapping the backing file under a mounted loop device
does not change what is mounted, so remount under a namespace-visible path or
run a FUSE front that selects the image per open. There is no file-level
`fsync` inside the image; the barrier is the image commit, like a bucket PUT.

Images are opt-in by hand for specific payloads — static assets, reference
sets, photo archives, read-mostly trees. They are the wrong shape for mutable
config, mail, databases or anything needing cheap small writes, and they gain
nothing from already-compressed or encrypted inputs. A custom pack remains
only for folders that genuinely need mutable small-file coalescing; SQLar is
not the format, and the composefs-shaped record below applies where metadata
must survive. Image mode delegates metadata to the filesystem format instead.
In either case the sealed image or pack is one object: `-c<N>` replicates it,
`-ack<K>` acknowledges it at K, and `-fec` computes parity over its sealed
blocks.

### Dedicated mode: a Minecraft world as one EROFS image

The image mode has one payload-specific variant worth naming, and it is
enabled by hand for that payload only. A Java Edition world is a directory of
Anvil region files (`region/r.x.z.mca`, plus `entities/`, `poi/` and `data/`;
older worlds use `.mcr`). Each region has two 4 KiB header sectors and 1024
chunk slots; chunks live in 4 KiB sectors and carry a length, a compression
type and a payload. Vanilla writes type 2 (zlib) chunks, padded to the sector
boundary; types 1 (gzip), 3 (raw uncompressed NBT), 4 (LZ4, newer servers) and
127 (custom) are defined, with a `+128` escape to external `c.x.z.mcc` files
for chunks over 1020 KiB. Per-chunk zlib plus sector padding is precisely the
case where a global compressor and deduplicator can do better.

On upload, then:

1. Parse each region file in a bounded, sandboxed converter — never in the
   durability layer — and decompress every chunk to raw NBT (type 3). Rebuild
   valid `.mca` files with corrected sector offsets, sector counts and final
   padding, or emit one raw NBT file per chunk if a restore tool will rebuild
   the region table. Do the same for the gzip-compressed NBT files such as
   `level.dat`, and exclude volatile files (`session.lock`) so a restore does
   not inherit a stale lock.
2. Feed the resulting _plaintext_ tree to `mkfs.erofs -z zstd -E dedupe,fragments`
   (with `-C` sized to the common chunk size, and `-E all-fragments` where it
   helps). Dedup operates on compressed clusters, so it finds identical or
   empty chunks only after decompression; feeding already-zlib chunks would
   hide that redundancy from both zstd and the deduplicator. Check the kernel
   floor: `-E dedupe` needs 6.1+, zstd 48-bit needs 6.15+, metabox 6.17+.
3. Seal the image, replicate it, add the 1 % PAR2 set,
   publish the manifest, and replace the previous world version exactly as
   the general image mode does. Restore reverses the converter: expand type-3
   chunks back to a client-compatible MCA, regenerate volatile files, and
   validate the NBT semantically rather than expecting identical sector maps.

This is a liability, not a default: the converter tracks Minecraft's chunk
schema and compression types, and a malformed world is untrusted input. Bound
decompression ratios and chunk counts, fuzz the NBT parser, cap `.mcc` sizes,
and run it unprivileged with memory and time limits. The world image is still
one sealed blob, so copies, `-ack<K>` and FEC behave normally; only the
plaintext preparation is specialised. Measure the win on real worlds before
keeping it — large worlds may also outgrow PAR2's 32768-block cap at 256 KiB
blocks and need larger blocks or per-extent parity sets.

### Metadata is a layer, not a crypto property

Metadata retention is not a confidentiality question. gocryptfs retains
essentially full POSIX metadata by delegating it to the backing inode — in
clear; a WebDAV or archive backend can drop exactly the same fields. Where a
layer cannot carry them, a metadata layer must record them explicitly. From
gocryptfs's source (`internal/fusefrontend/node.go`, `node_xattr.go`):

| item            | gocryptfs behaviour                                                                                                         | where it lives           |
| --------------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| mode bits       | `chmod` passes through with `FchmodatNofollow`                                                                              | backing inode, plaintext |
| uid/gid         | `chown` passes through with `Fchownat`                                                                                      | backing inode, plaintext |
| atime/mtime     | `UtimesNanoAtNofollow`, nanosecond precision                                                                                | backing inode, plaintext |
| ctime           | whatever the backing filesystem reports; not settable                                                                       | backing inode, plaintext |
| xattrs          | names and values encrypted under `user.gocryptfs.*`; POSIX ACL xattrs pass through unencrypted; `-noxattr` disables the lot | backing xattrs           |
| ACL enforcement | requires `-acl`; ACL encryption is disabled                                                                                 | backing ACL xattrs       |
| symlinks        | target encrypted like content and base64-encoded unless `-plaintextnames`                                                   | backing symlink target   |
| hard links      | `Linkat` on the backing file, so the ciphertext entries are hard-linked too; `-sharedstorage` cannot create them            | backing inode identity   |
| special files   | `Mknod` creates a real device node                                                                                          | backing inode            |
| names and sizes | names encrypted but length leaked; ciphertext size is plaintext size plus an 18-byte header and 32/40 bytes per 4 KiB block | backing directory        |

For the image modes above the comparison changes: SquashFS and EROFS already
store mode, uid/gid, mtime, xattrs, hard links and device nodes inside the
image (EROFS also carries ACLs). That is the gocryptfs retention level without
our custom record; atime and ctime are necessarily those of the image build,
not of each member file.

For a custom pack the answer is **no: there is no stock five-column contract
worth copying**. The prior art worth copying is
[composefs](https://github.com/composefs/composefs): an EROFS image that is a
metadata-only tree, with non-empty regular files held in a separate
content-addressed backing store and their expected fs-verity digests recorded
in the metadata (`trusted.overlay.redirect` and `trusted.overlay.metacopy` in
composefs's own format). Images are reproducible and can be checked by the
digest of the metadata image itself; Btrfs has had fs-verity since Linux 5.15.
The mainline kernel does not carry composefs, so `mkcomposefs` and
`mount.composefs`/its FUSE path are the reference, not a runtime dependency
here.

Our metadata layer takes that shape, not its runtime: a small EROFS-shaped
metadata object carrying opaque names, file type and permission bits, uid/gid,
atime and mtime in nanoseconds, symlink target or device number, a hardlink
group id, encrypted xattr name/value pairs, an ACL representation, and a digest
plus extent locator for each blob. ctime is deliberately not restored: POSIX
sets it at creation, so a restore gets a new one. Small entries may be inlined;
blobs stay content-addressed.

**Metadata operations are deliberately slow.** A metadata change is a new
metadata object, sealed and committed through the same durability layer as
data. `chmod`, `chown`, `utimensat`, `setxattr`, symlink/hardlink creation and
namespace changes do not return until that metadata object's own ack barrier
has been reached. There is no fast in-memory metadata shortcut: the latency is
the honest cost of persisting the special metadata to object persistence. If
that cost is unacceptable for a workload, do not enable the metadata layer and
accept whatever inode metadata the backend supplies. POSIX metadata
compatibility is **intentionally discouraged**: no workload should be designed
on the assumption that full mode/owner/time/xattr fidelity will be preserved.
This is a capability of the metadata layer, not an encryption claim: gocryptfs
leaves mode, owner and times readable on inode metadata, WebDAV may discard
them, and a pack or image has to carry them itself.

### What gocryptfs can and cannot be

The engine now shares gocryptfs's key model and format, so stock gocryptfs is a
validation reader, not a rejected arrangement. Its `-extpass` hook is the
injector path (run a command, take the password from stdout), `-idle` unmounts
and drops the key, and one mount per volume is one master key. Separate trust
domains are separate volumes.

What stock gocryptfs still cannot do is the policy work:

- **`fsync` interception.** Markers, copies and parity are enforced at the
  barrier. gocryptfs passes `fsync` through to the backing filesystem and has
  no hook there; the coordinator supplies it.
- **Durability sidecars.** Manifests, policy, parity sets and copy state live in
  the replication layer's directory, not beside the ciphertext in the
  cipherdir. A gocryptfs mount must see only files it can decrypt.
- **Archive and metadata layers.** gocryptfs neither compresses a tree into an
  EROFS image nor rehydrates one, and it does not carry POSIX metadata across a
  backend that drops it (WebDAV is the obvious example). Those are separate
  layers, not confidentiality properties.
- **Multi-copy coordination.** No copies, PAR2, ack thresholds or scrub job;
  all of that is the durability layer.

So the arrangements are:

1. **Pilot / compose** — stock gocryptfs, one mount per volume, key through
   `-extpass`, `-idle` for expiry. No markers, no parity, no durability layer.
   Cheap, mature, and reversible.
2. **Engine** — the same format and key model, plus the coordinator, durability
   layer and the archive/metadata layers. The engine is not the stock binary,
   but its raw cipherdir remains gocryptfs-mountable for validation.

### One key per volume, and how it handles concurrency

gocryptfs is a **one-key-per-volume** design: a single master key is wrapped in
`gocryptfs.conf` (scrypt or FIDO2) and either supplied through `-extpass` or
`-masterkey`; `-passwd` rewraps it. There is no per-folder key, no
multi-recipient wrap, and no mixed cipher inside one volume — AES-GCM, AES-SIV
or XChaCha20-Poly1305 is chosen at `-init` and applies to the whole cipherdir.

| want                                         | gocryptfs                                                                                                                                         |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| several workloads, each with its own key     | one volume (one cipherdir, one conf) per workload                                                                                                 |
| several keys opening the _same_ folder       | not supported; the workaround is to give each workload the same master key (wrapped outside gocryptfs), which is one key shared, not several keys |
| per-folder key inside one volume             | not supported; nested volumes are the only equivalent                                                                                             |
| mixed schemes (GCM, SIV, ChaCha) in one tree | separate volumes                                                                                                                                  |
| rotation without re-encryption               | `-passwd` rewraps the master key; the data key is unchanged                                                                                       |

This is now the accepted shape rather than an objection. A trust domain is a
volume: one master key, one cipherdir, all-or-nothing revocation by design.
A leaked key opens that volume only, and rotation is a rewrap of its key.
If two workloads must read the same volume they share that one key; if they
need separate trust domains, they get separate volumes.

On concurrency, the answer has two halves.

- **Within one mount**, concurrency is normal and safe. go-fuse serves requests
  in parallel; a per-file `ContentLock` serialises content operations (write,
  truncate, fallocate) so the block read-modify-write is not interleaved, and
  `fdLock` keeps a descriptor from closing under an in-flight I/O. Different
  files in the same directory proceed concurrently; there is no folder-wide
  lock, and none is needed.
- **Across several mounts or hosts** on the same cipherdir, gocryptfs was not
  designed for it. Since v2.7.0, `-sharedstorage` uses byte-range locks to make
  concurrent access from multiple mounts safe, at a cost: stat caching is off,
  hard links cannot be created, throughput drops, and the man page still warns
  that the mode is less tested. It is not a cluster filesystem.

`-serialize_reads` is a throughput knob for backing stores that perform badly
with concurrent reads, not a correctness control. So "folder-wise concurrency"
needs no explicit lock from the caller: the per-file lock plus the kernel's
semantics cover one mount, and `-sharedstorage` covers several mounts with the
caveats above.

### Composite, not monolith

The draft that put encryption, copy placement, parity, the markers and the
index in one FUSE daemon was the wrong shape. Only one of those has to sit at
the FUSE boundary: the **acknowledgement coordinator**, because POSIX offers no
hook between `write` and `fsync` that can wait for a remote copy or a parity
pass — fanotify has no `fsync` permission event, and an LSM hook that sleeps on
network I/O is not a design. Everything else is a component with a narrow
interface.

| layer                  | interface                                                                                | sees plaintext           | sees keys             | can be separate                                                             |
| ---------------------- | ---------------------------------------------------------------------------------------- | ------------------------ | --------------------- | --------------------------------------------------------------------------- |
| archive                | `pack(tree) → bytes`, `unpack(bytes) → tree`                                             | yes                      | no                    | a library or external tool: zstd, a custom pack, `mksquashfs`, `mkfs.erofs` |
| metadata               | `capture(path) → record`, `restore(record, path)`                                        | yes (attributes)         | no                    | a composefs-shaped object committed through durability; slow by design      |
| crypto                 | `seal(bytes) → gocryptfs object`, `open(object) → bytes`                                 | yes (post-archive bytes) | the volume master key | gocryptfs-format library, in-process                                        |
| durability             | `put(object, policy) → committed copies`, `get(id) → bytes`, `verify`, `repair`, `drain` | no                       | no                    | a daemon or a library                                                       |
| index                  | `record(object, copies, parity)`, `query`                                                | no (file ids opaque)     | no                    | a local database, derivable                                                 |
| key custody            | `unwrap(volume) → master key`                                                            | no                       | the volume keys       | a daemon, off the I/O path                                                  |
| FUSE + ack coordinator | `read`/`write`/`fsync`, calls the four above                                             | yes (it is the adapter)  | via crypto            | must be at the FUSE boundary                                                |

Copies and parity are merged into one **durability** layer on purpose. They
share the object boundary, the domain model, the manifest entry, the commit
order and the repair loop; keeping them apart gives one decision two commit
points. The same layer owns the gap between the acknowledgement threshold and
the full copy count: what is durable now, what remains for the background
copier, and when an object may be reported as complete. The PAR2 codec stays a
pure library inside the layer — the layer decides _when_ to call it
(synchronously for the acknowledged copies of a `-fec` object, lazily for the
rest), _where_ the set goes, and what the acknowledgement waits for.

Archive and metadata are layers, not crypto. The archive layer produces the byte
stream that `seal` sees — plain files, a custom pack, or a SquashFS/EROFS
image — and its reader rehydrates them. The metadata layer records
mode/uid/gid/times where the chosen backend does not: gocryptfs takes them
from inode metadata, WebDAV may drop them, a pack or image must carry them
itself. Neither layer changes the ciphertext format. A raw gocryptfs mount
sees only the archive bytes plus whatever inode metadata the backing store
supplied, which is why it is useful for validation but not for semantics.

The consequences are exactly what a composite buys:

- **durability is ciphertext-only**, which is what makes the provider threat
  model true and lets the `object` rung use the same layer without FUSE;
- **its codec needs no key**, so a blind restorer can run verify and repair;
- **the coordinator is thin**: it orders data → copies → parity → manifest and
  implements the markers; it is where the layers meet, not where they are
  implemented;
- **non-FUSE workloads** (S3, git) call crypto and durability directly and get
  an explicit commit — no FUSE, no `fsync` semantics, no markers;
- **another front is another adapter, not another layer**: the bucket API and
  WebDAV map the same commit onto `PUT` and are enabled per rung, without
  dragging POSIX metadata semantics back in through the network;
- **each layer is testable alone**: crypto with test vectors, durability with a
  fault-injecting backend, PAR2 with corrupted blocks, the coordinator with
  crash injection.

The cost is one more interface and a commit protocol that spans layers. Keep
them as in-process modules first, with the interfaces above, and split one out
into a service only when its isolation or privilege needs it. The one split
that is worth doing from the start is key custody: it should never be in the
same process as the data path.

### Performance, honestly

A FUSE daemon adds a context switch and a copy per request. The levers are
known and worth setting deliberately:

- negotiate the largest request size the kernel allows (up to 1 MiB when the
  daemon advertises more pages; 128 KiB is the common default), and enable
  `FUSE_BIG_WRITES`, `FUSE_ASYNC_READ`, `FUSE_PARALLEL_DIROPS`;
- enable the writeback cache so the kernel coalesces small writes into large
  ones; `fsync` still flushes them, so the policy barrier is unaffected;
- batch the commit protocol: one manifest update per `fsync`, not per `write`;
- respect the gocryptfs 4 KiB block as the AEAD unit; batch 4 KiB blocks into
  larger reads/writes for throughput, but never substitute a larger AEAD extent
  without leaving the wire-compatible format;
- use a fast AEAD (AES-GCM with AES-NI or XChaCha20-Poly1305) and `splice` for
  large reads;
- cache dentries and attributes aggressively (`default_permissions` makes this
  safe), and accept that metadata-heavy work (package installs, `git status`
  on a cold cache) is where FUSE loses, not in bulk I/O.

Expect large sequential I/O to land within a small factor of the backing store
and small-file metadata operations to be several times slower than a kernel
filesystem. Measure on this hardware before promising numbers; the design
should record the measured figure next to the choice.

### When a block fails

gocryptfs is the reference implementation for what a per-block AEAD filesystem
does with damage, and it sets the expectation for our daemon:

- a file is an 18-byte header (version, file id) followed by independently
  encrypted 4 KiB blocks, each with its own 16-byte nonce and 16-byte tag
  (`Documentation/file-format.md`);
- a corrupt block makes a read return `EIO` for every request that touches it.
  The daemon logs the block number, and the rest of the file stays readable
  (`internal/fusefrontend/file.go`, `doRead`);
- a corrupt header makes the whole file `EIO`: the file id is needed to decrypt
  anything, so there is no “rest” to salvage;
- nothing is zero-filled or silently skipped. A recovery tool sees a hole it
  can map: 4 KiB-aligned reads isolate the bad block, and a `ddrescue`-style
  tool copies the rest and leaves the hole behind;
- the failure is per **FUSE request**, not per block. A 128 KiB read that
  crosses one bad 4 KiB block fails as a whole, so a sequential reader that
  issues large reads stops at the gap even though 124 KiB of it were fine. The
  rest is recoverable by re-reading in block-sized pieces, not by the kernel
  retrying;
- detection is all it can do. There is no redundancy inside gocryptfs, so the
  bad block stays bad. `gocryptfs -fsck` enumerates the corrupt files; it does
  not repair them.

That is exactly the gap PAR2 fills: repair the ciphertext block, then let the
AEAD verify it on the next read. It is also why the parity blocks should be
small: the damage unit of the encryption layer is 4 KiB, so a parity block of
64–256 KiB already covers a meaningful run of bad blocks without wasting much
on a single byte flip.

### The performance escape hatch, and why it is not the default

Kernel `fscrypt` on ext4/f2fs gives per-directory keys with no userspace
filesystem in the path, and FUSE passthrough can hand a backing file to the
kernel so reads and writes bypass the daemon. Combined, they would give
near-native speed with kernel-enforced encryption and a daemon that only gates
metadata and the `fsync` barrier — attractive, but:

- fscrypt is per **directory**, not per file, and its names and contents live
  inside a filesystem image, so the "plain ciphertext files a restorer can
  walk" property is lost;
- fscrypt does not exist on btrfs, and the pool is moving to one filesystem per
  device anyway;
- passthrough plus an encrypted backing file needs kernel support that is still
  recent, and whether the `fsync` barrier still reaches the daemon in that mode
  needs verification before it can carry the marker contract.

Keep it as a measured option for a bulk-media rung, not as the default.

### What this means for VMs

`virtio-fs` exports a **plain directory**, not the FUSE view: stacking FUSE on
FUSE costs the file-handle fast path, DAX and a second round of xattr mapping,
as the [VM note](../androidfied-bazzite/microvm-composition.md) records. The consequence for this
design is blunt: **a plain-directory export bypasses the policy point**, so
markers are not enforced for writes that enter through `virtio-fs`. A VM that
needs marker semantics has three options: run the object client inside the
guest (best: markers become an API contract, and only ciphertext crosses the
boundary), accept a stacked FUSE export, or accept that the VM's writes carry
no per-folder guarantee until the host's sync job processes them.

### A bucket front, with WebDAV as a fallback

The durability layer already speaks in blobs: an object id, a version, a
ciphertext digest, K-of-N copies, a PAR2 set, and a verifier that needs no
key. That is enough to expose a bucket API without building a second storage
system. This front sits _beside_ the FUSE mount: clients that speak S3 get an
explicit commit, and clients that only speak WebDAV get a file-shaped facade
over the same objects. The S3 facade MUST call durability directly; it is not
a server in front of a FUSE mount or a WebDAV share, because that would put
VFS write-back and a no-op `fsync` between the client and the ack barrier.
POSIX in VMs is a client concern: `rclone mount s3:` with `--vfs-cache-mode off`
where the barrier matters, or a guest-side object client.

**Fronts are adapters.** The bucket and WebDAV fronts occupy the same position
in the layer table as the FUSE coordinator: they call crypto, durability,
index and key custody, and implement no storage logic of their own. The
no-listener rule above stays true for the FUSE daemon; the bucket service is a
separate unprivileged process with the only inbound socket among the storage
fronts, enabled only for workloads whose declaration allows an object rung. Its parser is fuzzed, its
API is a deliberately small S3 subset, and auth is per workload (mTLS or a
scoped token). Manifests and parity sets are never exposed unauthenticated.

There are **two S3 services**, not one. An internal sync/repair service exposes
per-disk domains and placement, scrub and drain operations to storage peers on
a private network. An external consumer service exposes combined domains and
object CRUD to workloads. Both are adapters over the same durability core; the
external service never exposes manifests, parity or placement controls, and
the internal service is never exposed to VMs or ordinary workloads.

| bucket operation                    | commit / ack boundary                                                                                            | what it returns                                                                                                    |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `PUT key`                           | K durable copies, plus parity for those K under `-fec`, and the manifest publish                                 | `ETag` naming the opaque id and version; `x-quadronegro-acked: K/N` and `x-quadronegro-complete: false` when K < N |
| `GET key`                           | no barrier; verify digest and AEAD tag where the key exists, choose a healthy copy, repair from parity if needed | bytes plus the object's state headers; a bad block fails the request, never zero-fills                             |
| `HEAD` / `LIST`                     | manifest only                                                                                                    | opaque ids, sizes, digests, ack state; no plaintext names in opaque mode                                           |
| `DELETE`                            | manifest retired first; the collector removes copies and parity                                                  | idempotent success                                                                                                 |
| multipart `CompleteMultipartUpload` | the commit boundary, same as `PUT`; parts are staged, never acknowledged alone                                   | same headers as `PUT`                                                                                              |
| `If-Match` / `If-None-Match`        | version compared before the manifest publish                                                                     | 412 on a stale version, so an old client cannot overwrite a newer object                                           |

Policy is a **bucket declaration**, not a marker file: `c<N>`, `ack<K>` and
`fec` are recorded per object version at PUT time, bounded by the workload's
quota and by its permission to lower the ack threshold. An optional per-request
header MAY select a different declared policy, but a client cannot invent one.
Changing the bucket default is not retroactive, exactly as with folder markers.
Bucket version ids map to manifest versions; old versions stay until GC, each
with its own ack and complete state.

Two wire modes must not be conflated:

| mode             | what crosses the wire | keys                                                             | use                                                          |
| ---------------- | --------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------ |
| opaque (default) | already-sealed blobs  | the front holds none; the workload or guest holds the volume key | backup agents and object clients that encrypt for themselves |
| sealing          | plaintext PUT         | the front unwraps the volume master key from key custody         | clients that cannot encrypt; the WebDAV fallback             |

In opaque mode the front is ciphertext-only and the provider threat model is
unchanged; a blob that arrives sealed is copied verbatim. That is the normal
case now: every replica is byte-identical and counted by domain, and naive
cross-storage dedup is an operator error reported by the scrub. In sealing mode
the front sees plaintext, so it is a volume-scoped service, not a
provider-facing bucket; the master key lifetime is the same as a mount's and
revocation is the same per-volume crypto-shred.

WebDAV is the fallback for clients that cannot speak the bucket API. Buckets
or prefixes become collections and objects become resources; implement
`OPTIONS`, `PROPFIND`, `GET`, `HEAD`, `PUT`, `DELETE`, `MKCOL`, `MOVE` and
`COPY`, with `LOCK`/`UNLOCK` optional. Its differences are semantic, not
cosmetic:

- `PUT` is the ack boundary — WebDAV has no `fsync`. Dead properties expose
  `policy`, `acked K/N`, `complete`, `digest`, `parity` and `last-verify`, so a
  client that needs N copies waits for `complete` instead of assuming it.
- WebDAV is plaintext-visible by design: names, mode and timestamps map through
  the composefs-shaped metadata record described above. Keep it behind
  per-workload auth; it is not a bucket a provider can browse.
- `LOCK` coordinates namespace writes only. It does not pin copies or pause
  the background copier, and it is not a durability claim.
- `MOVE` and `COPY` preserve the recorded policy of the object version, as a
  rename across folders does; re-policing is an explicit migration.
- Range `GET` maps to sealed extents; a damaged block fails that range and is
  reported, with repair happening in the durability layer.
- It stays a fallback: no multipart, limited conditionals, no client-selected
  keys, and an authorisation surface worth keeping off hosts that do not need
  it.

Together the fronts make the same promise at different granularities: FUSE
maps it onto `fsync`, the bucket API maps it onto `PUT`, and WebDAV maps it
onto `PUT` plus a property. None of them claims that an unwritten copy, an
unverified block or an unrepaired object exists when it does not.

## Part 2 — the marker contract

### The model

A marker is a **default for objects created after it**, not a property of the
directory that retroactively applies. Every object records its policy at
creation in its manifest entry:

```
policy: {
  copies: 3, effective_target: 1.5, ack: 1, parity: "par2:1%",
  created: ..., correlation_policy: "default"
}
state: {
  version: 7, root: <merkle root>, signature: <signed head>,
  copies_acked: 1, effective_copies: 1.50, complete: false,
  locators: [
    { domain: ..., medium: ..., endpoint: s3://..., tags: [...],
      digest: ..., weight: 0.75 },
    ...
  ],
  parity: [...], surplus: [...], epoch: ..., acked_domains: [...]
}
```

`ack` is the threshold the barrier waits for (the default is `ack = copies`);
`copies_acked` is what was actually durable when the barrier returned. They
are separate fields so a successful write can never be read as claiming that N
copies exist. `effective_target` defaults to `copies` but may be declared lower
as an explicit degraded tier: `1.5` is not `-c2` and must be reported as such.
`version`, `root`, `signature`, `domain`, `endpoint`, `medium`, `tags`,
`weight`, `digest`, `parity`, `surplus` and `epoch` are reserved now even where
the crypto, signing or metadata layers are not built yet; bolting them on later
must not require a manifest rewrite. `effective_copies` is the sum of locator
weights from the tag-correlation rule. `ack` counts physical durable copies,
while `complete: true` requires the effective target as well as the raw locator
count; the background copier is what publishes it.

Consequences, all deliberate:

- changing or deleting a marker never weakens an object that already exists;
- renaming an object into a folder with a different marker does not change its
  recorded policy;
- a restore recreates the object with its recorded policy, and recreates the
  marker in the view for the operator's benefit;
- re-applying a folder's current policy to existing objects is an explicit
  migration command, never a side effect of a marker edit.

### Grammar and validity

| marker                | meaning                                                                                                                                                                               | constraint                                                                                                                                                                |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.quadronegro-c<N>`   | **N** physical copies is the raw target, from distinct domains; the effective target defaults to N and may be declared lower per workload                                             | N is a decimal integer, 1–9, not exceeding the configured endpoint count and the workload's quota; a declared `effective_target` such as 1.5 is an explicit degraded tier |
| `.quadronegro-ack<K>` | acknowledge a write and `sync` after **K** of the N copies are durable; the other N−K are made by the background copier while the object stays `complete: false`                      | K is a decimal integer, 1–9, MUST satisfy 1 ≤ K ≤ N for the effective `-c<N>`; `K = N` is a legal no-op; requires `-c<N>` and is exclusive with `-single`                 |
| `.quadronegro-fec`    | each copy carries a **PAR2 parity set over that copy's ciphertext**, about 1 % of blocks recoverable (~1 % overhead); the acknowledgement waits for parity on the acknowledged copies | a parity configuration MUST exist for the folder's tier                                                                                                                   |
| `.quadronegro-single` | **encryption only**: one encrypted copy, no parity, no replication, no background copy; acknowledged after the local write and manifest are durable                                   | exclusive with `-c<N>`, `-ack<K>` and `-fec` in the same directory, including `-c1`                                                                                       |

Rules:

- The four names are exact and lowercase. A marker is a zero-length regular
  file. Writing content to it MUST fail with `EINVAL`; `chmod` and `chown` on
  it are ignored.
- An unknown `.quadronegro-*` name is ignored with a warning in the audit log;
  a `strict_markers` config makes it a write error instead.
- `-single` alongside `-c<N>`, `-ack<K>` or `-fec` in the same directory is
  invalid, as is `-ack<K>` without an effective `-c<N>` or with K > N:
  creating such a marker MUST fail with `EINVAL`, and the previous policy
  stands. A hand-edited or restored invalid state MUST fail closed: writes in
  that directory return `EIO` until it is corrected, and the audit log names
  the file.
- Lowering the acknowledgement threshold is a policy choice, not an emergency
  fallback. It MUST be declared for the workload (`ack_lower`) and audited; a
  bare `-ack<K>` created by a workload without that permission fails `EPERM`.
- A marker that names an impossible guarantee (N larger than the domains, FEC
  without a parity configuration, K larger than the domains) is accepted if it
  is merely unreachable _now_, and writes fail until K copies are reachable.
  The creation SHOULD warn; the write-time failure is the authority. Note the
  distinction: full N may be unreachable while K is reachable, which is exactly
  what `-ack<K>` exists for.
- Markers are created and deleted atomically (create-then-rename), and the
  daemon MUST `fsync` the marker's directory before the new default applies.

### Why `-single` exists

Some folders hold data that is **already** redundant, hashed or parity
protected: a restic repository, a `par2` archive, a git bundle, an output
already replicated by another tool. Copying or parity-encoding that again
spends storage and CPU to protect bytes that are already protected, and it
makes the outer layer fight the inner one.

So `-single` says: apply the encryption layer, store one copy, and stop. The
engine still records the ciphertext digest, so bitrot is **detected** and
reported — it is simply not repaired locally, because the inner format already
knows how to do that. It also suppresses the background upload and the lazy
parity that a default policy would otherwise schedule; that was the mistake in
the earlier draft, which kept them "best effort".

`-single` is not a silent fallback. A `-c<N>` folder whose domains are missing
fails its writes; the operator writes `-single` to make the downgrade explicit,
and removes it when the domains return.

### Why `-ack<K>` exists, and what it does not claim

SnapRAID's honest shape is the model: a write lands on a data disk and parity
lags until `sync`; nobody claims the new bytes are protected by parity before
that sync ran. The mistake to avoid here is the mirror image — accepting a
write because one replica answered while recording a policy of three copies,
as if the other two existed.

So the default stays `ack = copies`: a `-c3` folder fails `fsync` unless three
domains answered. `-ack<K>` makes a different, explicit purchase:

- the barrier waits for K durable copies, plus parity for those K copies if
  `-fec` is set;
- the manifest records `copies_acked: K`, the domains that answered, and
  `complete: false`; the synthetic xattr says `acked 1/3`, never just three
  copies;
- the durability layer's copier makes up the other N−K copies and their
  parity in the background, publishing `complete: true` only when N distinct
  domains are confirmed;
- the N-copy quota is still charged in full: `-ack<K>` buys write
  availability, not storage savings.

This is the CAP tradeoff made visible. If K−1 domains are also lost before the
copier catches up, the accepted version is gone and no parity can help — that
data loss is the price of the fast barrier, and only `K = N` removes the
window. The operator chooses K per workload, bounded by `ack_lower`, and the
report shows how much data is currently in that window. The marker is not a
silent fallback: if fewer than K domains are reachable, the write still fails
`EIO` and the old version stays committed.

### Inheritance and precedence

- A marker applies to its directory and is inherited by subdirectories that
  have no marker of their own: **nearest ancestor wins**.
- `-c<N>`, `-ack<K>` and `-fec` combine: N copies are the target, K copies are
  acknowledged, and each made copy carries parity over its own ciphertext.
  `-ack<K>` inherited without a `-c<N>` (an ancestor `-single`) is invalid and
  fails closed.
- `-single` replaces an inherited `-c<N>`, `-ack<K>` or `-fec` entirely for new
  objects in its subtree; it never combines with them.
- The root of a managed tree SHOULD carry an explicit marker so the default is
  visible rather than implied.

### What "confirmed" means

The barrier set is where the guarantee is observable. The default:

| operation                   | waits for the policy?                                                                                                         |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `write`, `pwrite`, `writev` | no — buffered, as on any filesystem                                                                                           |
| `O_SYNC` / `O_DSYNC` write  | yes, per write                                                                                                                |
| `fsync`, `fdatasync`        | yes — the primary barrier                                                                                                     |
| `syncfs`                    | yes, for every dirty object in the mount                                                                                      |
| `msync` + `fsync`           | yes; `msync` alone and `munmap` are not barriers                                                                              |
| `close`                     | no by default; a `close_barrier` config MAY make it one                                                                       |
| `rename` + `fsync(dir)`     | the directory barrier waits for the namespace update and for pending commits of objects whose names changed in that directory |

The canonical atomic-replace sequence is therefore: write → `fsync(file)` →
`rename` → `fsync(dir)`. Document it, and make the test suite assert it.

With the default `ack = copies`, waiting for the policy means full commitment.
With `-ack<K>` it means K copies (and their parity), and `fsync` returning is
an honest "accepted at K/N", not a claim that N copies exist. `syncfs` waits
for pending acknowledgements in the mount; it does not wait for the background
copier to finish all N. Callers that need full durability query the synthetic
xattr or wait for a `complete` event exposed by the durability layer.

### The commit protocol

For an object under `-c<N>` with acknowledgement threshold K (default K = N),
`fsync` returns only after all of:

1. every buffered extent is compressed and packed if the folder opts in,
   sealed once with the volume cipher into the staging object, and `fsync`ed;
2. **K** physical durable copies on distinct domains — a local `fsync` for a
   local backend, a completed and verified PUT for an object store, an
   object-locked PUT where immutability is configured. Their correlation
   weights are recorded but do not redefine the ack threshold;
3. with `-fec`, the parity set is computed over the final ciphertext and
   copied with each of those K copies (or recomputed over identical bytes);
   the manifest records the set id and the block hashes;
4. the manifest entry — target N, threshold K, ciphertext digests, the K
   locators actually durable, parity references, and `complete: false` when
   K < N — is written atomically (rename or conditional PUT) and durable.

While K < N, a durable background copier adds the remaining copies with their
own nonces and parity sets, then publishes a new manifest state with
`complete: true` only when N effective copies are confirmed. Its work queue is
restart-safe and its writes are idempotent: a crash leaves the object accepted
at K, not complete, and the scan of incomplete manifests resumes it.

For `-single`, only steps 1 and 4 run: the local object and the manifest. No
copy, no parity, no background job, and no ack marker.

Anything less than K returns `EIO`, leaves the previous manifest version in
place, and leaves the orphaned staging objects to the collector. The order is
not negotiable: data, then parity for the acknowledged copies, then the
manifest that names them; the remaining copies follow, never before it.

### FEC: parity over the ciphertext

`-fec` is not erasure coding for a lost volume. It is **bitrot repair inside a
surviving object**, and its shape follows from that:

- **Order.** Encrypt → object → parity over the ciphertext → manifest. Parity
  over plaintext would leak linear combinations and would need the key to
  check.
- **Two different checks, two different keys.** The AEAD tag is the authenticity
  check and needs the workload key: it says "these bytes were made by the key
  holder for this object, version and segment". The digest is the identity
  check and needs nothing: it says "these are the bytes this object should be".
  Authentication without the key is impossible; identity without the key is the
  point of storing the digest over the ciphertext.
- **Blind verification.** A PAR2 set carries the file size, per-block hashes
  and the set id, so `par2 verify` decides whether an object is intact and
  whether a repair produced the right bytes — without the key and without
  knowing what the bytes mean. That is the property the request asked for: a
  blind restorer can state "this object is correct" and hand it to the key
  holder.
- **Overhead and target.** About 1 % of the object's blocks as recovery
  blocks, targeting 1 % of blocks repairable. The earlier 10 % / 5 % pair was
  aimed at a damage rate these workloads do not have: the flips in question
  are supposed to be very rare. Small objects need at least one recovery
  block, so they are better served by the pack path above than by a PAR2 set
  each. Parity that itself rots is regenerated by the scrub job rather than
  paid for with permanent margin. Beyond 1 %, a copy is the answer.
- **Granularity.** Block size 64–256 KiB keeps one bad byte from condemning
  much data; at 256 KiB, a 1 GiB object has 4096 blocks and needs about 41
  recovery blocks. PAR2's per-file block limit (32768) sets the floor for very
  large objects (past 8 GiB at 256 KiB; 1 TiB needs 32 MiB blocks).
- **What it cannot do.** It cannot reconstruct a deleted or wholly missing
  object: that needs 100 % parity, which costs more than a second copy. It
  cannot repair an object that lost more than the ~1 % budget; it reports the
  object as unrecoverable instead.
- **Scope.** Per object and per copy, next to that copy, in the backing store.
  Because each copy is sealed with its own nonces, its parity set cannot repair
  a different copy; see the nonce section above. The parity files are not part
  of the plaintext view; a synthetic xattr reports their state. Per-folder
  parity sets are possible for sealed cold archives but break per-file
  acknowledgement, so they are a separate, explicit mode.
- **Metadata.** The object id is opaque; the PAR2 packets carry that id, the
  size and the hashes, not the plaintext name. Do not encrypt the parity set —
  that would defeat blind verification — and do not put plaintext names in it.
- **Tooling.** `par2cmdline-turbo` is the mature, multithreaded
  implementation; PAR3 is a newer specification with better hashing but thinner
  tooling. The contract names the properties, not the binary.

### Implementations, and whether to write one

PAR2 is a published format with several independent implementations; PAR3 is
not ready.

| implementation                                                                 | language           | state                                                                                                                                              |
| ------------------------------------------------------------------------------ | ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `par2cmdline-turbo`                                                            | C++                | the performance and compatibility reference: ParPar's SIMD backend, roughly 7× stock `par2cmdline` in published benchmarks                         |
| `libpar2`                                                                      | C++                | the older library behind several tools; usable, not fast                                                                                           |
| `mediactl/par2go`                                                              | Go + cgo-free shim | wraps `par2cmdline-turbo`'s library through `purego`; gets the mature engine without cgo, at the cost of a prebuilt `.so`                          |
| `hobeone/par2engine`, `javi11/gopar-turbo`, `unxed/par2`, `joamag/parchive-go` | Go                 | newer pure-Go engines, some with assembly SIMD for the GF(2^16) loop; maturity varies, so read the tests and the issue tracker                     |
| `Parchive/par3cmdline`, `par3-rs`                                              | C++, Rust          | the PAR3 reference implementation is still in progress and the spec is an alpha draft; `par3-rs` follows the implementation where the two disagree |

Prior art, useful to read but not to depend on:

- **`akalin/gopar`** — the longest-standing pure-Go PAR1/PAR2 implementation and
  a good way to learn the packet layout, but effectively parked: its last push
  was 2021-08-01, with six open issues and five forks. Treat it as a reference
  implementation, not a dependency.

For the erasure-code math rather than the PAR2 container, the mature pieces are
Intel ISA-L and `liberasurecode`/`Jerasure` (C, GF(2^8)), `klauspost/reedsolomon`
(Go, widely used and SIMD-accelerated), and `reed-solomon-simd` (Rust). PAR2's
GF(2^16) is what allows up to 32768 blocks per file; GF(2^8) libraries cap the
shard count far lower, which is why a custom GF(2^8) format would need per-chunk
sets.

So: do not write the codec. Use `par2cmdline-turbo` (directly or through
`par2go`) when performance and format compatibility matter, or a **maintained**
pure-Go engine when a static binary and no cgo matter more. Writing one is
only justified if the container format has to differ from PAR2 — and then the
GF math still comes from a library, and the blind-restorer compatibility the
format was chosen for is lost.

### Copies, shards and domains

A **domain** is a declared storage location promised to fail independently at
the level this pool can actually claim: a distinct physical device (not a
partition), a distinct cloud provider/bucket, or a distinct host. Two copies on
one device are one domain. Two USB disks behind one hub are one domain if the
hub is in the failure model.

This pool is deliberately a **permanently degraded Garage**. The current
Btrfs-RAID1 pool is expected to remain in its present shape indefinitely and
to be **slowly drained** into the new schema; it is a migration source, not a
set of domains to split apart. The Btrfs mechanics of that drain — device
remove, rebalance, ENOSPC on SMR — stay in the pool design notes and are out of
scope for the durability engine. The engine only needs a `migration_source`
domain that is read-only and stops counting toward targets once the drain
begins; the scrub verifies copies out before the source is removed. Separated
hosts are being provisioned but do not exist yet. Storage exchange between devices takes the form of
**S3-compatible endpoints**: a device with one disk exposes that disk as one
domain; a device with several disks may expose per-disk domains for direct
external sync and a combined domain for consumers. A combined domain contains
its members, so it MUST NOT be counted as independent of them.

Independence is graded, not binary, and the weights are an **operator-facing
tag calculation**, not a measured probability. Every `data_dir` has arbitrary
tags — same electrical grid, same controller, same hub, same motherboard,
same host, same provider, `test`, and so on. At placement time, for each
selected locator, count the distinct tags it shares with any other selected
locator (each shared tag counted once per locator) and give it weight
`factor ^ shared_tag_count`, with a conservative default `factor = 0.75`.
No shared tags gives weight 1; two locators in the same `data_dir` are not two
copies at all. So two disks in one hub share one tag and give
`0.75 + 0.75 = 1.5`; the same two also on one controller give
`0.5625 + 0.5625 = 1.125`; sharing three tags gives `0.421875 + 0.421875 =
0.84375`; two hosts with no shared tags give `1 + 1 = 2`.

Weights are properties of the chosen placement set and are recorded per
locator in the manifest; editing tags is a migration/rebalance, never a
retroactive change to an acknowledged object. The guarantee is device-level,
not host-level: a single storage device loss MUST NOT cause immediate data
loss for any policy with K >= 2. `-single` and `-ack1` are the explicit
exceptions by construction. Host loss, power loss, or a shared grid/hub/controller
loss still takes correlated domains. A shortfall against `effective_target` is
reported by the scrub; it cannot be repaired by pretending the copies are
independent.

Production today expects the **1.5 tier**, not 2.0: two same-host disks satisfy
a declared `effective_target: 1.5` and no more. Reaching 2.0 needs the
provisioned hosts or a remote provider. For tests, several fake `data_dir`s may
be created on lesser devices; they carry the `test` tag and MUST NOT count
toward production targets — they exist to exercise placement, rebalance and
the correlation calculation.

- `-c<N>` requires **N effective copies** from distinct domains per object;
  placement MUST NOT put two copies on one domain, including when the second
  copy is made later by the background copier rather than at the barrier. Raw
  locator count and effective count are both reported.
- `-ack<K>` lowers only the barrier, never the target: the copier still places
  N copies, and the quota is charged for N. Ack means _at least_ K; surplus
  copies from a rebalance are harmless and never counted against N.
- The scrub follows Garage's multi-HDD rebalance: write and verify the new copy
  in its target domain, publish it in the manifest, then delete a surplus copy
  from the most-filled domain only after the destination is acked. A crash in
  between leaves an extra copy, never a missing one. It stops when the
  **effective** target is met, not merely the raw locator count; too few
  effective copies is the correctness failure, too many is a capacity signal.
- `-fec` does not spread a copy across domains: the parity set lives with its
  object, and the _copies_ are what cross domains. That is the whole difference
  from erasure coding, and it is why a lost domain costs the object and its
  parity together. Copies are byte-identical, so the parity set is copied too.
- Storage overhead is about N × 1.01 for `-c<N> -fec` (N × 1.00 for a tiny
  object, where the minimum one recovery block is a larger fraction), N ×
  1.00 for `-c<N>`, and 1.00 for `-single`. Bound N and the parity ratio with
  a per-folder and per-workload quota, and reject markers that exceed it.

### Failure semantics

| situation                                                               | behaviour                                                                                                                                                                                                                    |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| one domain offline while K < N                                          | with the default K = N, `fsync` fails `EIO` after `commit_timeout` and the old version stays committed; with `-ack<K>`, it returns `accepted K/N` and the manifest stays `complete: false` until the copier finishes         |
| one device lost, K >= 2                                                 | no immediate data loss: at least one other declared device holds an identical, verified copy; the scrub restores N. This is the only device-level guarantee; a host, controller or hub loss can still take all local domains |
| fewer than K domains reachable                                          | writes fail `EIO`/`ENOSPC` even with `-ack<K>`; the marker stays, so the guarantee is restored when capacity returns                                                                                                         |
| scrub cannot make up the remaining copies                               | the object stays accepted at K, is reported as drift after a threshold, and is never silently promoted to `complete: true`                                                                                                   |
| the acked copy is lost before the scrub finishes                        | the accepted version is unrecoverable — the CAP tradeoff `-ack<K>` chooses; only K = N removes that window                                                                                                                   |
| `commit_timeout` expires                                                | `EIO`; the commit stays pending and retryable; a hung USB or SMR device cannot stall `fsync` forever                                                                                                                         |
| crash mid-commit                                                        | the manifest was not published; the previous version is intact; staging objects are collected                                                                                                                                |
| parity write fails                                                      | the whole `fsync` fails; a partial parity set is never acknowledged                                                                                                                                                          |
| bitrot inside the parity budget                                         | the block is detected on read or scrub, repaired from parity, and the repair is verified against the block hashes                                                                                                            |
| bitrot beyond the parity budget                                         | reported as unrecoverable; only another copy can restore the object                                                                                                                                                          |
| object deleted or entirely missing                                      | parity cannot help; only a copy restores it                                                                                                                                                                                  |
| copy later diverges                                                     | the manifest hash decides; the failing copy is ignored, repaired, and reported                                                                                                                                               |
| two locators claim different domains but resolve to one physical extent | a backend deduplicated across promised domains; report too few domains and re-place a copy; identical ciphertext alone is never a fault                                                                                      |
| marker invalid or contradictory                                         | `EIO` until corrected; never a silent downgrade                                                                                                                                                                              |

### Verification and observability

- A **read-only synthetic xattr** on each object reports its recorded policy,
  `acked K/N` and `complete` state, per-copy states, parity state, last
  verification time and last repair. `setxattr` on it returns `EPERM`. A
  directory's xattr reports the effective inherited policy.
- A `verify` job walks markers and manifests and reports **drift**: objects
  accepted at K whose remaining copies are still missing after a threshold,
  objects whose actual copies or parity are below their recorded policy,
  objects whose policy no longer matches the folder default, and objects whose
  parity set is itself damaged. An accepted-at-K object older than the
  threshold is a reportable event, not a silent success.
- `par2 verify` is the blind check: it needs the object and the parity set, not
  the key, and its output is quotable in an incident report.
- Three checks are reported separately, because they answer different
  questions: the **digest** matches (identity, no key needed), the **AEAD tag**
  verifies (authenticity, key needed, on read), and the **parity** can repair
  the object (bitrot, no key needed). A fourth fact is not a check but a state:
  how many of the N target copies are actually durable. A report that collapses
  these hides which guarantee is actually missing.
- Metrics: `fsync` latency by policy and ack threshold, pending commits, failed
  commits by reason, objects accepted at K, time to complete the remaining
  copies, bytes written per domain, repaired blocks, collapsed domains,
  unrecoverable objects.

### Security of the markers themselves

- A workload can only change the default for folders it can write. It can
  choose `-single` (and so lower its own guarantee) only if its declaration
  allows `single_ack`, and `-ack<K>` with K < N only if it allows `ack_lower`;
  otherwise the marker create fails `EPERM`. It can never weaken another
  workload's objects, because policy is recorded per object.
- A workload that sets a high N or a large parity ratio spends storage, so N,
  the ratio and the overhead product are bounded per workload by quota.
- Marker creation, deletion, parity set creation and every rejected invalid
  state are audited with the workload identity and the effective policy.
- The marker path is resolved with the same `openat2` rules as any other
  request; a symlinked or `..`-relative marker is rejected.
- Markers are metadata, never keys. A folder's key scope is configuration, not
  a file a workload can edit.
- Parity over ciphertext is safe to store next to the ciphertext: it is a
  linear combination of pseudorandom blocks. Do not store a plaintext parity
  set, and do not let the object id leak the name.

### Examples

| folder                   | markers                                 | what an `fsync` means                                                                                                              |
| ------------------------ | --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `media/films`            | `.quadronegro-c2`                       | durable on two declared domains; no parity                                                                                         |
| `media/films/archive`    | `.quadronegro-c2` + `.quadronegro-fec`  | two copies, each with ~1 % parity over its own ciphertext, all durable                                                             |
| `work/inbox`             | `.quadronegro-c3` + `.quadronegro-ack1` | accepted at one durable copy, reported `acked 1/3` until the copier finishes; loss of that first copy before then is unrecoverable |
| `work/scratch`           | `.quadronegro-single`                   | one encrypted local copy and manifest; no copy, no parity, no upload                                                               |
| `restic-repo`            | `.quadronegro-single`                   | already content-addressed and self-checking; encrypt once, store once                                                              |
| `work/scratch/important` | `.quadronegro-c3`                       | overrides the inherited `-single`: three copies before ack                                                                         |

### Tests the contract needs

- crash injection between each pair of commit steps, asserting the old version
  survives and no partial copy or parity set is acknowledged;
- one domain removed during `fsync`, asserting `EIO` at the timeout and an
  intact previous version;
- one domain removed with `-ack1` on a `-c3` folder, asserting `fsync` returns
  `acked 1/3`, the manifest is marked incomplete, and `EIO` comes only when K
  itself is unreachable;
- crash during the background copier's work, asserting the accepted object
  stays readable and the copier resumes to `complete: true` on restart;
- `commit_timeout` under `-ack<K>`, asserting the barrier returns at K and the
  remaining copies are retried rather than forgotten;
- `-c<N>` with N greater than the endpoint count or the reachable effective
  count, asserting failure and the error text;
- two correlated same-host domains, asserting the effective count is 1.5, not
  2, and that the scrub places another copy before reporting `complete: true`;
- inject a bad byte inside the parity budget, asserting detection, repair and
  post-repair verification; inject damage beyond the budget, asserting the
  object is reported unrecoverable rather than silently served;
- delete an object, asserting parity does not pretend to restore it and the
  report says a copy is required;
- verify and repair with no key available, asserting the blind path works and
  the result is bit-identical;
- two domains holding byte-identical copies, asserting they count as two
  domains and that a forced provider-side collapse is reported as too few
  domains and re-placed by the scrub;
- a rebalance of `-c2 -ack1`, asserting three copies exist temporarily and the
  surplus one is deleted only after the destination copy is verified, acked and
  named in the manifest;
- loss of one device with K >= 2, asserting the surviving verified copy serves
  reads and the scrub restores N; loss of the only acked copy under `-ack1`,
  asserting the documented window is real;
- compress a text corpus, asserting the plaintext pack shrinks and the sealed
  object does not; pack hundreds of sub-64 KiB files, asserting one object and
  a manifest directory, and measure the rewrite cost of changing one file;
- round-trip a packed tree with modes, uid/gid, nanosecond times, symlinks,
  hard links, device nodes and xattrs, asserting the composefs-shaped metadata
  record restores them while ctime is freshly set by the restore;
- a metadata-only operation such as `chmod`, asserting it does not return until
  its metadata object has reached its own ack barrier;
- build the same tree as a zstd SquashFS and an EROFS image, asserting the
  image is one sealed blob with deduplicated plaintext, that a content change
  produces a new version and that open readers keep the old version until the
  manifest commit publishes the new one;
- convert a real Minecraft world with zlib, raw and LZ4 chunks and an external
  `.mcc`, build the EROFS image, restore it, and assert NBT-equivalent chunks,
  valid sector tables and no stale `session.lock`; feed a decompression bomb
  and assert the converter rejects it within its limits;
- damage the parity set itself, asserting the report distinguishes "object
  damaged" from "parity damaged";
- marker edited while a writer is open, asserting the writer keeps its recorded
  policy;
- `rename` across folders with different markers, asserting the recorded policy
  does not change;
- invalid marker combination, asserting `EINVAL` on create and `EIO` on write
  after a hand edit;
- `commit_timeout` with a stalled backend, asserting `fsync` returns rather
  than hangs;
- bucket `PUT` under `-ack1` on a `-c3` policy, asserting the response says
  `acked 1/3`, the object is listed as incomplete, and a later HEAD shows
  `complete: true` after the copier runs;
- stale `If-Match` and replayed multipart complete, asserting 412 and no
  manifest publish; aborted multipart leaves no acknowledged object;
- a corrupted copy served through the bucket API, asserting GET repairs or
  fails the range rather than serving bad bytes;
- WebDAV `PUT` plus `PROPFIND`, asserting the dead properties match the bucket
  headers, `MOVE` preserves the recorded policy, and locks do not pause the
  background copier;
- the FUSE daemon itself, asserting it opens no listening socket while the
  bucket service accepts only authenticated per-workload requests;
- throughput with and without the writeback cache, and with 128 KiB versus
  1 MiB requests, recorded next to the design;
- parity cost measured for a 1 GiB object at 256 KiB blocks: creation time,
  verify time, repair time.

## Part 3 — implementation inventory and reuse

Findings from checking the actual libraries, licences and extension points
rather than assuming that a name in an ecosystem implies a usable component.

### Language and library choices

**Go is the safer first implementation language.** The pieces already cited in
this design are Go programs, and the libraries below are maintained and widely
deployed:

| need               | Go choice                                                                                    | note                                                                                                                 |
| ------------------ | -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| FUSE front         | `github.com/hanwen/go-fuse/v2`                                                               | rclone's `mount2` pins v2.11.0; gocryptfs master uses v3. Battle-tested. `bazil.org/fuse` is rclone's older `mount`. |
| AEAD / KDF         | `golang.org/x/crypto` (`chacha20poly1305`, `hkdf`, `argon2`, `nacl/secretbox`), `crypto/aes` | stdlib-adjacent; use gocryptfs's format as test vectors.                                                             |
| zstd               | `github.com/klauspost/compress`                                                              | rclone depends on it; SIMD, maintained.                                                                              |
| packs / metadata   | `modernc.org/sqlite` (no cgo) or `mattn/go-sqlite3` (cgo, mature)                            | composefs-shaped metadata is the prior art; our record is our own, not SQLar.                                        |
| S3 client / server | `github.com/minio/minio-go/v7`; `github.com/rclone/gofakes3`                                 | both are rclone dependencies.                                                                                        |
| WebDAV server      | `golang.org/x/net/webdav` is minimal; `emersion/go-webdav` is more complete                  | rclone ships its own server; treat WebDAV as a fallback surface.                                                     |
| PAR2               | `par2cmdline-turbo` via `mediactl/par2go` (purego)                                           | mature engine; pure-Go alternatives vary in maturity.                                                                |
| chunking           | `github.com/restic/chunker`                                                                  | restic is the reference for packs and index rebuild.                                                                 |

`klauspost/reedsolomon` is excellent but GF(2^8) with a ~256-shard ceiling; it
is not a drop-in for PAR2's 32768-block GF(2^16) sets. Keep the PAR2 engine.

**Rust** gives stronger typed nonce/policy invariants but a thinner ecosystem:
`fuser` or `polyfuse` for FUSE; RustCrypto `chacha20poly1305`, `aes-gcm`,
`hkdf`, `aes-kw`, `sha2`, or `ring` for crypto; the `zstd` crate (libzstd
binding — `ruzstd` is decoder-only); `rusqlite`/`sqlx` for packs; `object_store`
or the official `aws-sdk-s3` for buckets. S3 server and WebDAV crates are much
less battle-tested than the Go options, and there is no production PAR2 encoder
crate (`par3-rs` is in progress); `reed-solomon-simd` carries the same shard-cap
caveat. Rust would need a C/Go parity helper or a different repair format, which
is the main reason to pick Go for the first cut.

rclone's own `go.mod` confirms the reuse value: `bazil.org/fuse`,
`hanwen/go-fuse/v2`, `winfsp/cgofuse`, `minio-go/v7`, AWS SDK v2 S3,
`rclone/gofakes3`, `rfjakob/eme`, `golang.org/x/crypto`, `klauspost/compress`,
`a1ex3/zstd-seekable-format-go`, `zeebo/blake3`/`xxh3`, plus a very large set of
provider SDKs. Reuse the libraries; the whole binary is a large parser surface
and conflicts with the 'small and boring' constraint.

### gocryptfs as a source of code

gocryptfs is MIT-licensed, so copying code is permitted with the notice. Its
useful code is under Go `internal/` packages, so it is **not importable** from
another module: reuse means copying or forking, not `go get`. Its security was
audited by Defuse.ca in 2017; that is a real differentiator against rclone
`crypt`, though the audit is old and is not a certificate of the current tree.
Wire compatibility needs the name transform as well as the content code: EME
names, `diriv`, long names and encrypted symlink targets are part of the
format. The FUSE front is independent: copying `internal/fusefrontend` is
optional and only worth it if it beats the chosen `go-fuse` front; the chosen
FUSE binding does not change the ciphertext format.

- Reusable almost directly: `internal/contentenc` (`file_header.go`,
  `content.go`, `intrablock.go`, `offsets.go`) and the file-format notes for the
  18-byte header, 4 KiB blocks and per-block nonce/tag; `internal/stupidgcm` and
  `internal/cryptocore` for AEAD and HKDF/nonce handling; and the largest chunk,
  `internal/fusefrontend` (`node.go`, `file.go`, dir ops, `file_setattr.go`,
  `node_xattr.go`, `file_lock.go`, `dircache.go`, `node_prepare_syscall.go`) for
  permission checks, name resolution, symlinks/hardlinks/devices, xattrs, long
  names and concurrency locks. `internal/nametransform`, `syscallcompat` and
  `openfiletable` are useful helpers. The EIO-per-corrupt-block and `-fsck`
  semantics are the reference for our read path.
- Not reusable: the `fsync` passthrough (the ack coordinator is new code),
  durability sidecars, archive and metadata layers, buckets/WebDAV and all
  policy work. `-sharedstorage` disables hard links and uses byte-range locks,
  which is a warning for multi-mount access. Copying the FUSE frontend also
  commits us to go-fuse v3 while rclone pins v2.

### rclone as components

There are two different reads of 'make it an rclone component': reuse the
shipped backends/commands by configuration, or write new parts as rclone
backends. The first is easy; the second is a fork/plugin decision.

Backends self-register in `init()` through `fs.Register`; the stock binary
imports `backend/all/all.go`. New parts can be built in, kept out-of-tree
(supported on all platforms), or loaded as Go plugins from `$RCLONE_PLUGIN_PATH`
with the `librcloneplugin_KIND_NAME.so` naming pattern. Plugins must be built
against the **exact rclone version and toolchain** and are supported only on
Linux/macOS. So 'rclone component' means owning a rclone-adjacent build.

| drafted part               | closest rclone piece                                             | effort      | gap                                                                                                                                                                                                 |
| -------------------------- | ---------------------------------------------------------------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| FUSE mount front           | `rclone mount` / `mount2`                                        | easy        | exists, but VFS writeback happens on close plus `--vfs-write-back` and `Fsync` is a no-op; client for the S3 facade, never the enforcement point                                                    |
| bucket API front           | our own SigV4 subset server; `rclone serve s3` as reference only | medium      | `serve s3` is marked Experimental in current rclone docs; completion via an rclone server means 'reached the remote', not 'K copies', and has no ack headers                                        |
| WebDAV fallback            | `rclone serve webdav`                                            | easy        | exists; custom dead properties need code changes                                                                                                                                                    |
| provider adapters          | dozens of backends over `minio-go` and provider SDKs             | easy        | rclone's strongest reuse value                                                                                                                                                                      |
| per-file compression       | `compress` backend, gzip/zstd (zstd levels 0–4)                  | easy–medium | per-file, appends an extension, no cross-file dedup or image container                                                                                                                              |
| splitting large files      | `chunker` backend                                                | easy–medium | size-based split; no per-block AEAD, manifest, or full listing support                                                                                                                              |
| crypto block format        | `crypt` backend                                                  | medium–hard | one password-derived key per remote; deterministic EME names; SecretBox over 64 KiB chunks with a per-file nonce incremented per chunk; no per-volume key daemon, no gocryptfs wire format, no PAR2 |
| copies + ack + manifest    | `union` with `all` create policy, `bisync`, `hasher`             | hard        | `union` has no quorum, ordering, atomicity or fsync barrier; `bisync` is eventual per run; `hasher` caches hashes only                                                                              |
| index / manifest authority | `hasher`, deprecated `cache`                                     | medium–hard | both are caches; no derivable manifest/version graph                                                                                                                                                |
| key custody                | config encryption (obscured password)                            | hard        | static-key AES-CTR obfuscation, config/env passwords; no volume-key daemon, TTL or crypto-shred hook                                                                                                |
| atomic commit              | `moveto`/rename inside one backend                               | hard        | no cross-backend atomic act or data→parity→manifest ordering                                                                                                                                        |
| PAR2 verify/repair         | `check`, `cryptcheck`, `hasher`                                  | medium–hard | detection and hash caching, not keyless bitrot repair                                                                                                                                               |
| metadata parity            | metadata flags/backends, `crypt` forwarding                      | medium–hard | partial; not gocryptfs-level xattrs or our composefs-shaped record                                                                                                                                  |
| image / Minecraft modes    | nothing                                                          | hard        | bespoke builder/converter code, even if exposed behind a backend                                                                                                                                    |

The asymmetry is the point: fronts and provider adapters save real work, while
durability, custody, commit and policy are exactly where rclone has no
equivalent. Use rclone as a library/toolbox and as the mature **client** of our
S3 facade, not as the engine. `rclone serve webdav` is older and is not marked
Experimental, but WebDAV lacks the version and conditional-PUT semantics the
facade wants; `serve s3`, `serve nfs` and `nfsmount` are Experimental, and the
NFS servers need VFS caching for writes. Implement the small S3 subset ourselves.

### The durability layer and rclone

The anti-error-by-redundancy layer fares well **only when it is the component
that terminates writes**. The primary shape is our own S3 facade calling
durability directly, with rclone as the client. If a rclone backend (`fs.Fs`) is
also implemented, it must terminate writes there too — it is not a layer behind
`rclone mount`'s VFS.

The buffering hazard is concrete. With `--vfs-cache-mode writes`/`full`, rclone
accepts a write into a local temp file and uploads on close; `fsync` is a no-op
that returns success without flushing. Retries and `--vfs-write-back` can keep
that data alive after a backend starts refusing writes, so the caller may never
see the failure, or sees it long after acknowledging the write. If the
durability backend is behind that cache, it cannot enforce anything.

Rules for this stack:

- Put the ack boundary at the backend operation: `Put`/`Update` (and multipart
  `CompleteMultipartUpload` where supported) blocks until K copies, parity for
  those K and the manifest publish; anything less is an error at that call, not
  a deferred upload.
- Use `--vfs-cache-mode off`, or no VFS at all, on any path that claims the
  policy. Otherwise the mount is the pilot rung with no honest barrier.
- Make staging idempotent: fresh file id per version, content-addressed staging
  objects, atomic manifest publish, retries bounded by `commit_timeout`, and a
  collector for orphans. A retry must not create a second accepted version.
- Fail closed when fewer than K domains answer: return the error immediately.
  If work must be queued, queue it inside the durability layer and leave the
  object `complete: false`; do not let an upper layer silently absorb it.
- On reads, verify digest/AEAD and choose a healthy copy; disable stale VFS
  caching (`full` can serve cached bytes after a backend failure).
- Carry policy and ack state in backend config/object metadata and `rc`/stats
  counters, not marker files in the cipherdir. Implement `fs.Features` honestly
  so rclone does not assume hashes, versions or metadata the layer lacks.

`union` with `create=all` is not a substitute: it writes to several upstreams
but gives no quorum, ordering or atomic manifest commit. `bisync` is run-driven
eventual sync. Neither is an ack layer.

| facade                                          | ack fidelity                                                            | verdict                                                                                     |
| ----------------------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| our S3 subset server over durability            | highest: `PUT` is the commit with no VFS in the way                     | **primary facade** — implement SigV4, ETags, multipart completion and ack headers ourselves |
| direct Go object client / library               | highest: no VFS semantics in the way                                    | best semantics for co-located workloads                                                     |
| rclone backend (`fs.Fs`) wrapping the providers | high for CLI/`copy`; moderate under a mount unless the VFS cache is off | optional second facade; `Put` must block, fail and report state                             |
| `rclone serve s3`                               | not the ack boundary: Experimental and still subject to cache mode      | reference only; do not carry the contract on it                                             |
| `rclone mount`                                  | low: `fsync` no-op and write-back buffering                             | client of the S3 facade with `--vfs-cache-mode off`; never the enforcement point            |

Ordering matters: archive → crypto → durability → providers. `compress` and
`chunker` wrappers must see plaintext before durability, and if gocryptfs-format
ciphertext is required, rclone's `crypt` backend cannot be the crypto layer —
the sealing has to be ours. `rclone compress` is itself marked experimental
upstream, so it is a pilot only.

## Open questions

1. PAR2 or PAR3? PAR2 is the mature choice; PAR3's better hashing is only worth
   it if a maintained implementation exists for the target platforms. At a 1 %
   target, container overhead (file id, hashes, packet headers) matters more
   than the hash choice; measure it on a packed object.
2. Is 1 % fixed, or does a workload get a 2 % margin for parity that rots?
   Fixed 1 % with scrub-time regeneration is the default; a per-folder ratio
   is more to get wrong, and the old 10 % / 5 % pair is not coming back.
3. Per-object parity sets are the default; is a per-folder set worth building
   for sealed cold archives, given it breaks per-file acknowledgement?
4. Does `-single` still allow a workload's _own_ upload (for example a
   restic push), or does it forbid the engine from touching the data at all?
   The clarification says no engine copies; the workload's own tools are
   outside the engine and unaffected.
5. Is `-c1` allowed as distinct from `-single`, or is it rejected as a
   confusing synonym? The difference is real — `-c1` still makes the engine
   place and manage one copy, `-single` does not — but the value is low.
6. Should parity sets be visible in the plaintext view (a `.par2` file the
   workload can see) or only in the backing store with a status xattr? Hiding
   them is cleaner and prevents a workload from damaging its own repair data.
7. What is the measured throughput floor below which a workload is moved to
   the plain-LUKS or fscrypt rung, and who decides?
8. Does `-ack<K>` wait for parity on all N copies instead of the K acked ones?
   This note chooses K, because making the other copies is background work;
   waiting for all N parity sets would put the slowest domain back on the
   write path.
9. Which gocryptfs volume cipher is the default? AES-GCM with AES-NI is the
   conservative choice; XChaCha20-Poly1305 is for CPUs without AES. The cipher
   is chosen at volume init and applies to the whole cipherdir; there is no
   per-copy nonce rule left.
10. What are the pack threshold and frame granularity per workload? Start at
    64 KiB packs of about 1 MiB and measure rewrite cost on config and
    mail-like trees before enabling packing by default.
11. Should the bucket front default to opaque blobs or front-sealed plaintext?
    This note chooses opaque, with sealing only for workloads that cannot
    encrypt themselves; the WebDAV fallback needs the sealing mode.
12. Is the WebDAV parser worth its surface at all? Keep it behind a per-rung
    switch and drop it if no client actually needs the fallback.
13. SquashFS or EROFS for the hand-enabled image mode? SquashFS is the
    portable default; EROFS needs newer kernels for the dedup and zstd
    features that justify it, so measure both on the target hosts.
14. Is the Minecraft-specific converter worth maintaining? Keep it only while
    the measured image saving exceeds the cost of tracking chunk-format
    changes, and drop it if a generic image mode gets close.
15. Go or Rust for the engine? Go is the first cut: its FUSE, zstd, S3, SQLite
    and PAR2 options are mature; Rust's typed nonces are attractive but its
    PAR2 and WebDAV ecosystem is thin.
16. If rclone is in the stack, is the durability layer a backend or an S3
    facade? This note chooses our own S3 facade as primary and rclone as its
    client; an `fs.Fs` backend is optional. Never put the contract behind a
    write-back VFS cache or an rclone server marked Experimental.

## Status

Draft design note, revised for separated acknowledgement, 1 % ciphertext FEC,
gocryptfs wire-compatible crypto, straight verified copies counted by domain,
a permanently degraded Garage device model with scrub-owned rebalance, composefs-shaped
metadata committed through its own slow ack barrier, and an S3 facade over
durability with rclone as the client. The sharing comparison is grounded in the
virtiofsd, libkrun and FUSE material cited in the
[VM note](../androidfied-bazzite/microvm-composition.md); the marker contract is new. No daemon was
built, no marker was exercised, no device domain was created, and no host was
queried.
