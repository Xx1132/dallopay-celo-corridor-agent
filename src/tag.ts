import { toDataSuffix, fromDataSuffix } from "@celo/attribution-tags";

/**
 * ERC-8021 attribution on Celo.
 *
 * The hackathon's attribution code must ride in the calldata of every transaction we want
 * counted. The suffix is appended to the end of calldata and ignored by the EVM, so it changes
 * execution semantics for nobody — but it makes the transaction identifiable.
 *
 * Two independent implementations meet here on purpose:
 *  - encoding uses the official `@celo/attribution-tags` SDK (wraps `ox/erc8021`),
 *  - decoding/verification here parses the wire format byte by byte and then cross-checks the
 *    result against the SDK, so a suffix is only ever reported as "verified" when both agree.
 *
 * Wire format (ERC-8021, schema 0):
 *   [ codes: utf-8, comma separated ][ 1 byte length of codes][ 1 byte schemaId = 0x00 ][ 16 byte marker 0x8021 x8 ]
 */

export const ATTRIBUTION_MARKER = "0x80218021802180218021802180218021" as const;
const MARKER_LEN = 16;
const SCHEMA_0 = 0x00;

export const DEFAULT_ATTRIBUTION_TAG = "celo_544ef6831a4a";

export type Hex = `0x${string}`;

/** Build the ERC-8021 data suffix for one or more attribution codes. */
export function attributionSuffix(code: string | readonly string[]): Hex {
  return toDataSuffix(code) as Hex;
}

export interface DecodedAttribution {
  /** True when the calldata ends with a well-formed ERC-8021 schema-0 suffix. */
  present: boolean;
  schemaId: number | null;
  codes: string[];
  /** The exact suffix bytes found at the end of the calldata. */
  suffix: Hex | null;
  /** Byte offset in the calldata where the suffix starts. */
  offset: number | null;
  /** Codes as decoded by the official SDK (null when the SDK rejected the suffix). */
  sdkCodes: string[] | null;
  /** True when our byte parser and the SDK produced the same code list. */
  crossChecked: boolean;
  reason?: string;
}

const EMPTY: DecodedAttribution = {
  present: false,
  schemaId: null,
  codes: [],
  suffix: null,
  offset: null,
  sdkCodes: null,
  crossChecked: false,
};

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(bytes: Uint8Array): Hex {
  let s = "0x";
  for (const b of bytes) s += b.toString(16).padStart(2, "0");
  return s as Hex;
}

/**
 * Decode an ERC-8021 schema-0 suffix from the tail of calldata.
 * Returns `present: false` (never throws) for untagged or hand-mangled input.
 */
export function decodeAttribution(data: Hex | string | null | undefined): DecodedAttribution {
  if (!data || typeof data !== "string") return { ...EMPTY, reason: "no calldata" };
  const hex = data.startsWith("0x") ? data : `0x${data}`;
  if (!/^0x[0-9a-fA-F]*$/.test(hex) || hex.length % 2 !== 0) {
    return { ...EMPTY, reason: "calldata is not valid hex" };
  }
  const bytes = hexToBytes(hex);
  const n = bytes.length;
  if (n < MARKER_LEN + 2) return { ...EMPTY, reason: "calldata shorter than an ERC-8021 suffix" };

  const marker = hexToBytes(ATTRIBUTION_MARKER);
  for (let i = 0; i < MARKER_LEN; i++) {
    if (bytes[n - MARKER_LEN + i] !== marker[i]) {
      return { ...EMPTY, reason: "no ERC-8021 marker at the end of calldata" };
    }
  }

  const schemaId = bytes[n - MARKER_LEN - 1];
  if (schemaId !== SCHEMA_0) {
    return { ...EMPTY, reason: `unsupported ERC-8021 schema id ${schemaId}` };
  }
  const codesLen = bytes[n - MARKER_LEN - 2];
  if (codesLen === 0) return { ...EMPTY, reason: "empty code field" };
  const start = n - MARKER_LEN - 2 - codesLen;
  if (start < 0) return { ...EMPTY, reason: "code field length overruns calldata" };

  const codeField = new TextDecoder().decode(bytes.slice(start, start + codesLen));
  const codes = codeField.split(",").filter((c) => c.length > 0);
  const suffix = bytesToHex(bytes.slice(start)) as Hex;

  // Cross-check with the official SDK. If it disagrees we still report what we parsed, but
  // `crossChecked` stays false and verification refuses to call the tag valid.
  let sdkCodes: string[] | null = null;
  try {
    const decoded = fromDataSuffix(suffix);
    sdkCodes = decoded ? [...decoded.codes] : null;
  } catch {
    sdkCodes = null;
  }
  const crossChecked =
    sdkCodes !== null && sdkCodes.length === codes.length && sdkCodes.every((c, i) => c === codes[i]);

  return {
    present: true,
    schemaId,
    codes,
    suffix,
    offset: start,
    sdkCodes,
    crossChecked,
  };
}

/** Remove a well-formed ERC-8021 suffix, leaving the ABI-encoded call data behind. */
export function stripAttribution(data: Hex | string): Hex {
  const decoded = decodeAttribution(data);
  const hex = (data.startsWith("0x") ? data : `0x${data}`) as Hex;
  if (!decoded.present || decoded.offset === null) return hex;
  return `0x${hex.slice(2, 2 + decoded.offset * 2)}` as Hex;
}

export interface TagVerification {
  ok: boolean;
  required: string;
  codes: string[];
  present: boolean;
  crossChecked: boolean;
  reason?: string;
}

/**
 * Check that `data` carries `required` in a well-formed, SDK-cross-checked ERC-8021 suffix.
 */
export function verifyAttribution(data: Hex | string | null | undefined, required: string): TagVerification {
  const decoded = decodeAttribution(data);
  const base = {
    required,
    codes: decoded.codes,
    present: decoded.present,
    crossChecked: decoded.crossChecked,
  };
  if (!decoded.present) return { ok: false, ...base, reason: decoded.reason ?? "no attribution suffix" };
  if (!decoded.crossChecked) {
    return { ok: false, ...base, reason: "suffix decoded by our parser but rejected by @celo/attribution-tags" };
  }
  if (!decoded.codes.includes(required)) {
    return { ok: false, ...base, reason: `suffix carries [${decoded.codes.join(", ")}], not ${required}` };
  }
  return { ok: true, ...base };
}
