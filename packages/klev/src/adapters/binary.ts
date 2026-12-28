import type {
  KlevAdapter,
  KlevCandidatePoint,
  KlevCleaveOperation,
  KlevCleavePointRule,
} from '../schemas.js';

export type KlevBinaryFormat = 'auto' | 'raw' | 'mp3' | 'mp4' | 'custom';

export interface KlevBinaryCandidateMetadata {
  boundaryKind:
    | 'mp3_frame'
    | 'iso_box'
    | 'byte_marker'
    | 'aligned_offset';
  boxType?: string;
  boxSize?: number;
  markerLabel?: string;
  alignmentBytes?: number;
}

export interface KlevBinaryMarkerSpec {
  /**
   * Byte sequence to match (e.g. H.264/H.265 Annex-B NAL start code `[0x00, 0x00, 0x00, 0x01]`,
   * Ogg page `'OggS'`, WebM EBML Cluster `[0x1f, 0x43, 0xb6, 0x75]`, etc.).
   */
  sequence: Uint8Array | readonly number[];
  /**
   * Tag added to matched candidate points (defaults to `'sync_marker'`; use `'keyframe'` for video keyframes).
   */
  tag?: string;
  label?: string;
}

export interface KlevBinaryAdapterOptions<TFragment = Uint8Array> {
  /**
   * Container/media format detection mode:
   * - `'auto'` (default): detects ISO BMFF/MP4 boxes or MPEG/MP3 frames automatically, plus any configured `markers` and `alignmentBytes`.
   * - `'mp3'`: scans MPEG audio frame sync boundaries (respecting ID3v2 headers).
   * - `'mp4'`: walks top-level ISO BMFF container boxes (`ftyp`, `moov`, `moof`, `mdat`, etc.).
   * - `'raw'` / `'custom'`: relies only on `markers`, `alignmentBytes`, or custom `discoverBoundaries`.
   */
  format?: KlevBinaryFormat;
  /**
   * Byte alignment granularity for raw binary or PCM audio buffers (e.g. `4` for 16-bit stereo PCM, `512` for disk sectors).
   */
  alignmentBytes?: number;
  /**
   * Custom byte-sequence sync markers (e.g. H.264 Annex-B NAL start codes, WebM clusters, custom packet headers).
   */
  markers?: readonly KlevBinaryMarkerSpec[];
  /**
   * Optional custom boundary discovery hook for specialized binary formats.
   */
  discoverBoundaries?: (
    bytes: Uint8Array,
  ) => readonly KlevCandidatePoint<KlevBinaryCandidateMetadata>[];
  /**
   * When true, `cleave` copies each slice (`bytes.slice(start, end)`) instead of returning
   * a zero-copy view (`bytes.subarray(start, end)`). Defaults to `false`.
   */
  copySlices?: boolean;
  /**
   * Optional entity-specific cleave function override (e.g. wrap each slice with container headers
   * or return a custom chunk object).
   */
  cleave?: KlevCleaveOperation<Uint8Array, TFragment>;
  /**
   * Override the default cleave point selector rules for this adapter.
   */
  defaultRules?: readonly KlevCleavePointRule<Uint8Array, KlevBinaryCandidateMetadata>[];
}

function toUint8Array(seq: Uint8Array | readonly number[]): Uint8Array {
  return seq instanceof Uint8Array ? seq : Uint8Array.from(seq);
}

function isAsciiFourCC(bytes: Uint8Array, offset: number): boolean {
  for (let i = 0; i < 4; i++) {
    const b = bytes[offset + i]!;
    if (b < 0x20 || b > 0x7e) {
      return false;
    }
  }
  return true;
}

function readAsciiFourCC(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset]!,
    bytes[offset + 1]!,
    bytes[offset + 2]!,
    bytes[offset + 3]!,
  );
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) >>> 0) +
    (bytes[offset + 1]! << 16) +
    (bytes[offset + 2]! << 8) +
    bytes[offset + 3]!
  );
}

/**
 * Parses an ID3v2 header at offset 0 (if present) and returns its total byte length
 * so MP3 frame scanning never cuts inside ID3v2 metadata.
 */
