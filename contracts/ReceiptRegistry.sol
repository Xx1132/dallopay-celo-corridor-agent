// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/**
 * @title ReceiptRegistry
 * @notice Anchors DalloPay corridor receipts on Celo, and proves on-chain that the transaction
 *         that did the anchoring carried the ERC-8021 attribution code.
 *
 * Why this contract exists
 * - A receipt is a canonical JSON document (see src/receipt.ts). `receiptHash` is keccak256 over
 *   that document, so a holder of the receipt can re-hash it locally and compare.
 * - The hackathon only credits transactions that carry `celo_544ef6831a4a` in their calldata.
 *   Appending an ERC-8021 suffix is an off-chain act, so most projects prove it with a script.
 *   Here the contract reads the suffix out of `msg.data` itself and refuses to store anything
 *   without it. The tag stops being a claim in a README and becomes a state transition condition:
 *   an untagged anchoring transaction simply reverts.
 * - ERC-8021 suffixes are ignored by the EVM's ABI decoder (trailing bytes are discarded), so
 *   `msg.data` still decodes into the parameters above, and `_parseCodes` reads the tail.
 *
 * Design notes
 * - No owner, no pause, no upgradeability, no deletion: anchoring is permissionless and the only
 *   transitions are "not anchored -> anchored" and "quote not settled -> quote settled".
 * - One receipt hash can be anchored once, and one quote can anchor one receipt. Together with the
 *   off-chain replay check (src/verify.ts) a payment transaction cannot be presented twice to the
 *   same quote, and a quote cannot produce two receipts.
 * - Payer, payee and both amounts are stored next to the hash so the record is readable without a
 *   second database; `verifyReceipt` checks hash + terms together.
 */
