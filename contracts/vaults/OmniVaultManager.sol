// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import "@openzeppelin-upgradeable-v5/access/AccessControlUpgradeable.sol";
import "@openzeppelin-upgradeable-v5/utils/PausableUpgradeable.sol";
import "@openzeppelin-v5/utils/ReentrancyGuardTransient.sol";
import "@openzeppelin-v5/utils/structs/EnumerableSet.sol";
import "@openzeppelin-v5/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin-v5/token/ERC20/IERC20.sol";

import "../interfaces/IOmniVaultShare.sol";
import "../interfaces/IOmniVaultExecutorSub.sol";
import "../interfaces/IOmniVaultManager.sol";
import "../interfaces/IPortfolioSub.sol";
import "../interfaces/IPortfolio.sol";

/**
 * @title OmniVaultManager
 * @notice The OmniVaultManager contract manages multiple OmniVaults, allowing users to request deposits and withdrawals
 *         of various tokens. It handles the registration of new vaults, processes deposit and withdrawal requests in batches,
 *         and maintains the state of each vault. The contract also supports pausing and unpausing operations for security and maintenance.
 *         It interacts with the PortfolioSub contract for token transfers and with OmniVaultExecutor contracts for executing
 *         asset dispatches.
 */
contract OmniVaultManager is
    IOmniVaultManager,
    Initializable,
    AccessControlUpgradeable,
    PausableUpgradeable,
    ReentrancyGuardTransient
{
    using SafeERC20 for IERC20;
    using EnumerableSet for EnumerableSet.Bytes32Set;

    bytes32 public constant VERSION = bytes32("1.3.0");
    uint256 internal constant RECLAIM_DELAY = 24 hours;
    bytes32 public constant SETTLER_ROLE = keccak256("SETTLER_ROLE");
    uint256 internal constant MAX_PENDING_REQUESTS = 500;
    uint256 internal constant MAX_VAULT_PENDING_REQUESTS = 50;
    uint256 internal constant MAX_USER_PENDING_REQUESTS = 5;
    // Minimum shares to mint on first deposit to prevent dust issues
    uint256 internal constant MIN_SHARE_MINT = 1000e18;
    uint16 internal constant MAX_SKEW_FEE_BPS = 500;
    // transient storage base slots
    uint256 private constant T_PRICE = uint256(keccak256("OmniVaultManager.price"));
    uint256 private constant T_BAL = uint256(keccak256("OmniVaultManager.balance"));
    uint256 private constant T_VAULT = uint256(keccak256("OmniVaultManager.vault"));
    uint256 private constant T_TIDS = uint256(keccak256("OmniVaultManager.tokenIds"));
    uint256 private constant T_SKEW = uint256(keccak256("OmniVaultManager.skew"));

    uint256 public vaultIndex;
    mapping(uint256 => VaultDetails) public vaultDetails;

    // Connected Contracts
    IPortfolioSub public portfolio;

    // bytes32 array of all ERC20 tokens traded on DEXALOT
    EnumerableSet.Bytes32Set internal tokenList;
    uint16 public tokenIndex;
    mapping(uint16 => AssetInfo) public assetInfo;

    // No. transfer requests made per user (max 2^80)
    mapping(address => uint80) public userNonce;
    // Pending/claimable transfer requests
    mapping(bytes32 => TransferRequest) public transferRequests;

    bytes32 public rollingDepositHash;
    bytes32 public rollingWithdrawalHash;
    uint256 public currentBatchId;
    uint256 public batchStartTime;
    // global count of pending requests to ensure settlement does not exceed block gas limit
    uint256 public pendingRequestCount;

    // batchId => BatchState, stores the state of each batch for verification during settlement
    mapping(uint256 => BatchState) public completedBatches;
    // vaultId => RequestLimit, tracks the number of pending requests for each vault in the current batch
    mapping(uint256 => RequestLimit) public vaultRequestLimits;
    // user => RequestLimit, tracks the number of pending requests for each user in the current batch
    mapping(address => RequestLimit) public userRequestLimits;

    // vaultId => deposit skew fee settings
    mapping(uint256 => SkewFeeConfig) public skewFeeConfig;

    /**
     * @notice Initializer for the OmniVaultManager contract
     * @param _admin The admin address with DEFAULT_ADMIN_ROLE
     * @param _settler The address with SETTLER_ROLE responsible for batch settlement
     */
    function initialize(address _admin, address _settler) public initializer {
        _require(_admin != address(0), "VM-SAZ-01");

        __AccessControl_init();
        __Pausable_init();

        _grantRole(DEFAULT_ADMIN_ROLE, _admin);
        _grantRole(SETTLER_ROLE, _settler);
        batchStartTime = block.timestamp;
        // Initialize batch 0 as settled to allow first batch finalization without special case logic
        currentBatchId = 1;
        completedBatches[0].status = BatchStatus.SETTLED;
        completedBatches[0].finalizedAt = uint32(block.timestamp);
    }

    /**
     * @notice Receive native ALOT, ensures auto gas tank fill logic holds
     */
    receive() external payable {}

    /**
     * @notice Request a deposit for one to multiple tokens
     * @param _vaultId The ID of the vault to deposit into
     * @param _tokens The token IDs to deposit
     * @param _amounts The amounts to deposit
     * @return requestId The generated deposit request ID
     */
    function requestDeposit(
        uint256 _vaultId,
        uint16[] calldata _tokens,
        uint256[] calldata _amounts
    ) external nonReentrant whenNotPaused returns (bytes32 requestId) {
        address executor = vaultDetails[_vaultId].executor;
        VaultStatus status = vaultDetails[_vaultId].status;
        _require(status == VaultStatus.ACTIVE, "VM-VSAC-01");
        _verifyAndIncrementRequestLimits(msg.sender, _vaultId);
        _depositTokens(_tokens, _amounts, vaultDetails[_vaultId].tokens, executor);

        requestId = _generateRequestId(_vaultId, msg.sender, userNonce[msg.sender]++);

        transferRequests[requestId] = TransferRequest({
            status: RequestStatus.DEPOSIT_REQUESTED,
            timestamp: uint32(block.timestamp),
            shares: uint208(0)
        });
        rollingDepositHash = keccak256(abi.encode(rollingDepositHash, requestId, _tokens, _amounts));
        emit TransferRequestUpdate(
            requestId,
            currentBatchId,
            msg.sender,
            RequestStatus.DEPOSIT_REQUESTED,
            _tokens,
            _amounts
        );
    }

    /**
     * @notice Request a withdrawal for a given vault shares
     * @param _vaultId The ID of the vault
     * @param _shares The vault shares to withdraw
     * @return requestId The generated withdrawal request ID
     */
    function requestWithdrawal(
        uint256 _vaultId,
        uint208 _shares
    ) external nonReentrant whenNotPaused returns (bytes32 requestId) {
        _require(_shares > 0, "VM-ZEVS-01");
        address shareTokenAddress = vaultDetails[_vaultId].shareToken;
        VaultStatus status = vaultDetails[_vaultId].status;
        _require(status != VaultStatus.NONE, "VM-VSNN-01");
        _verifyAndIncrementRequestLimits(msg.sender, _vaultId);

        IERC20(shareTokenAddress).safeTransferFrom(msg.sender, address(this), uint256(_shares));

        requestId = _generateRequestId(_vaultId, msg.sender, userNonce[msg.sender]++);
        transferRequests[requestId] = TransferRequest({
            status: RequestStatus.WITHDRAWAL_REQUESTED,
            timestamp: uint32(block.timestamp),
            shares: _shares
        });
        rollingWithdrawalHash = keccak256(abi.encode(rollingWithdrawalHash, requestId, _shares));

        _emitSharesUpdate(requestId, currentBatchId, msg.sender, RequestStatus.WITHDRAWAL_REQUESTED, _shares);
    }

    /**
     * @notice Unwind a batch of unsettled deposit and withdrawal requests after the reclaim delay
     * @dev If the previous batch was finalized but not settled within the reclaim delay, it is the one unwound, so a
     * settler that stops can't hold its requests. The current batch is then left as it is, it can be finalized or
     * unwound as usual. Otherwise the current batch is unwound, never while the previous one is still finalized:
     * moving on would strand it
     * @param _deposits The deposit fulfillments of the batch being unwound
     * @param _withdrawals The withdrawal fulfillments of the batch being unwound
     */
    function unwindBatch(
        DepositFufillment[] calldata _deposits,
        WithdrawalFufillment[] calldata _withdrawals
    ) external nonReentrant {
        uint256 curBatch = currentBatchId;
        BatchState storage prev = completedBatches[curBatch - 1];
        if (prev.status == BatchStatus.FINALIZED) {
            _require(block.timestamp >= prev.finalizedAt + RECLAIM_DELAY, "VM-PBFS-01");
            _unwind(curBatch - 1, prev.depositHash, prev.withdrawalHash, _deposits, _withdrawals);
            return;
        }
        _require(block.timestamp >= batchStartTime + RECLAIM_DELAY, "VM-RCNP-01");
        _unwind(curBatch, rollingDepositHash, rollingWithdrawalHash, _deposits, _withdrawals);
        _resetBatch();
    }

    /**
     * @notice Finalize the current batch, recording the state for settlement
     * @dev This function is called by the off-chain batch settlement process to finalize the batch before settlement.
     * It records the prices and vault states at finalization time, which are used to mint vault shares
     * and dispatch tokens for withdrawals. Finalization can only occur if its the first batch or if previous batch
     * is settled or unwound ensuring a first-in-first-out process for settlement.
     * The batch state is hashed and stored to ensure integrity of the settlement process, preventing manipulation after finalization.
     * @param _prices The array of token prices for the batch, indexed by token ID (0 if token not used in batch)
     * @param _vaults The array of vault states for the batch, present only for vaults with pending requests
     */
    function finalizeBatch(
        uint256[] calldata _prices,
        VaultState[] calldata _vaults
    ) external whenNotPaused onlyRole(SETTLER_ROLE) {
        uint256 batchId = currentBatchId;
        BatchState storage batch = completedBatches[batchId];
        _require(batch.status == BatchStatus.NONE, "VM-BSNN-01");
        BatchStatus prevBatchStatus = completedBatches[batchId - 1].status;
        _require(prevBatchStatus == BatchStatus.SETTLED || prevBatchStatus == BatchStatus.UNWOUND, "VM-PBNS-01");

        // index in price array corresponds to tokenId, set to 0 if not used in batch
        _require(_prices.length == tokenIndex, "VM-IVAL-01");

        // Locks the prices + vault balances at finalization time for settlement verification,
        // ensures the batch cannot be manipulated after finalization
        batch.stateHash = keccak256(abi.encode(_prices, _vaults));
        batch.finalizedAt = uint32(block.timestamp);
        batch.status = BatchStatus.FINALIZED;
        batch.withdrawalHash = rollingWithdrawalHash;
        batch.depositHash = rollingDepositHash;

        _resetBatch();

        emit BatchUpdate(batchId, BatchStatus.FINALIZED);
    }

    /**
     * @notice Bulk settle deposit and withdrawal requests
     * @dev This function is called by the off-chain batch settlement process after finalization to settle
     * pending deposit/withdrawals requests in one tx. It uses the prices and vault states recorded at
     * finalization time to correctly calculate shares to mint for deposits and tokens to dispatch for withdrawals,
     * preventing manipulation after batch finalization.
     * The batch state is verified against the recorded state hash to ensure integrity of the settlement process.
     * The batch is marked as settled after successful settlement, and cannot be settled again.
     * While the contract is paused only refunds (process = false) are allowed, so a finalized batch can be handed
     * back to its users.
     * @param _prices The array of token prices for the batch, indexed by token ID (0 if token not used in batch)
     * @param _vaults The array of vault states for the batch, present only for vaults with pending requests
     * @param _deposits The array of deposit fulfillments to settle
     * @param _withdrawals The array of withdrawal fulfillments to settle
     */
    function bulkSettleState(
        uint256[] calldata _prices,
        VaultState[] calldata _vaults,
        DepositFufillment[] calldata _deposits,
        WithdrawalFufillment[] calldata _withdrawals
    ) external nonReentrant onlyRole(SETTLER_ROLE) {
        uint256 prevBatchId = currentBatchId - 1;
        BatchState storage batch = completedBatches[prevBatchId];
        _require(batch.status == BatchStatus.FINALIZED, "VM-BSNF-01");
        _require(keccak256(abi.encode(_prices, _vaults)) == batch.stateHash, "VM-IVSH-01");
        _loadStateToTransient(_prices, _vaults);
        _require(batch.withdrawalHash == _bulkSettleWithdrawals(prevBatchId, _withdrawals), "VM-WHMR-01");
        _require(batch.depositHash == _bulkSettleDeposits(prevBatchId, _deposits), "VM-DHMR-01");
        batch.status = BatchStatus.SETTLED;
        emit BatchUpdate(prevBatchId, BatchStatus.SETTLED);
    }

    /**
     * @notice Registers a new vault with initial deposit
     * @dev Deposit transfer occurs directly to executor contract on mainnet.
     * Tokens + amounts are only required for correct TransferRequest event emission.
     * @param _vaultId The unique ID of the vault
     * @param _vaultDetails The details of the vault
     * @param _tokens The list of token IDs being deposited
     * @param _amounts The list of token amounts being deposited
     * @param _shares The amount of vault shares to mint for the proposer
     */
    function registerVault(
        uint16 _vaultId,
        VaultDetails calldata _vaultDetails,
        uint16[] calldata _tokens,
        uint256[] calldata _amounts,
        uint208 _shares
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _require(_vaultId == vaultIndex, "VM-RNVI-01");
        // To prevent inflation attack
        _require(_shares > MIN_SHARE_MINT, "VM-SLTM-01");
        vaultIndex++;

        vaultDetails[_vaultId] = _vaultDetails;
        IOmniVaultShare(_vaultDetails.shareToken).mint(_vaultId, _vaultDetails.proposer, _shares);
        emit TransferRequestUpdate(
            bytes32(0),
            0,
            _vaultDetails.proposer,
            RequestStatus.DEPOSIT_REQUESTED,
            _tokens,
            _amounts
        );
        _emitSharesUpdate(bytes32(0), 0, _vaultDetails.proposer, RequestStatus.DEPOSIT_SUCCESS, _shares);
    }

    /**
     * @notice Update details for an existing vault
     * @param _vaultId The ID of the vault to update
     * @param _newDetails The updated vault details
     */
    function updateVaultDetails(
        uint256 _vaultId,
        VaultDetails calldata _newDetails
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        VaultDetails storage vault = vaultDetails[_vaultId];
        _require(vault.status == VaultStatus.PAUSED, "VM-VSNP-01");

        // Only allow core contract changes if no pending requests
        bool tokensChanged = keccak256(abi.encode(vault.tokens)) != keccak256(abi.encode(_newDetails.tokens));
        if (_newDetails.executor != vault.executor || tokensChanged) {
            _require(completedBatches[currentBatchId - 1].status != BatchStatus.FINALIZED, "VM-PBFS-01");
            _require(_getPendingVaultRequests(_vaultId) == 0, "VM-PRNZ-01");
        }
        // the skew fee settings name tokens of the old list, they have to be set again
        if (tokensChanged) {
            delete skewFeeConfig[_vaultId];
        }

        // copy everything, then restore the fields that can't be updated
        address proposer = vault.proposer;
        address shareToken = vault.shareToken;
        vaultDetails[_vaultId] = _newDetails;
        vault.proposer = proposer;
        vault.status = VaultStatus.PAUSED;
        vault.shareToken = shareToken;
    }

    /**
     * @notice Pause a vault, disabling deposits
     * @param _vaultId The ID of the vault to pause
     */
    function pauseVault(uint256 _vaultId) external onlyRole(DEFAULT_ADMIN_ROLE) {
        VaultDetails storage vaultDetail = vaultDetails[_vaultId];
        _require(vaultDetail.status == VaultStatus.ACTIVE, "VM-VINA-01");
        vaultDetail.status = VaultStatus.PAUSED;
    }

    /**
     * @notice Unpause a vault, enabling deposits
     * @param _vaultId The ID of the vault to unpause
     */
    function unpauseVault(uint256 _vaultId) external onlyRole(DEFAULT_ADMIN_ROLE) {
        VaultDetails storage vaultDetail = vaultDetails[_vaultId];
        _require(vaultDetail.status == VaultStatus.PAUSED, "VM-VINP-01");
        vaultDetail.status = VaultStatus.ACTIVE;
    }

    /**
     * @notice Deprecate a vault, preventing new deposits. Existing shares remain redeemable
     * (withdrawals allowed)
     * @param _vaultId The ID of the vault to deprecate
     */
    function deprecateVault(uint256 _vaultId) external onlyRole(DEFAULT_ADMIN_ROLE) {
        VaultDetails storage vaultDetail = vaultDetails[_vaultId];
        _require(vaultDetail.status != VaultStatus.NONE, "VM-VSNN-01");
        _require(_getPendingVaultRequests(_vaultId) == 0, "VM-PRNZ-01");
        vaultDetail.status = VaultStatus.DEPRECATED;
    }

    /**
     * @notice Set the deposit skew fee for a vault
     * @dev A deposit pays feeBps on the value it pushes further outside the band, see SkewFeeConfig. feeBps = 0
     * turns the fee off. Not allowed while a batch is finalized, it settles with the settings it was finalized under
     * @param _vaultId The ID of the vault
     * @param _cfg The skew fee settings
     */
    function setSkewFeeConfig(uint256 _vaultId, SkewFeeConfig calldata _cfg) external onlyRole(DEFAULT_ADMIN_ROLE) {
        uint16[] memory tokens = vaultDetails[_vaultId].tokens;
        _require(completedBatches[currentBatchId - 1].status != BatchStatus.FINALIZED, "VM-PBFS-01");
        _require(_cfg.feeBps <= MAX_SKEW_FEE_BPS, "VM-SFTH-01");
        _require(_cfg.minBaseBps <= _cfg.maxBaseBps && _cfg.maxBaseBps <= 10_000, "VM-SFBD-01");
        _require(
            _cfg.baseTokenId != _cfg.quoteTokenId &&
                _tokenExistsInVault(_cfg.baseTokenId, tokens) &&
                _tokenExistsInVault(_cfg.quoteTokenId, tokens),
            "VM-SFTK-01"
        );
        skewFeeConfig[_vaultId] = _cfg;
    }

    /**
     * @notice Add details for a new supported token
     * @param _asset The AssetInfo struct containing the token details
     */
    function addTokenDetails(AssetInfo calldata _asset) external onlyRole(DEFAULT_ADMIN_ROLE) {
        IPortfolio.TokenDetails memory tokenDetails = IPortfolio(address(portfolio)).getTokenDetails(_asset.symbol);
        _require(_asset.symbol != bytes32(0) && tokenDetails.symbol == _asset.symbol, "VM-TSIP-01");
        _require(!tokenList.contains(_asset.symbol), "VM-TSNM-01");
        assetInfo[tokenIndex++] = _asset;
        tokenList.add(_asset.symbol);
    }

    /**
     * @notice Update details for an existing supported token
     * @dev The token address cannot be changed
     * @param _tokenId The ID of the token to update
     * @param _asset The AssetInfo struct containing the updated token details
     */
    function updateTokenDetails(uint16 _tokenId, AssetInfo calldata _asset) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _require(tokenList.contains(_asset.symbol), "VM-TSIM-01");
        AssetInfo memory existing = assetInfo[_tokenId];
        _require(existing.symbol == _asset.symbol, "VM-TSIM-02");
        assetInfo[_tokenId] = _asset;
    }

    /**
     * @notice Set the PortfolioSub contract address
     * @param _portfolio The new PortfolioSub contract address
     */
    function setPortfolio(address _portfolio) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _require(_portfolio != address(0), "VM-SAZ-01");
        portfolio = IPortfolioSub(_portfolio);
    }

    /**
     * @notice Pause the contract, disabling deposits and withdrawals
     */
    function pause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _pause();
    }

    /**
     * @notice Unpause the contract, enabling deposits and withdrawals
     */
    function unpause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _unpause();
    }

    /**
     * @notice Get details of a specific vault
     * @param _vaultId The ID of the vault
     * @return The VaultDetails struct containing the vault's details
     */
    function getVaultDetails(uint256 _vaultId) external view returns (VaultDetails memory) {
        return vaultDetails[_vaultId];
    }

    /**
     * @notice Verify and increment the request limits for a user and vault
     * @param _user The address of the user making the request
     * @param _vaultId The ID of the vault for the request
     */
    function _verifyAndIncrementRequestLimits(address _user, uint256 _vaultId) internal {
        uint248 batchId = uint248(currentBatchId);
        // the reclaim delay runs from the first request of the batch
        uint256 pending = pendingRequestCount;
        _require(pending < MAX_PENDING_REQUESTS, "VM-PRCL-01");
        if (pending == 0) {
            batchStartTime = block.timestamp;
        }
        pendingRequestCount = pending + 1;
        RequestLimit storage vaultLimit = vaultRequestLimits[_vaultId];

        if (vaultLimit.lastBatchId < batchId) {
            vaultLimit.lastBatchId = batchId;
            vaultLimit.pendingCount = 1;
        } else {
            _require(vaultLimit.pendingCount < MAX_VAULT_PENDING_REQUESTS, "VM-VPRL-01");
            vaultLimit.pendingCount++;
        }

        RequestLimit storage userLimit = userRequestLimits[_user];

        if (userLimit.lastBatchId < batchId) {
            userLimit.lastBatchId = batchId;
            userLimit.pendingCount = 1;
        } else {
            _require(userLimit.pendingCount < MAX_USER_PENDING_REQUESTS, "VM-UPRL-01");
            userLimit.pendingCount++;
        }
    }

    /**
     * @notice Internal function to deposit tokens into the vault
     * @param _tokenIds The token IDs to deposit
     * @param _amounts The amounts to deposit
     * @param _vaultTokens The list of token IDs supported by the vault
     * @param _executor The executor address to transfer tokens to
     */
    function _depositTokens(
        uint16[] calldata _tokenIds,
        uint256[] calldata _amounts,
        uint16[] memory _vaultTokens,
        address _executor
    ) internal {
        uint256 len = _tokenIds.length;
        _require(len == _amounts.length, "VM-IVAL-01");
        _checkDuplicateTokenIds(_tokenIds);
        bytes32[] memory symbols = new bytes32[](len);
        for (uint256 i = 0; i < len; i++) {
            uint16 tokenId = _tokenIds[i];
            uint256 amount = _amounts[i];

            _require(_tokenExistsInVault(tokenId, _vaultTokens), "VM-TIIV-01");
            AssetInfo memory asset = assetInfo[tokenId];
            _require(asset.symbol != bytes32(0), "VM-TSIM-01");
            uint256 scaledAmount = amount / (10 ** asset.precision);
            _require(scaledAmount >= asset.minPerDeposit && scaledAmount <= asset.maxPerDeposit, "VM-ODLR-01");
            symbols[i] = asset.symbol;
        }
        portfolio.bulkTransferTokens(msg.sender, _executor, symbols, _amounts);
    }

    /**
     * @notice Internal function to bulk settle deposit requests
     * @dev Mints vault shares to users based on the USD value of their deposits
     * USD value is recorded at finalization time, so manipulation is not possible after batch finalization
     * @param _batchId The ID of the current batch
     * @param _deposits The array of deposit fulfillments
     */
    function _bulkSettleDeposits(
        uint256 _batchId,
        DepositFufillment[] calldata _deposits
    ) internal returns (bytes32 depositHash) {
        // value of each processed deposit after its skew fee. Shares are minted in a second pass, once every fee of
        // the batch is known, so that the fees go to the holders from before the batch and not to its depositors
        uint256[] memory netUsd = new uint256[](_deposits.length);
        for (uint256 i = 0; i < _deposits.length; i++) {
            DepositFufillment calldata deposit = _deposits[i];
            bytes32 requestId = deposit.depositRequestId;
            (uint16 vaultId, ) = _verifyDepositRequest(requestId);
            depositHash = keccak256(abi.encode(depositHash, requestId, deposit.tokenIds, deposit.amounts));

            if (!deposit.process) {
                _refundDeposit(requestId, deposit.tokenIds, deposit.amounts, _batchId);
                continue;
            }
            _requireNotPaused();
            netUsd[i] = _calcDepositUsd(requestId, vaultId, deposit.tokenIds, deposit.amounts);
        }

        for (uint256 i = 0; i < _deposits.length; i++) {
            if (!_deposits[i].process) {
                continue;
            }
            bytes32 requestId = _deposits[i].depositRequestId;
            (uint16 vaultId, address user, ) = _decodeRequestId(requestId);
            uint256 sharesToMint = netUsd[i];
            uint256 totalShares = _tloadVaultTotalShares(vaultId);
            if (totalShares != 0) {
                sharesToMint = (sharesToMint * totalShares) / _tloadVaultUSD(vaultId);
            }
            IOmniVaultShare(vaultDetails[vaultId].shareToken).mint(vaultId, user, sharesToMint);
            _emitSharesUpdate(requestId, _batchId, user, RequestStatus.DEPOSIT_SUCCESS, sharesToMint);
        }
    }

    /**
     * @notice Internal function to verify a deposit request
     * @param requestId The ID of the deposit request
     * @return vaultId The ID of the vault for the deposit
     * @return user The address of the user who made the deposit request
     */
    function _verifyDepositRequest(bytes32 requestId) internal returns (uint16 vaultId, address user) {
        TransferRequest memory dRequest = transferRequests[requestId];
        _require(dRequest.status == RequestStatus.DEPOSIT_REQUESTED, "VM-ADRP-01");
        (vaultId, user, ) = _decodeRequestId(requestId);
        delete transferRequests[requestId];
    }

    /**
     * @notice Internal function to refund a deposit request
     * @param requestId The ID of the deposit request
     * @param tokenIds The token IDs to refund
     * @param amounts The amounts to refund
     * @param batchId The ID of the batch for event emission
     */
    function _refundDeposit(
        bytes32 requestId,
        uint16[] calldata tokenIds,
        uint256[] calldata amounts,
        uint256 batchId
    ) internal {
        uint256 len = tokenIds.length;
        (uint16 vaultId, address user, ) = _decodeRequestId(requestId);
        _require(len == amounts.length, "VM-IVAL-01");
        address executor = vaultDetails[vaultId].executor;

        bytes32[] memory symbols = new bytes32[](len);
        for (uint256 i = 0; i < len; i++) {
            symbols[i] = assetInfo[tokenIds[i]].symbol;
        }
        IOmniVaultExecutorSub(executor).dispatchAssets(user, symbols, amounts);
        emit TransferRequestUpdate(requestId, batchId, user, RequestStatus.DEPOSIT_FAILED, tokenIds, amounts);
    }

    /**
     * @notice Internal function to bulk settle withdrawal requests
     * @dev Burns vault shares from users and dispatches tokens to them equitable to the
     * current state of the vault at finalization time, so manipulation is not possible after batch finalization
     * Users with failed withdrawals are refunded their shares
     * @param _batchId The ID of the batch to settle
     * @param _withdrawals The array of withdrawal fulfillments
     */
    function _bulkSettleWithdrawals(
        uint256 _batchId,
        WithdrawalFufillment[] calldata _withdrawals
    ) internal returns (bytes32 withdrawalHash) {
        uint256 len = _withdrawals.length;
        for (uint256 i = 0; i < len; i++) {
            WithdrawalFufillment calldata item = _withdrawals[i];
            bytes32 requestId = item.withdrawalRequestId;

            (uint16 vaultId, address user, uint256 vaultShares) = _verifyWithdrawalRequest(requestId);
            withdrawalHash = keccak256(abi.encode(withdrawalHash, requestId, vaultShares));

            IOmniVaultShare shareToken = IOmniVaultShare(vaultDetails[vaultId].shareToken);

            if (!item.process) {
                _returnWithdrawal(requestId, _batchId, address(shareToken), user, vaultShares);
                continue;
            }
            _requireNotPaused();
            uint16[] memory tokenIds = _tloadVaultTokenIds(vaultId);
            (bytes32[] memory symbols, uint256[] memory amounts) = _takeWithdrawal(vaultId, vaultShares, tokenIds);
            shareToken.burn(vaultId, vaultShares);
            IOmniVaultExecutorSub(vaultDetails[vaultId].executor).dispatchAssets(user, symbols, amounts);
            emit TransferRequestUpdate(requestId, _batchId, user, RequestStatus.WITHDRAWAL_SUCCESS, tokenIds, amounts);
        }
    }

    /**
     * @notice Internal function to verify a withdrawal request
     * @param requestId The ID of the withdrawal request
     * @return vaultId The ID of the vault for the withdrawal
     * @return user The address of the user who made the withdrawal request
     * @return shares The amount of vault shares to withdraw
     */
    function _verifyWithdrawalRequest(
        bytes32 requestId
    ) internal returns (uint16 vaultId, address user, uint256 shares) {
        TransferRequest storage wRequest = transferRequests[requestId];
        _require(wRequest.status == RequestStatus.WITHDRAWAL_REQUESTED, "VM-AWRP-01");
        (vaultId, user, ) = _decodeRequestId(requestId);
        shares = uint256(wRequest.shares);
        delete transferRequests[requestId];
    }

    /**
     * @notice Internal function to work out a withdrawal's pro rata amounts and take them out of the vault's
     * balances, value, shares and skew mix
     * @dev Later withdrawals still get the same pro rata amounts, and deposits are priced against what remains,
     * so the batch's skew fees go only to the holders that stay
     * @param _vaultId The ID of the vault for the withdrawal
     * @param _vaultShares The amount of vault shares to withdraw
     * @param _tokenIds The token IDs supported by the vault
     * @return symbols The symbols of the tokens to dispatch
     * @return amounts The amounts of each token to dispatch
     */
    function _takeWithdrawal(
        uint256 _vaultId,
        uint256 _vaultShares,
        uint16[] memory _tokenIds
    ) internal returns (bytes32[] memory symbols, uint256[] memory amounts) {
        SkewFeeConfig memory cfg = skewFeeConfig[_vaultId];
        uint256 totalShares = _tloadVaultTotalShares(_vaultId);
        symbols = new bytes32[](_tokenIds.length);
        amounts = new uint256[](_tokenIds.length);
        uint256 usdOut = 0;
        uint256 baseOut = 0;
        uint256 bandOut = 0;
        for (uint256 i = 0; i < _tokenIds.length; i++) {
            uint16 tokenId = _tokenIds[i];
            uint256 balance = _tloadBalance(_vaultId, tokenId);
            amounts[i] = (_vaultShares * balance) / totalShares;
            symbols[i] = assetInfo[tokenId].symbol;
            _tstoreBalance(_vaultId, tokenId, balance - amounts[i]);
            uint256 usd = (amounts[i] * _tloadPrice(tokenId)) / 1e18;
            usdOut += usd;
            if (tokenId == cfg.baseTokenId) {
                baseOut = usd;
                bandOut += usd;
            } else if (tokenId == cfg.quoteTokenId) {
                bandOut += usd;
            }
        }
        _tstoreVaultCtx(_vaultId, _tloadVaultUSD(_vaultId) - usdOut, totalShares - _vaultShares);
        if (cfg.feeBps > 0) {
            (uint256 baseUsd, uint256 bandUsd) = _tloadSkew(_vaultId);
            _tstoreSkew(_vaultId, baseUsd - baseOut, bandUsd - bandOut);
        }
    }

    /**
     * @notice Internal function to return a withdrawal's held shares to the user when it isn't processed
     * @param _requestId The ID of the withdrawal request
     * @param _batchId The ID of the batch for event emission
     * @param _shareToken The vault's share token
     * @param _user The user who requested the withdrawal
     * @param _shares The vault shares held for the withdrawal
     */
    function _returnWithdrawal(
        bytes32 _requestId,
        uint256 _batchId,
        address _shareToken,
        address _user,
        uint256 _shares
    ) internal {
        IERC20(_shareToken).safeTransfer(_user, _shares);
        _emitSharesUpdate(_requestId, _batchId, _user, RequestStatus.WITHDRAWAL_FAILED, _shares);
    }

    /**
     * @notice Internal function to emit a request update that moves no tokens, only shares
     * @dev A WITHDRAWAL_FAILED update has no amounts, the others have one: the shares
     * @param _requestId The ID of the request
     * @param _batchId The ID of the batch for event emission
     * @param _user The user of the request
     * @param _status The new status of the request
     * @param _shares The vault shares requested or minted
     */
    function _emitSharesUpdate(
        bytes32 _requestId,
        uint256 _batchId,
        address _user,
        RequestStatus _status,
        uint256 _shares
    ) internal {
        uint256[] memory amounts = new uint256[](_status == RequestStatus.WITHDRAWAL_FAILED ? 0 : 1);
        if (amounts.length != 0) {
            amounts[0] = _shares;
        }
        emit TransferRequestUpdate(_requestId, _batchId, _user, _status, new uint16[](0), amounts);
    }

    /**
     * @notice Internal function to refund a batch's deposits and return its withdrawal shares
     * @dev The lists must be the batch's requests in request order, checked against its hashes
     * @param _batchId The ID of the batch to unwind
     * @param _depositHash The batch's deposit hash
     * @param _withdrawalHash The batch's withdrawal hash
     * @param _deposits The batch's deposit fulfillments
     * @param _withdrawals The batch's withdrawal fulfillments
     */
    function _unwind(
        uint256 _batchId,
        bytes32 _depositHash,
        bytes32 _withdrawalHash,
        DepositFufillment[] calldata _deposits,
        WithdrawalFufillment[] calldata _withdrawals
    ) internal {
        bytes32 depositHash = 0;
        for (uint256 i = 0; i < _deposits.length; i++) {
            DepositFufillment calldata item = _deposits[i];
            depositHash = keccak256(abi.encode(depositHash, item.depositRequestId, item.tokenIds, item.amounts));
            _verifyDepositRequest(item.depositRequestId);
            _refundDeposit(item.depositRequestId, item.tokenIds, item.amounts, _batchId);
        }
        _require(depositHash == _depositHash, "VM-DHMR-01");

        bytes32 withdrawalHash = 0;

        for (uint256 i = 0; i < _withdrawals.length; i++) {
            WithdrawalFufillment calldata item = _withdrawals[i];
            (uint16 vaultId, address user, uint256 shares) = _verifyWithdrawalRequest(item.withdrawalRequestId);
            withdrawalHash = keccak256(abi.encode(withdrawalHash, item.withdrawalRequestId, shares));
            _returnWithdrawal(item.withdrawalRequestId, _batchId, vaultDetails[vaultId].shareToken, user, shares);
        }

        _require(withdrawalHash == _withdrawalHash, "VM-WHMR-01");

        BatchState storage batch = completedBatches[_batchId];

        batch.status = BatchStatus.UNWOUND;
        batch.finalizedAt = uint32(block.timestamp);

        emit BatchUpdate(_batchId, BatchStatus.UNWOUND);
    }

    /**
     * @notice Internal function to reset the batch state
     */
    function _resetBatch() internal {
        rollingDepositHash = 0;
        rollingWithdrawalHash = 0;
        pendingRequestCount = 0;
        batchStartTime = block.timestamp;
        currentBatchId++;
    }

    /**
     * @notice Internal function to load the batch state (prices and vault states) into transient storage for settlement
     * @param _prices The array of token prices to load
     * @param _vaults The array of vault states to load
     */
    function _loadStateToTransient(uint256[] calldata _prices, VaultState[] calldata _vaults) internal {
        uint16 pricesLen = uint16(_prices.length);
        for (uint16 i = 0; i < pricesLen; i++) {
            _tstorePrice(i, _prices[i]);
        }
        uint256 vaultsLen = _vaults.length;
        for (uint256 v = 0; v < vaultsLen; v++) {
            uint256 vaultId = _vaults[v].vaultId;

            VaultDetails storage details = vaultDetails[vaultId];
            SkewFeeConfig memory cfg = skewFeeConfig[vaultId];
            uint256 vaultTotalUsd = 0;
            uint256 baseUsd = 0;
            uint256 bandUsd = 0;
            uint256 tokensLen = _vaults[v].tokenIds.length;
            for (uint256 t = 0; t < tokensLen; t++) {
                uint256 balance = _vaults[v].balances[t];
                uint16 tokenId = _vaults[v].tokenIds[t];

                _tstoreBalance(vaultId, tokenId, balance);
                uint256 usd = (balance * _tloadPrice(tokenId)) / 1e18;
                vaultTotalUsd += usd;
                if (tokenId == cfg.baseTokenId) {
                    baseUsd = usd;
                    bandUsd += usd;
                } else if (tokenId == cfg.quoteTokenId) {
                    bandUsd += usd;
                }
            }

            _tstoreVaultCtx(vaultId, vaultTotalUsd, IERC20(details.shareToken).totalSupply());
            _tstoreVaultTokenIds(vaultId, _vaults[v].tokenIds);

            if (cfg.feeBps > 0) {
                _tstoreSkew(vaultId, baseUsd, bandUsd);
            }
        }
    }

    /**
     * @notice Internal function to calculate the USD value a deposit is minted shares for
     * @dev Charges the vault's skew fee, if any: the fee is taken off the deposit's value and added to the vault
     * value that the batch's shares are priced against
     * @param _requestId The ID of the deposit request
     * @param _vaultId The ID of the vault for the deposit
     * @param _tokenIds The token IDs being deposited
     * @param _amounts The amounts of each token being deposited
     * @return The USD value of the deposit less its skew fee
     */
    function _calcDepositUsd(
        bytes32 _requestId,
        uint256 _vaultId,
        uint16[] calldata _tokenIds,
        uint256[] calldata _amounts
    ) internal returns (uint256) {
        SkewFeeConfig memory cfg = skewFeeConfig[_vaultId];
        uint256 userDepositUsd = 0;
        uint256 baseIn = 0;
        uint256 bandIn = 0;
        for (uint256 j = 0; j < _tokenIds.length; j++) {
            uint256 usd = (_amounts[j] * _tloadPrice(_tokenIds[j])) / 1e18;
            userDepositUsd += usd;
            if (_tokenIds[j] == cfg.baseTokenId) {
                baseIn += usd;
                bandIn += usd;
            } else if (_tokenIds[j] == cfg.quoteTokenId) {
                bandIn += usd;
            }
        }

        uint256 totalShares = _tloadVaultTotalShares(_vaultId);
        if (totalShares != 0 && cfg.feeBps > 0) {
            uint256 feeUsd = _chargeSkewFee(_requestId, _vaultId, cfg, baseIn, bandIn);
            if (feeUsd > 0) {
                userDepositUsd -= feeUsd;
                // the fee stays in the vault: it raises the value the batch's shares are priced against
                _tstoreVaultCtx(_vaultId, _tloadVaultUSD(_vaultId) + feeUsd, totalShares);
            }
        }
        return userDepositUsd;
    }

    /**
     * @notice Internal function to charge a deposit the skew fee on the value it pushes further outside the band
     * @dev Deposits are charged in request order, each one sees the mix left by the deposits settled before it
     * @param _requestId The ID of the deposit request
     * @param _vaultId The ID of the vault for the deposit
     * @param _cfg The vault's skew fee settings
     * @param _baseIn The USD value of the base token in the deposit
     * @param _bandIn The USD value of the base + quote tokens in the deposit
     * @return feeUsd The USD value of the fee
     */
    function _chargeSkewFee(
        bytes32 _requestId,
        uint256 _vaultId,
        SkewFeeConfig memory _cfg,
        uint256 _baseIn,
        uint256 _bandIn
    ) internal returns (uint256 feeUsd) {
        (uint256 baseUsd, uint256 bandUsd) = _tloadSkew(_vaultId);
        (uint256 outsideBefore, bool wasAboveMax) = _outsideBand(baseUsd, bandUsd, _cfg);
        baseUsd += _baseIn;
        bandUsd += _bandIn;
        _tstoreSkew(_vaultId, baseUsd, bandUsd);
        (uint256 outsideAfter, bool aboveMax) = _outsideBand(baseUsd, bandUsd, _cfg);

        // no credit for value that was outside on the other side of the band
        if (wasAboveMax != aboveMax) {
            outsideBefore = 0;
        }
        if (outsideAfter > outsideBefore) {
            feeUsd = ((outsideAfter - outsideBefore) * _cfg.feeBps) / 10_000;
        }
        if (feeUsd > 0) {
            uint16 tokenId = aboveMax ? _cfg.baseTokenId : _cfg.quoteTokenId;
            emit DepositFee(_requestId, tokenId, feeUsd);
        }
    }

    /**
     * @notice Internal function to store a vault's running base value and base + quote value in transient storage
     * @param _vaultId The ID of the vault
     * @param _baseUsd The USD value of the vault's base token
     * @param _bandUsd The USD value of the vault's base + quote tokens
     */
    function _tstoreSkew(uint256 _vaultId, uint256 _baseUsd, uint256 _bandUsd) internal {
        bytes32 slot = _tslot(T_SKEW, _vaultId, 0);
        assembly {
            tstore(slot, _baseUsd)
            tstore(add(slot, 1), _bandUsd)
        }
    }

    /**
     * @notice Internal function to calculate the base token value sitting outside a vault's band
     * @param _baseUsd The USD value of the vault's base token
     * @param _bandUsd The USD value of the vault's base + quote tokens
     * @param _cfg The vault's skew fee settings
     * @return outside The USD value above the band's maximum or below its minimum
     * @return aboveMax True if the base token is above the band's maximum
     */
    function _outsideBand(
        uint256 _baseUsd,
        uint256 _bandUsd,
        SkewFeeConfig memory _cfg
    ) internal pure returns (uint256 outside, bool aboveMax) {
        uint256 max = (_bandUsd * _cfg.maxBaseBps) / 10_000;
        if (_baseUsd > max) {
            return (_baseUsd - max, true);
        }
        uint256 min = (_bandUsd * _cfg.minBaseBps) / 10_000;
        if (_baseUsd < min) {
            outside = min - _baseUsd;
        }
    }

    /**
     * @notice Internal function to store a token price in transient storage
     * @param _tokenId The ID of the token
     * @param _price The price of the token
     */
    function _tstorePrice(uint16 _tokenId, uint256 _price) internal {
        bytes32 slot = _tslot(T_PRICE, 0, _tokenId);
        assembly {
            tstore(slot, _price)
        }
    }

    /**
     * @notice Internal function to store a token balance in transient storage
     * @param _vaultId The ID of the vault
     * @param _tokenId The ID of the token
     * @param _bal The balance of the token
     */
    function _tstoreBalance(uint256 _vaultId, uint16 _tokenId, uint256 _bal) internal {
        bytes32 slot = _tslot(T_BAL, _vaultId, _tokenId);
        assembly {
            tstore(slot, _bal)
        }
    }

    /**
     * @notice Internal function to store vault context in transient storage
     * @param _vaultId The ID of the vault
     * @param _usd The total USD value of the vault
     * @param _totalShares The total shares of the vault
     */
    function _tstoreVaultCtx(
        uint256 _vaultId,
        uint256 _usd,
        uint256 _totalShares
    ) internal {
        bytes32 base = _tslot(T_VAULT, _vaultId, 0);
        assembly {
            tstore(base, _usd)
            tstore(add(base, 1), _totalShares)
        }
    }

    /**
     * @notice Internal function to store vault token IDs in transient storage
     * @param _vaultId The ID of the vault
     * @param _tokenIds The array of token IDs supported by the vault
     */
    function _tstoreVaultTokenIds(uint256 _vaultId, uint16[] calldata _tokenIds) internal {
        bytes32 base = _tslot(T_TIDS, _vaultId, 0);
        uint256 len = _tokenIds.length;
        assembly {
            tstore(base, len)
        } // Store length at index 0

        for (uint256 i = 0; i < len; i++) {
            uint16 tid = _tokenIds[i];
            assembly {
                tstore(add(base, add(i, 1)), tid)
            }
        }
    }

    /**
     * @notice Get the number of pending requests for a vault in the current batch
     * @param _vaultId The ID of the vault
     * @return The number of pending requests for the vault
     */
    function _getPendingVaultRequests(uint256 _vaultId) internal view returns (uint256) {
        RequestLimit memory vLimit = vaultRequestLimits[_vaultId];
        if (vLimit.lastBatchId == currentBatchId) {
            return vLimit.pendingCount;
        }
        return 0;
    }

    /**
     * @notice Internal function to load a token price from transient storage
     * @param _tokenId The ID of the token
     * @return price The price of the token
     */
    function _tloadPrice(uint16 _tokenId) internal view returns (uint256 price) {
        bytes32 slot = _tslot(T_PRICE, 0, _tokenId);
        assembly {
            price := tload(slot)
        }
    }

    /**
     * @notice Internal function to load a token balance from transient storage
     * @param _vaultId The ID of the vault
     * @param _tokenId The ID of the token
     * @return bal The balance of the token
     */
    function _tloadBalance(uint256 _vaultId, uint16 _tokenId) internal view returns (uint256 bal) {
        bytes32 slot = _tslot(T_BAL, _vaultId, _tokenId);
        assembly {
            bal := tload(slot)
        }
    }

    /**
     * @notice Internal function to load vault token IDs from transient storage
     * @param _vaultId The ID of the vault
     * @return tokenIds The array of token IDs supported by the vault
     */
    function _tloadVaultTokenIds(uint256 _vaultId) internal view returns (uint16[] memory tokenIds) {
        bytes32 base = _tslot(T_TIDS, _vaultId, 0);
        uint256 len;
        assembly {
            len := tload(base)
        }

        tokenIds = new uint16[](len);
        for (uint256 i = 0; i < len; i++) {
            uint256 tid;
            assembly {
                tid := tload(add(base, add(i, 1)))
            }
            tokenIds[i] = uint16(tid);
        }
    }

    /**
     * @notice Internal function to load vault usd from transient storage
     * @param _vaultId The ID of the vault
     * @return usd The total USD value of the vault
     */
    function _tloadVaultUSD(uint256 _vaultId) internal view returns (uint256 usd) {
        bytes32 base = _tslot(T_VAULT, _vaultId, 0);
        assembly {
            usd := tload(base)
        }
    }

    /**
     * @notice Internal function to load vault total shares from transient storage
     * @param _vaultId The ID of the vault
     * @return totalShares The total shares of the vault
     */
    function _tloadVaultTotalShares(uint256 _vaultId) internal view returns (uint256 totalShares) {
        bytes32 base = _tslot(T_VAULT, _vaultId, 0);
        assembly {
            totalShares := tload(add(base, 1))
        }
    }

    /**
     * @notice Internal function to load a vault's running base value and base + quote value from transient storage
     * @param _vaultId The ID of the vault
     * @return baseUsd The USD value of the vault's base token
     * @return bandUsd The USD value of the vault's base + quote tokens
     */
    function _tloadSkew(uint256 _vaultId) internal view returns (uint256 baseUsd, uint256 bandUsd) {
        bytes32 slot = _tslot(T_SKEW, _vaultId, 0);
        assembly {
            baseUsd := tload(slot)
            bandUsd := tload(add(slot, 1))
        }
    }

    /**
     * @notice Internal function to check if a token exists in the vault's supported tokens
     * @param _tokenId The token ID to check
     * @param _tokens The list of token IDs supported by the vault
     * @return True if the token exists in the vault, false otherwise
     */
    function _tokenExistsInVault(uint16 _tokenId, uint16[] memory _tokens) internal pure returns (bool) {
        uint256 len = _tokens.length;
        for (uint256 i = 0; i < len; i++) {
            if (_tokens[i] == _tokenId) {
                return true;
            }
        }
        return false;
    }

    /**
     * @notice Internal function to check for duplicate token IDs in a deposit request
     * @param _tokenIds The array of token IDs to check
     * @dev This is an O(n^2) operation but the number of tokens per vault is expected to be between 2-5
     */
    function _checkDuplicateTokenIds(uint16[] calldata _tokenIds) internal pure {
        uint256 len = _tokenIds.length;
        for (uint256 i = 0; i < len; i++) {
            for (uint256 j = i + 1; j < len; j++) {
                if (_tokenIds[i] == _tokenIds[j]) {
                    revert OmniVaultError("VM-DTID-01");
                }
            }
        }
    }

    /**
     * @notice Internal function to generate a unique request ID
     * @param _vaultId The ID of the vault
     * @param _user The address of the user making the request
     * @param _nonce The user's current nonce for requests
     * @return The generated unique request ID
     */
    function _generateRequestId(uint256 _vaultId, address _user, uint256 _nonce) internal pure returns (bytes32) {
        return bytes32(((uint256(uint16(_vaultId)) << 240) | (uint256(uint160(_user)) << 80)) | _nonce);
    }

    /**
     * @notice Internal function to extract the request info from a request ID
     * @param _requestId The request ID to extract the info from
     * @return vaultId The extracted vault ID
     * @return user The extracted user address
     * @return nonce The extracted nonce
     */
    function _decodeRequestId(bytes32 _requestId) internal pure returns (uint16 vaultId, address user, uint80 nonce) {
        uint256 id = uint256(_requestId);
        vaultId = uint16(id >> 240);
        user = address(uint160(id >> 80));
        nonce = uint80(id);
    }

    /**
     * @notice Reverts with OmniVaultError(code) if the condition is false
     * @dev One shared custom error instead of a revert string per check, to cut contract size
     */
    function _require(bool _ok, bytes32 _code) internal pure {
        if (!_ok) revert OmniVaultError(_code);
    }

    /**
     * @notice Internal function to get a transient storage slot
     * @param _base The base slot
     * @param _vaultId The ID of the vault
     * @param _index The token ID or index
     * @return slot The slot
     */
    function _tslot(uint256 _base, uint256 _vaultId, uint256 _index) private pure returns (bytes32 slot) {
        unchecked {
            slot = bytes32(_base + (_vaultId << 16) + _index);
        }
    }
}
