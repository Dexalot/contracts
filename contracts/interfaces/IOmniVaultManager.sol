// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

interface IOmniVaultManager {
    struct VaultDetails {
        string name;
        address proposer;
        address omniTrader;
        VaultStatus status;
        address executor;
        address shareToken;
        address dexalotRFQ;
        uint32[] chainIds;
        uint16[] tokens;
    }

    struct BatchState {
        uint32 finalizedAt; // Timestamp of finalization
        BatchStatus status; // 0: None, 1: Finalized, 2: Settled, 3: Unwound
        bytes32 depositHash; // Finalized deposit batch hash
        bytes32 withdrawalHash; // Finalized withdrawal batch hash
        bytes32 stateHash; // Hash of the state after applying the batch (used for settlement verification)
    }

    struct VaultState {
        uint256 vaultId;
        uint16[] tokenIds;
        uint256[] balances;
    }

    struct DepositFufillment {
        bytes32 depositRequestId;
        bool process;
        uint16[] tokenIds;
        uint256[] amounts;
    }

    struct WithdrawalFufillment {
        bytes32 withdrawalRequestId;
        bool process;
    }

    function bulkSettleState(
        uint256[] calldata _prices,
        VaultState[] calldata _vaults,
        DepositFufillment[] calldata _deposits,
        WithdrawalFufillment[] calldata _withdrawals
    ) external;

    struct AssetInfo {
        bytes32 symbol;
        AssetType tokenType;
        uint8 precision;
        uint32 minPerDeposit;
        uint32 maxPerDeposit;
    }

    struct TransferRequest {
        RequestStatus status;
        uint32 timestamp;
        uint208 shares;
        // space for something uint8
    }

    // Deposit skew fee settings for a vault. The band is the share of the vault's base + quote value held in the
    // base token, a deposit pays feeBps on the value it pushes further outside [minBaseBps, maxBaseBps]
    struct SkewFeeConfig {
        uint16 baseTokenId;
        uint16 quoteTokenId;
        uint16 feeBps; // 0 = no fee
        uint16 minBaseBps;
        uint16 maxBaseBps;
    }

    struct RequestLimit {
        uint248 lastBatchId;
        uint8 pendingCount;
    }

    enum VaultStatus {
        NONE,
        ACTIVE,
        PAUSED,
        DEPRECATED
    }

    enum BatchStatus {
        NONE,
        FINALIZED,
        SETTLED,
        UNWOUND
    }

    enum RequestStatus {
        DEPOSIT_REQUESTED,
        WITHDRAWAL_REQUESTED,
        DEPOSIT_SUCCESS,
        WITHDRAWAL_SUCCESS,
        DEPOSIT_FAILED,
        WITHDRAWAL_FAILED
    }

    enum AssetType {
        BASE,
        QUOTE,
        REWARD,
        OTHER
    }

    // Emitted on deposit/withdrawal requests
    event TransferRequestUpdate(
        bytes32 indexed requestId,
        uint256 indexed batchId,
        address indexed user,
        RequestStatus status,
        uint16[] tokenIds,
        uint256[] amounts
    );

    event BatchUpdate(uint256 indexed batchId, BatchStatus status);

    // Emitted when a settled deposit is charged a skew fee. The fee stays in the vault, the depositor is minted fewer
    // shares. tokenId is the token pushed outside the band, feeUsd the fee taken off the deposit's value. The vault is
    // in requestId, the fee in tokenId units is feeUsd at the batch price
    event DepositFee(bytes32 indexed requestId, uint16 tokenId, uint256 feeUsd);

    // code is the error code as text, e.g. "VM-BSNF-01"
    error OmniVaultError(bytes32 code);

    function requestWithdrawal(uint256 _vaultId, uint208 _shares) external returns (bytes32 requestId);

    function requestDeposit(
        uint256 _vaultId,
        uint16[] calldata _tokens,
        uint256[] calldata _amounts
    ) external returns (bytes32 requestId);

    function vaultDetails(
        uint256 _vaultId
    )
        external
        view
        returns (
            string memory name,
            address proposer,
            address omniTrader,
            VaultStatus status,
            address executor,
            address shareToken,
            address dexalotRFQ
        );
}