function getId3v2HeaderLength(bytes: Uint8Array): number {
  if (
    bytes.byteLength >= 10 &&
    bytes[0] === 0x49 && // 'I'
    bytes[1] === 0x44 && // 'D'
    bytes[2] === 0x33 && // '3'
    (bytes[6]! & 0x80) === 0 &&
    (bytes[7]! & 0x80) === 0 &&
    (bytes[8]! & 0x80) === 0 &&
    (bytes[9]! & 0x80) === 0
  ) {
    const syncsafeSize =
      ((bytes[6]! & 0x7f) << 21) |
      ((bytes[7]! & 0x7f) << 14) |
      ((bytes[8]! & 0x7f) << 7) |
      (bytes[9]! & 0x7f);
    const hasFooter = (bytes[5]! & 0x10) !== 0;
    const total = 10 + syncsafeSize + (hasFooter ? 10 : 0);
    return total < bytes.byteLength ? total : 0;
  }
  return 0;
}

function isValidMpegAudioHeader(bytes: Uint8Array, offset: number): boolean {
  if (offset + 4 > bytes.byteLength) {
    return false;
  }
  const b0 = bytes[offset]!;
  const b1 = bytes[offset + 1]!;
  const b2 = bytes[offset + 2]!;
  if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) {
    return false;
  }
  const versionBits = (b1 >> 3) & 0x03;
  const layerBits = (b1 >> 1) & 0x03;
  const bitrateIdx = (b2 >> 4) & 0x0f;
  const sampleRateIdx = (b2 >> 2) & 0x03;
  if (versionBits === 1 || layerBits === 0 || bitrateIdx === 15 || sampleRateIdx === 3) {
    return false;
  }
  return true;
}

/**
 * Scans an MPEG audio (MP3) binary buffer for valid MPEG frame sync boundaries,
 * skipping any leading ID3v2 metadata tag so cuts never land mid-header or mid-frame.
 */
export function findMp3FrameBoundaries(
  bytes: Uint8Array,
): KlevCandidatePoint<KlevBinaryCandidateMetadata>[] {
  const points: KlevCandidatePoint<KlevBinaryCandidateMetadata>[] = [];
  const len = bytes.byteLength;
  const startOffset = getId3v2HeaderLength(bytes);

  if (startOffset > 0 && startOffset < len) {
    points.push({
      position: startOffset,
      tags: ['mp3_frame', 'frame_boundary', 'media_boundary', 'id3v2_end'],
      label: 'id3v2_end',
      metadata: { boundaryKind: 'mp3_frame' },
    });
  }

  for (let i = startOffset; i + 4 <= len; i++) {
    if (isValidMpegAudioHeader(bytes, i)) {
      if (i > 0 && i !== startOffset) {
        points.push({
          position: i,
          tags: ['mp3_frame', 'frame_boundary', 'media_boundary'],
          label: 'mp3_frame',
          metadata: { boundaryKind: 'mp3_frame' },
        });
      }
      i += 3;
    }
  }

  return points;
}

/**
 * Walks top-level ISO BMFF container boxes (MP4, MOV, M4A, fMP4) so cuts align
 * strictly on container box boundaries (`ftyp`, `moov`, `moof`, `mdat`, `free`, etc.).
 */
export function findIsoBmffBoxBoundaries(
  bytes: Uint8Array,
): KlevCandidatePoint<KlevBinaryCandidateMetadata>[] {
  const points: KlevCandidatePoint<KlevBinaryCandidateMetadata>[] = [];
  const len = bytes.byteLength;
  let offset = 0;

  while (offset + 8 <= len) {
    const rawSize = readUint32BE(bytes, offset);
    if (!isAsciiFourCC(bytes, offset + 4)) {
      return [];
    }
    const boxType = readAsciiFourCC(bytes, offset + 4);

    let boxSize: number;
    if (rawSize === 0) {
      boxSize = len - offset;
    } else if (rawSize === 1) {
      if (offset + 16 > len) {
        return [];
      }
      const hi = readUint32BE(bytes, offset + 8);
      const lo = readUint32BE(bytes, offset + 12);
      boxSize = hi * 0x100000000 + lo;
    } else if (rawSize >= 8) {
      boxSize = rawSize;
    } else {
      return [];
    }

    const nextOffset = offset + boxSize;
    if (nextOffset > len || boxSize <= 0) {
      return [];
    }

    if (offset > 0) {
      points.push({
        position: offset,
        tags: ['iso_box', 'box_boundary', 'media_boundary', `box:${boxType}`],
        label: `box:${boxType}`,
        metadata: {
          boundaryKind: 'iso_box',
          boxType,
          boxSize,
        },
      });
    }

    offset = nextOffset;
  }

  return offset === len ? points : [];
}