contract ReceiptRegistry {
    struct Receipt {
        bytes32 receiptHash;
        bytes32 quoteId;
        address payer;
        address payTo;
        uint256 usdAmountRaw;
        uint256 payoutAmountRaw;
        string flowId;
        uint256 anchoredAt;
        address anchoredBy;
    }

    /// @notice The ERC-8021 code every anchoring transaction must carry (bytes of the codes field).
    string public attributionCode;

    /// @notice Number of distinct receipts anchored so far.
    uint256 public totalAnchored;

    mapping(bytes32 => Receipt) private _receipts;
    mapping(bytes32 => bool) private _anchored;
    mapping(bytes32 => bool) private _settledQuotes;

    event ReceiptAnchored(
        bytes32 indexed receiptHash,
        bytes32 indexed quoteId,
        address indexed payTo,
        address payer,
        uint256 usdAmountRaw,
        uint256 payoutAmountRaw,
        string flowId,
        uint256 anchoredAt,
        address anchoredBy,
        string codes
    );

    error ZeroHash();
    error ZeroAddress();
    error ZeroAmount();
    error EmptyFlowId();
    error EmptyAttributionCode();
    error DuplicateReceipt(bytes32 receiptHash);
    error DuplicateQuote(bytes32 quoteId);
    error MissingAttributionTag(string required, string found);

    constructor(string memory code) {
        if (bytes(code).length == 0) revert EmptyAttributionCode();
        attributionCode = code;
    }

    /**
     * @notice Anchor a corridor receipt. Caller must have appended the attribution suffix to this
     *         transaction's calldata; otherwise the call reverts with MissingAttributionTag.
     */
    function anchorReceipt(
        bytes32 receiptHash,
        bytes32 quoteId,
        address payer,
        address payTo,
        uint256 usdAmountRaw,
        uint256 payoutAmountRaw,
        string calldata flowId
    ) external returns (bool) {
        if (receiptHash == bytes32(0)) revert ZeroHash();
        if (quoteId == bytes32(0)) revert ZeroHash();
        if (payer == address(0) || payTo == address(0)) revert ZeroAddress();
        if (usdAmountRaw == 0 || payoutAmountRaw == 0) revert ZeroAmount();
        if (bytes(flowId).length == 0) revert EmptyFlowId();
        if (_anchored[receiptHash]) revert DuplicateReceipt(receiptHash);
        if (_settledQuotes[quoteId]) revert DuplicateQuote(quoteId);

        (bool tagged, string memory codes) = _parseCodes(msg.data);
        if (!tagged || !_containsCode(codes, attributionCode)) {
            revert MissingAttributionTag(attributionCode, tagged ? codes : "");
        }

        _anchored[receiptHash] = true;
        _settledQuotes[quoteId] = true;
        _receipts[receiptHash] = Receipt({
            receiptHash: receiptHash,
            quoteId: quoteId,
            payer: payer,
            payTo: payTo,
            usdAmountRaw: usdAmountRaw,
            payoutAmountRaw: payoutAmountRaw,
            flowId: flowId,
            anchoredAt: block.timestamp,
            anchoredBy: msg.sender
        });
        unchecked {
            totalAnchored += 1;
        }

        emit ReceiptAnchored(
            receiptHash,
            quoteId,
            payTo,
            payer,
            usdAmountRaw,
            payoutAmountRaw,
            flowId,
            block.timestamp,
            msg.sender,
            codes
        );
        return true;
    }

    function isAnchored(bytes32 receiptHash) external view returns (bool) {
        return _anchored[receiptHash];
    }

    function isQuoteSettled(bytes32 quoteId) external view returns (bool) {
        return _settledQuotes[quoteId];
    }

    function getReceipt(bytes32 receiptHash) external view returns (Receipt memory) {
        return _receipts[receiptHash];
    }

    /// @notice Hash + terms must all match for a receipt to be considered valid.
    function verifyReceipt(
        bytes32 receiptHash,
        bytes32 quoteId,
        address payer,
        address payTo,
        uint256 usdAmountRaw,
        uint256 payoutAmountRaw
    ) external view returns (bool) {
        if (!_anchored[receiptHash]) return false;
        Receipt storage r = _receipts[receiptHash];
        return
            r.quoteId == quoteId &&
            r.payer == payer &&
            r.payTo == payTo &&
            r.usdAmountRaw == usdAmountRaw &&
            r.payoutAmountRaw == payoutAmountRaw;
    }

    /// @notice Decode the ERC-8021 schema-0 suffix at the end of `data` (usually `msg.data`).
    /// @dev Exposed so verification tooling can ask the chain itself whether calldata is tagged.
    function decodeAttribution(bytes calldata data) external pure returns (bool present, string memory codes) {
        return _parseCodes(data);
    }

    /**
     * ERC-8021 schema 0 tail layout:
     *   [ codes: utf-8 comma separated ][ 1 byte length ][ 1 byte schemaId = 0 ][ 16 byte marker 0x8021 x8 ]
     */
    function _parseCodes(bytes calldata data) internal pure returns (bool present, string memory codes) {
        uint256 n = data.length;
        if (n < 18) return (false, "");
        for (uint256 i = 0; i < 8; i++) {
            if (data[n - 16 + i * 2] != bytes1(0x80) || data[n - 16 + i * 2 + 1] != bytes1(0x21)) {
                return (false, "");
            }
        }
        if (data[n - 17] != bytes1(0x00)) return (false, "");
        uint256 len = uint256(uint8(data[n - 18]));
        if (len == 0 || n < 18 + len) return (false, "");
        uint256 start = n - 18 - len;
        bytes memory out = new bytes(len);
        for (uint256 i = 0; i < len; i++) {
            out[i] = data[start + i];
        }
        return (true, string(out));
    }

    /// @dev True when the comma-separated `list` contains `code` as a whole element.
    function _containsCode(string memory list, string memory code) internal pure returns (bool) {
        bytes memory l = bytes(list);
        bytes memory c = bytes(code);
        if (c.length == 0) return false;
        uint256 start = 0;
        for (uint256 i = 0; i <= l.length; i++) {
            if (i == l.length || l[i] == bytes1(0x2c)) {
                if (i - start == c.length) {
                    bool matched = true;
                    for (uint256 j = 0; j < c.length; j++) {
                        if (l[start + j] != c[j]) {
                            matched = false;
                            break;
                        }
                    }
                    if (matched) return true;
                }
                start = i + 1;
            }
        }
        return false;
    }
}