/**
 * Scans a binary buffer for every occurrence of a byte sequence (e.g. H.264/H.265 Annex-B
 * NAL unit start code `0x00 0x00 0x00 0x01`, Ogg `'OggS'`, WebM Cluster, or custom sync word).
 */
export function findByteSequenceBoundaries(
  bytes: Uint8Array,
  sequence: Uint8Array | readonly number[],
  tag = 'sync_marker',
  label?: string,
): KlevCandidatePoint<KlevBinaryCandidateMetadata>[] {
  const seq = toUint8Array(sequence);
  const seqLen = seq.byteLength;
  if (seqLen === 0 || bytes.byteLength < seqLen) {
    return [];
  }

  const points: KlevCandidatePoint<KlevBinaryCandidateMetadata>[] = [];
  const limit = bytes.byteLength - seqLen;

  for (let i = 1; i <= limit; i++) {
    let matched = true;
    for (let j = 0; j < seqLen; j++) {
      if (bytes[i + j] !== seq[j]) {
        matched = false;
        break;
      }
    }
    if (matched) {
      points.push({
        position: i,
        tags: ['byte_marker', tag],
        label: label ?? tag,
        metadata: {
          boundaryKind: 'byte_marker',
          markerLabel: label ?? tag,
        },
      });
      i += seqLen - 1;
    }
  }

  return points;
}

function generateAlignedBoundaries(
  byteLength: number,
  alignmentBytes: number,
): KlevCandidatePoint<KlevBinaryCandidateMetadata>[] {
  if (alignmentBytes <= 0 || byteLength <= alignmentBytes) {
    return [];
  }
  const points: KlevCandidatePoint<KlevBinaryCandidateMetadata>[] = [];
  const maxProbes = 2048;
  const totalSlots = Math.floor((byteLength - 1) / alignmentBytes);
  const slotStep = totalSlots > maxProbes ? Math.ceil(totalSlots / maxProbes) : 1;
  const byteStep = alignmentBytes * slotStep;

  for (let pos = byteStep; pos < byteLength; pos += byteStep) {
    points.push({
      position: pos,
      tags: ['aligned_offset'],
      label: `align:${alignmentBytes}`,
      metadata: {
        boundaryKind: 'aligned_offset',
        alignmentBytes,
      },
    });
  }
  return points;
}

/**
 * Cleave point rule: cut strictly on video/media keyframe markers (`'keyframe'`).
 */
export const binaryKeyframeRule: KlevCleavePointRule<
  Uint8Array,
  KlevBinaryCandidateMetadata
> = {
  id: 'binary:keyframe',
  description: 'Cleave only at keyframe boundaries so video/media GOP decoding remains intact.',
  priority: 110,
  test: ({ candidate }) => candidate.tags.includes('keyframe'),
};

/**
 * Cleave point rule: cut strictly on ISO BMFF / MP4 / MOV container box boundaries.
 */
export const binaryBoxBoundaryRule: KlevCleavePointRule<
  Uint8Array,
  KlevBinaryCandidateMetadata
> = {
  id: 'binary:box_boundary',
  description: 'Cleave only at top-level ISO BMFF/MP4 container box boundaries.',
  priority: 100,
  test: ({ candidate }) => candidate.tags.includes('box_boundary'),
};

/**
 * Cleave point rule: cut strictly on MPEG/MP3 audio frame sync boundaries.
 */
export const binaryFrameBoundaryRule: KlevCleavePointRule<
  Uint8Array,
  KlevBinaryCandidateMetadata
> = {
  id: 'binary:frame_boundary',
  description: 'Cleave only at MPEG/MP3 audio frame boundaries (never mid-frame or mid-ID3v2).',
  priority: 90,
  test: ({ candidate }) => candidate.tags.includes('frame_boundary'),
};

/**
 * Cleave point rule factory: cut only at candidates matching a custom binary marker tag.
 */
export function binaryMarkerRule(
  tag = 'byte_marker',
  priority = 85,
): KlevCleavePointRule<Uint8Array, KlevBinaryCandidateMetadata> {
  return {
    id: `binary:marker:${tag}`,
    description: `Cleave only at binary marker "${tag}" boundaries.`,
    priority,
    test: ({ candidate }) => candidate.tags.includes(tag),
  };
}

/**
 * Cleave point rule factory: cut only at byte offsets aligned to a fixed stride
 * (e.g. `4` bytes for 16-bit stereo PCM audio, `512` for disk sectors, `4096` for memory pages).
 */
export function binaryAlignedRule(
  alignmentBytes: number,
  priority = 50,
): KlevCleavePointRule<Uint8Array, KlevBinaryCandidateMetadata> {
  if (!Number.isInteger(alignmentBytes) || alignmentBytes <= 0) {
    throw new Error('binaryAlignedRule: alignmentBytes must be a positive integer.');
  }
  return {
    id: `binary:aligned:${alignmentBytes}`,
    description: `Cleave only at byte offsets divisible by ${alignmentBytes}.`,
    priority,
    test: ({ candidate }) => candidate.position % alignmentBytes === 0,
  };
}

/**
 * Creates a runtime-neutral Binary & Media Klev Adapter for cleaving `Uint8Array` blobs,
 * MP3 audio files, MP4/MOV/fMP4 video containers, H.264/H.265 NAL streams, PCM audio,
 * or any arbitrary binary format.
 *
 * Built-in selector parameter metrics:
 * - `byteLength`
 * - `kilobytes`
 * - `megabytes`
 * - `markerCount` (number of discovered structural boundaries/frames/boxes in `[start, end)`)
 */
export function createBinaryKlevAdapter<TFragment = Uint8Array>(
  options: KlevBinaryAdapterOptions<TFragment> = {},
): KlevAdapter<Uint8Array, TFragment, KlevBinaryCandidateMetadata> {
  const format = options.format ?? 'auto';
  const copySlices = options.copySlices ?? false;

  const cache = new WeakMap<
    Uint8Array,
    readonly KlevCandidatePoint<KlevBinaryCandidateMetadata>[]
  >();

  const discover = (
    bytes: Uint8Array,
  ): readonly KlevCandidatePoint<KlevBinaryCandidateMetadata>[] => {
    const cached = cache.get(bytes);
    if (cached) {
      return cached;
    }

    const points: KlevCandidatePoint<KlevBinaryCandidateMetadata>[] = [];

    if (format === 'mp4') {
      points.push(...findIsoBmffBoxBoundaries(bytes));
    } else if (format === 'mp3') {
      points.push(...findMp3FrameBoundaries(bytes));
    } else if (format === 'auto') {
      const boxes = findIsoBmffBoxBoundaries(bytes);
      if (boxes.length > 0) {
        points.push(...boxes);
      } else {
        const mp3Frames = findMp3FrameBoundaries(bytes);
        if (mp3Frames.length > 0) {
          points.push(...mp3Frames);
        }
      }
    }

    if (options.markers) {
      for (const spec of options.markers) {
        points.push(
          ...findByteSequenceBoundaries(bytes, spec.sequence, spec.tag, spec.label),
        );
      }
    }

    if (options.discoverBoundaries) {
      points.push(...options.discoverBoundaries(bytes));
    }

    if (options.alignmentBytes) {
      points.push(...generateAlignedBoundaries(bytes.byteLength, options.alignmentBytes));
    } else if (points.length === 0 && bytes.byteLength > 1) {
      const fallbackStep = Math.max(1, Math.floor(bytes.byteLength / 1024));
      points.push(...generateAlignedBoundaries(bytes.byteLength, fallbackStep));
    }

    cache.set(bytes, points);
    return points;
  };

  const defaultCleave: KlevCleaveOperation<Uint8Array, Uint8Array> = (
    entity,
    start,
    end,
  ) => (copySlices ? entity.slice(start, end) : entity.subarray(start, end));

  return {
    id: `klev:binary:${format}`,
    getLength: (bytes) => bytes.byteLength,
    cleave:
      options.cleave ??
      (defaultCleave as unknown as KlevCleaveOperation<Uint8Array, TFragment>),
    getCandidatePoints: discover,
    measurers: {
      byteLength: (_bytes, start, end) => Math.max(0, end - start),
      kilobytes: (_bytes, start, end) => Math.max(0, end - start) / 1024,
      megabytes: (_bytes, start, end) => Math.max(0, end - start) / (1024 * 1024),
      markerCount: (bytes, start, end) => {
        const pts = discover(bytes);
        let count = 0;
        for (const p of pts) {
          if (p.position > start && p.position <= end) {
            count++;
          }
        }
        return count;
      },
    },
    defaultRules: options.defaultRules ?? [
      binaryKeyframeRule,
      binaryBoxBoundaryRule,
      binaryFrameBoundaryRule,
      binaryMarkerRule(),
    ],
  };
}
