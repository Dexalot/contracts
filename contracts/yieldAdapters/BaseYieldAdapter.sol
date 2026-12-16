// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

// Upgradeable contracts
import "@openzeppelin-upgradeable-v5/proxy/utils/Initializable.sol";
import "@openzeppelin-upgradeable-v5/access/AccessControlUpgradeable.sol";
import "@openzeppelin-upgradeable-v5/utils/PausableUpgradeable.sol";

// Non-upgradeable / standard v5 contracts & utilities
import "@openzeppelin-v5/utils/ReentrancyGuardTransient.sol";
import "@openzeppelin-v5/token/ERC20/IERC20.sol";
import "@openzeppelin-v5/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin-v5/token/ERC20/extensions/IERC20Metadata.sol";

import "../interfaces/IPortfolio.sol";
import "../interfaces/IPortfolioMain.sol";
import "../interfaces/IYieldAdapter.sol";
import "../library/UtilsLibrary.sol";
import "../library/DexalotErrors.sol";
import "../library/YieldErrors.sol";

/**
 * @title BaseYieldAdapter
 * @notice Abstract upgradeable base contract for Dexalot yield adapters under the Keeper-Driven Vault Buffer model.
 * @dev Manages role-based access control, stateless principal accounting, keeper-driven target-ratio
 * rebalancing, admin principal dust reconciliation, and harvesting accrued protocol yield into
 * `PortfolioMain.bridgeFeeCollected`.
 *
 * Keeper-Driven Vault Buffer architecture:
 * - User deposits stay idle in `PortfolioMain` and never supply into lending pools directly; only
 * `KEEPER_ROLE` / `DEFAULT_ADMIN_ROLE` supplies or unwinds toward `yieldStakeBps` via `rebalanceYield`,
 * eliminating user-triggered supply rounding-griefing vectors and lending-pool gas overhead on deposits.
 * - DESIGN CHOICE (FIFO Idle-First Withdrawal Waterfall): User withdrawals consume `PortfolioMain`
 * idle reserves first (`_quantity <= idle` makes zero adapter calls) and invoke `onWithdraw` strictly
 * for any mandatory `shortfall = _quantity - idle` with full available gas (no synchronous impaired-pool
 * pro-rata, `try/catch`, or `reserveGas` cushions). Idle buffer depletion during external market
 * illiquidity is accepted by design in exchange for deterministic cross-chain withdrawal execution;
 * idle replenishment and shared-pool liquidity rescues are executed asynchronously by `KEEPER_ROLE`
 * (`rebalanceYield`) and `DEFAULT_ADMIN_ROLE` (`withdrawPrincipalToPortfolio`).
 * - Stateless per-operation rounding tolerances (`_maxRoundingDust`) bound lending-pool share/index
 * truncation without cross-epoch debt counters, paired with `DEFAULT_ADMIN_ROLE` `reconcilePrincipal`.
 *
 * Multi-chain native vs. wrapped asset architecture:
 * - Supports both native gas tokens (`address(0)`) and standard ERC-20 tokens so child adapters
 * can match the native/wrapped model of their host chain's `PortfolioMain`:
 * 1. Avalanche C-Chain (`AvalancheYieldAdapter`): `PortfolioMain` allows raw native AVAX deposits
 * (`nativeDepositsRestricted == false`) and BENQI's `qiAVAX` market operates directly on
 * native AVAX, avoiding unnecessary wrap/unwrap overhead on every stake and unstake
 * (while optional Aave V3 and Aave V4 native routing auto-wraps via `WAVAX`).
 * 2. Ethereum, Arbitrum One, Base, BNB Chain, Monad (`AaveYieldAdapter`): `PortfolioMain` restricts
 * raw native ETH deposits (`nativeDepositsRestricted == true`), wrapping incoming ETH into `WETH`
 * upon deposit and unwrapping on withdrawal only when `Options.UNWRAP` is requested. Accordingly,
 * these adapters operate exclusively on ERC-20 tokens (`WETH`, `USDT`, `USDC`, etc.).
 *
 * Cross-chain design choices (shared symbols & settlement windows):
 * - FIFO idle-first withdrawals & shared-symbol multi-chain fungibility (e.g., `USDC`, `USDT`):
 * `PortfolioSub` maintains a unified fungible L1 ledger across all host chains, while each host chain's
 * `PortfolioMain` + yield adapter stakes into an independent local lending venue using a 1:1 custody
 * FIFO idle-first waterfall (`_ensureLiquidity`). Neither single-chain withdrawals nor cross-chain
 * withdrawals apply synchronous pro-rata haircuts or opportunistic pool pulls during market impairment:
 * early withdrawals within liquid host backing (`idle + poolLiquidity`) settle 1:1 (consuming `idle`
 * first, then `shortfall` from the pool), and withdrawals whose `shortfall` exceeds `poolLiquidity`
 * revert cleanly so bridge payloads remain retriable. Enforcing synchronous haircuts or opportunistic
 * pool redemptions inside cross-chain bridge callbacks would break 1:1 fungibility and introduce
 * relayer gas-starvation / flash-loan timing surfaces. Impairment tail risk is instead managed
 * operationally via conservative per-chain `yieldStakeBps`, automated keeper `rebalanceYield` /
 * admin `withdrawPrincipalToPortfolio` rescues, and L1 `DelayedTransfers` / `AuctionMode` / pause controls.
 * - In-flight cross-chain deposits: `rebalanceYield` intentionally does NOT track or exclude unsettled
 * outbound `DEPOSIT` messages (e.g., via a reverse `DEPOSIT_ACK` / `pendingOutboundDeposits` ledger)
 * to avoid cross-chain ack messaging overhead, liveness risks, and stuck-quota drift if an ack is delayed
 * or fails. The brief settlement-window exposure is bounded by the same operational controls above.
 */
// The code in this file is part of Dexalot project.
// Please see the LICENSE.txt file for licensing info.
// Copyright 2022 Dexalot.
abstract contract BaseYieldAdapter is
    Initializable,
    AccessControlUpgradeable,
    PausableUpgradeable,
    ReentrancyGuardTransient,
    IYieldAdapter
{
    using SafeERC20 for IERC20;

    /// @notice Role authorized to execute periodic yield rebalances and harvests
    bytes32 public constant KEEPER_ROLE = keccak256("KEEPER_ROLE");

    /// @notice Basis points denominator (10,000 = 100%)
    uint256 public constant BPS_DENOMINATOR = 10000;

    /// @notice Address of the PortfolioMain contract that owns user funds
    address public override portfolioMain;

    /**
     * @notice Tracks exact user principal staked per underlying asset (`address(0)` for native gas token)
     * @dev Invariant: `PortfolioMain idle user balance (excluding bridgeFeeCollected) + principalStaked`
     * backs `PortfolioSub tokenTotals` (within `UtilsLibrary.maxRoundingDust` per lending-protocol rounding)
     */
    mapping(address => uint256) public principalStaked;

    /**
     * @notice Cumulative interest withdrawn and credited to `PortfolioMain.bridgeFeeCollected` per asset
     */
    mapping(address => uint256) public totalYieldWithdrawn;

    /// @notice Emitted when the linked `portfolioMain` address is updated
    event PortfolioMainUpdated(address indexed oldPortfolioMain, address indexed newPortfolioMain);
    /// @notice Emitted when an underlying asset's yield market is configured, migrated, or disabled
    event MarketUpdated(address indexed underlyingToken, address indexed yieldToken);
    /// @notice Emitted after `rebalanceYield`, `withdrawPrincipalToPortfolio`, or `reconcilePrincipal` updates `principalStaked`
    event Rebalanced(bytes32 indexed symbol, address indexed token, uint256 newPrincipalStaked);
    /// @notice Emitted when accrued yield is harvested and credited to `PortfolioMain.bridgeFeeCollected`
    event YieldHarvested(bytes32 indexed symbol, address indexed token, uint256 yieldAmount, uint256 cumulativeYield);
    /// @notice Emitted when underlying principal is supplied to the external lending protocol
    event Supplied(address indexed token, uint256 amount);
    /// @notice Emitted when underlying funds are withdrawn from the external lending protocol
    event Withdrawn(address indexed token, uint256 amount);
    /// @notice Emitted when the external rewards controller / comptroller address is updated
    event RewardsControllerUpdated(address indexed newRewardsController);
    /// @notice Emitted when liquidity mining rewards or unsolicited tokens are swept to `_recipient`
    event RewardsClaimedAndSwept(address indexed rewardToken, address indexed recipient, uint256 amount);
    /// @notice Emitted when `DEFAULT_ADMIN_ROLE` reconciles `principalStaked` down to actual underlying balance
    event PrincipalReconciled(address indexed token, uint256 oldPrincipal, uint256 newPrincipal);

    /**
     * @notice Restricts function execution strictly to the configured `portfolioMain` contract
     */
    modifier onlyPortfolioMain() {
        _checkPortfolioMain();
        _;
    }

    /**
     * @notice Restricts function execution to accounts holding `DEFAULT_ADMIN_ROLE`
     */
    modifier onlyAdmin() {
        _checkRole(DEFAULT_ADMIN_ROLE);
        _;
    }

    /**
     * @notice Restricts function execution to accounts holding `DEFAULT_ADMIN_ROLE` or `KEEPER_ROLE`
     */
    modifier onlyAdminOrKeeper() {
        _checkAdminOrKeeper();
        _;
    }

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    /**
     * @notice Initializes shared adapter state, access roles, and linked PortfolioMain
     * @param _portfolioMain Address of PortfolioMain
     */
    function __BaseYieldAdapter_init(address _portfolioMain) internal onlyInitializing {
        UtilsLibrary.checkNonZero(_portfolioMain);

        __AccessControl_init();
        __Pausable_init();

        _grantRole(DEFAULT_ADMIN_ROLE, msg.sender);
        _grantRole(KEEPER_ROLE, msg.sender);

        portfolioMain = _portfolioMain;

        emit PortfolioMainUpdated(address(0), _portfolioMain);
    }

    /**
     * @notice Allows receiving native tokens when redeeming from native yield markets (e.g., BENQI `qiAVAX`)
     */
    receive() external payable {}

    /**
     * @notice Revokes `_role` from `_address`
     * @dev Only callable by `DEFAULT_ADMIN_ROLE`. Reverts on `address(0)`.
     * @param _role Role identifier to revoke
     * @param _address Account to revoke the role from
     */
    function revokeRole(bytes32 _role, address _address) public override(AccessControlUpgradeable) onlyAdmin {
        UtilsLibrary.checkNonZero(_address);
        super.revokeRole(_role, _address);
    }

    /**
     * @notice Pauses rebalancing and yield harvesting operations
     * @dev OPERATIONAL RUNBOOK — Emergency Market Incident Sequence:
     * 1. Call `PortfolioMain.setYieldStakeBps(symbol, 0)` first to revoke ERC-20 allowance from
     * `PortfolioMain` and set target stake to `0`.
     * 2. Call `pause()` to halt `rebalanceYield` and `harvestYield` while keeping user shortfall
     * redemptions (`onWithdraw`), incremental admin rescues (`withdrawPrincipalToPortfolio`),
     * `reconcilePrincipal`, and `sweepToken` operational.
     * 3. Call `withdrawPrincipalToPortfolio(token)` (repeatable as borrower liquidity returns)
     * until `principalStaked[token] == 0`.
     */
    function pause() external onlyAdmin {
        _pause();
    }

    /**
     * @notice Unpauses adapter operations
     */
    function unpause() external onlyAdmin {
        _unpause();
    }

    /**
     * @notice Returns the interest accrued above `principalStaked` for `_token` at the current block
     * @dev Non-view because BENQI's `balanceOfUnderlying` accrues interest on-chain;
     * off-chain callers can use `callStatic.getAccruedYield(_token)` for a zero-gas read.
     * @param _token Underlying ERC-20 address, or `address(0)` for native gas token
     * @return uint256 Accrued yield in underlying token decimals (0 if none)
     */
    function getAccruedYield(address _token) public returns (uint256) {
        uint256 totalUnderlying = getTotalUnderlying(_token);
        uint256 principal = principalStaked[_token];
        return totalUnderlying > principal ? totalUnderlying - principal : 0;
    }

    /**
     * @notice Returns the interest accrued above `principalStaked` for a PortfolioMain `_symbol`
     * @dev Resolves `_symbol` via `_resolveTokenDetails(_symbol).tokenAddress`
     * and delegates to `getAccruedYield`. Off-chain callers can use `callStatic` for a zero-gas read.
     * @param _symbol Symbol of the token in PortfolioMain (e.g., `AVAX`, `WETH`, `USDT`, `USDt`)
     * @return uint256 Accrued yield in underlying token decimals (0 if none)
     */
    function getAccruedYieldBySymbol(bytes32 _symbol) external returns (uint256) {
        IPortfolio.TokenDetails memory details = _resolveTokenDetails(_symbol);
        return getAccruedYield(details.tokenAddress);
    }

    /**
     * @notice Returns the unified maximum rounding dust tolerance for `_token` based on its decimals
     * @param _token Underlying ERC-20 address, or `address(0)` for native gas token (18 decimals)
     * @return uint256 Maximum tolerated rounding dust in underlying token base units
     */
    function _maxRoundingDust(address _token) internal view returns (uint256) {
        uint8 dec = _token == address(0) ? 18 : IERC20Metadata(_token).decimals();
        return UtilsLibrary.maxRoundingDust(dec);
    }

    /**
     * @notice Resolves `TokenDetails` for `_symbol` from `portfolioMain` and reverts if unlisted
     * @param _symbol Symbol of the token in PortfolioMain
     * @return details Token metadata struct from PortfolioMain
     */
    function _resolveTokenDetails(bytes32 _symbol) internal view returns (IPortfolio.TokenDetails memory details) {
        details = IPortfolio(portfolioMain).getTokenDetails(_symbol);
        // Reject unlisted symbols (which return a zeroed struct with details.symbol == bytes32(0))
        // Important for AVAX and other chains where native gas token is supported, because `address(0)`
        // is a valid underlying token address.
        if (details.symbol == bytes32(0)) revert YieldErrors.TokenNotSupported(details.tokenAddress);
    }

    /**
     * @notice Updates the linked PortfolioMain address
     * @dev Only callable by `DEFAULT_ADMIN_ROLE`.
     * OPERATIONAL RUNBOOK: Never re-point `portfolioMain` to a different vault while
     * `hasStakedPrincipal() == true`. Always harvest accrued yield (`harvestYield`) and unwind all
     * staked principal (`withdrawPrincipalToPortfolio`) to the original `PortfolioMain` before
     * re-linking this adapter, otherwise existing staked principal becomes withdrawable by the new vault.
     * @param _portfolioMain New PortfolioMain contract address
     */
    function setPortfolioMain(address _portfolioMain) external override onlyAdmin {
        UtilsLibrary.checkNonZero(_portfolioMain);
        emit PortfolioMainUpdated(portfolioMain, _portfolioMain);
        portfolioMain = _portfolioMain;
    }

    /**
     * @notice Whether this adapter natively stakes `address(0)` without wrapping
     * @dev False by default (ERC-20-only adapters like `AaveYieldAdapter`).
     * Override to `true` in native-capable adapters (`AvalancheYieldAdapter`).
     * @return bool True if native gas token staking is supported directly
     */
    function supportsNative() public view virtual returns (bool) {
        return false;
    }

    /**
     * @notice Withdraws principal from the external yield protocol back to PortfolioMain
     * to cover a user withdrawal shortfall
     * @dev Only callable by PortfolioMain (allowed even while paused so user withdrawals never stall).
     * Reconciles `principalStaked[_token]` via `_recordPrincipalWithdrawn`.
     * @param _token Underlying ERC-20 address, or `address(0)` for native gas token
     * @param _amount Requested underlying shortfall amount to withdraw
     * @return withdrawn Actual underlying amount returned to PortfolioMain
     */
    function onWithdraw(
        address _token,
        uint256 _amount
    ) external virtual override onlyPortfolioMain nonReentrant returns (uint256 withdrawn) {
        UtilsLibrary.checkNonZeroAmount(_amount);
        uint256 currentPrincipal = principalStaked[_token];
        if (currentPrincipal == 0) revert YieldErrors.InsufficientPrincipal();
        if (_amount > currentPrincipal) {
            _amount = currentPrincipal;
        }

        withdrawn = _withdraw(_token, _amount, portfolioMain);
        _recordPrincipalWithdrawn(_token, withdrawn, currentPrincipal);
    }

    /**
     * @notice Rebalances staked principal between PortfolioMain and the underlying yield protocol
     * to align with the target `yieldStakeBps` configured in PortfolioMain
     * @dev Excludes `bridgeFeeCollected` from idle user funds so collected bridge fees and harvested
     * yield are never staked.
     * - If native deposits are restricted on `PortfolioMain`, forces `effectiveStakeBps = 0` so any
     * previously staked native funds can still be unwound safely.
     * - If `PortfolioMain` is paused, skips upward staking (`toStake = 0`) while still permitting
     * downward unwinding back to `PortfolioMain`.
     * - Caps downward unwinding at `getAvailableLiquidity(tokenAddr)` so partial pool illiquidity
     * unwinds all currently liquid cash without reverting.
     * - DESIGN CHOICE (In-Flight Cross-Chain Deposits): Intentionally does NOT track or exclude
     * unsettled outbound `DEPOSIT` messages (e.g., via a reverse `DEPOSIT_ACK` / `pendingOutboundDeposits`
     * ledger). Adding a reverse cross-chain acknowledgment loop across host chains and Dexalot L1
     * introduces extra messaging gas, liveness risk, and stuck-quota drift if an ack is delayed or fails.
     * The low-likelihood tail risk of a permanent lending loss occurring during the brief deposit
     * settlement window is managed operationally via conservative `yieldStakeBps`, periodic keeper
     * rebalancing, `AuctionMode`, `DelayedTransfers` / epoch withdrawal caps, and emergency pauses.
     * Callable by `DEFAULT_ADMIN_ROLE` or `KEEPER_ROLE` when not paused.
     *
     * KEEPER RUNBOOK: Off-chain keepers should simulate `rebalanceYield` via `eth_call` (and check
     * that `newPrincipalStaked` changes meaningfully) before broadcasting on-chain, because already-at-target
     * vaults, paused upward rebalances, and zero-liquidity downward unwinds succeed as no-ops (`Rebalanced`
     * emitted with unchanged `principalStaked`).
     * @param _symbol Symbol of the token to rebalance
     */
    function rebalanceYield(bytes32 _symbol) external whenNotPaused onlyAdminOrKeeper nonReentrant {
        address pm = portfolioMain;
        if (address(IPortfolioMain(pm).yieldAdapter()) != address(this)) revert YieldErrors.AdapterNotActive();
        IPortfolio.TokenDetails memory details = _resolveTokenDetails(_symbol);
        address tokenAddr = details.tokenAddress;

        if (!isTokenSupported(tokenAddr)) revert YieldErrors.TokenNotSupported(tokenAddr);

        uint256 currentPrincipal = principalStaked[tokenAddr];
        bool isNativeRestricted = (tokenAddr == address(0) && IPortfolioMain(pm).nativeDepositsRestricted());
        if (isNativeRestricted && currentPrincipal == 0) {
            revert YieldErrors.TokenNotSupported(tokenAddr);
        }

        uint256 totalIdle = _getBalance(tokenAddr, pm);
        uint256 reservedFees = IPortfolioMain(pm).bridgeFeeCollected(_symbol);
        // Intentionally uses full idle user balance without tracking in-flight L1 DEPOSIT_ACKs
        // to avoid cross-chain ack liveness/accounting complexity; mitigated via yieldStakeBps & L1 caps.
        uint256 userIdle = totalIdle > reservedFees ? totalIdle - reservedFees : 0;
        uint256 effectiveStakeBps = isNativeRestricted ? 0 : uint256(details.yieldStakeBps);

        uint256 targetStaked = ((userIdle + currentPrincipal) * effectiveStakeBps) / BPS_DENOMINATOR;

        if (targetStaked > currentPrincipal && !PausableUpgradeable(pm).paused()) {
            uint256 toStake = UtilsLibrary.min(userIdle, targetStaked - currentPrincipal);
            if (toStake > 0) {
                if (tokenAddr == address(0)) {
                    if (!supportsNative()) revert YieldErrors.TokenNotSupported(tokenAddr);
                    IPortfolioMain(pm).pullNativeForYield(toStake);
                } else {
                    IERC20(tokenAddr).safeTransferFrom(pm, address(this), toStake);
                }
                principalStaked[tokenAddr] = currentPrincipal + toStake;
                _supply(tokenAddr, toStake);
            }
        } else if (currentPrincipal > targetStaked) {
            uint256 toUnstake = UtilsLibrary.min(currentPrincipal - targetStaked, getAvailableLiquidity(tokenAddr));
            if (toUnstake > 0) {
                uint256 withdrawn = _withdraw(tokenAddr, toUnstake, pm);
                _recordPrincipalWithdrawn(tokenAddr, withdrawn, currentPrincipal);
            }
        }

        emit Rebalanced(_symbol, tokenAddr, principalStaked[tokenAddr]);
    }

    /**
     * @notice Harvests accrued yield above `principalStaked` (retaining a 1-wei rounding cushion and
     * capped by `getAvailableLiquidity`) and credits it to `PortfolioMain.bridgeFeeCollected`
     * @dev No `l1Decimals` truncation is needed because harvested yield stays on the host chain
     * and is later withdrawn by admin via `collectBridgeFees`.
     * Increments `totalYieldWithdrawn[tokenAddr]` with cumulative harvested interest.
     *
     * DESIGN CHOICE (Protocol-Owned Yield & 1-Wei Cushion):
     * - Accrued lending interest is protocol-owned revenue credited to `bridgeFeeCollected` rather
     * than distributed to depositors, keeping L1 user balances 1:1 backed by `userIdle + principalStaked`
     * without cross-chain rebase/index accounting.
     * - Intentionally retains a 1-wei cushion above `principalStaked` (and enforces a post-withdraw
     * `getTotalUnderlying >= principal` check) so rebasing/rayMul/share-burn rounding never dips
     * into user principal.
     *
     * OPERATIONAL & KEEPER RUNBOOK:
     * - Off-chain keepers should simulate `harvestYield` via `eth_call` before broadcasting; it reverts
     * with `NoYieldAvailable` when `totalUnderlying <= principalStaked + 1`, when market liquidity is `0`,
     * or when protocol share-burn ceil rounding would reduce remaining underlying below `principalStaked`.
     * - Adapter Detachment / Token Delisting Order: ALWAYS execute `harvestYield(_symbol)` while this
     * adapter is still active on `PortfolioMain` (`yieldAdapter() == address(this)`), the symbol is still
     * listed on `PortfolioMain`, and the market route is still enabled; detaching the adapter, removing
     * the token, or disabling the route first blocks `harvestYield` from redeeming residual yield.
     * @param _symbol Symbol of the token whose yield should be harvested
     */
    function harvestYield(bytes32 _symbol) external whenNotPaused onlyAdminOrKeeper nonReentrant {
        address pm = portfolioMain;
        if (address(IPortfolioMain(pm).yieldAdapter()) != address(this)) revert YieldErrors.AdapterNotActive();
        IPortfolio.TokenDetails memory details = _resolveTokenDetails(_symbol);
        address tokenAddr = details.tokenAddress;

        if (!isTokenSupported(tokenAddr)) revert YieldErrors.TokenNotSupported(tokenAddr);

        if (tokenAddr == address(0) && IPortfolioMain(pm).nativeDepositsRestricted()) {
            revert YieldErrors.TokenNotSupported(tokenAddr);
        }

        uint256 totalUnderlying = getTotalUnderlying(tokenAddr);
        uint256 principal = principalStaked[tokenAddr];

        // Leave a 1-wei rounding cushion so protocol scaled-balance rounding (e.g., Aave rayMul/rayDiv
        // or BENQI share math) never leaves the remaining position below `principalStaked`.
        if (totalUnderlying <= principal + 1) revert YieldErrors.NoYieldAvailable();

        uint256 yieldAmount = UtilsLibrary.min(totalUnderlying - principal - 1, getAvailableLiquidity(tokenAddr));
        if (yieldAmount == 0) revert YieldErrors.NoYieldAvailable();

        // Redeem yield to this adapter first, then forward to PortfolioMain.creditYieldToBridgeFees
        uint256 withdrawn = _withdraw(tokenAddr, yieldAmount, address(this));
        if (withdrawn == 0) revert YieldErrors.NoYieldAvailable();
        if (getTotalUnderlying(tokenAddr) < principal) revert YieldErrors.NoYieldAvailable();

        totalYieldWithdrawn[tokenAddr] += withdrawn;

        if (tokenAddr == address(0)) {
            IPortfolioMain(pm).creditYieldToBridgeFees{value: withdrawn}(_symbol, withdrawn);
        } else {
            _forceApprove(tokenAddr, pm, withdrawn);
            IPortfolioMain(pm).creditYieldToBridgeFees(_symbol, withdrawn);
        }

        emit YieldHarvested(_symbol, tokenAddr, withdrawn, totalYieldWithdrawn[tokenAddr]);
    }
    /**
     * @notice Reconciles `principalStaked[_token]` after a redemption returns `_withdrawn`
     * @dev Resets `principalStaked[_token]` to 0 if the entire tracked principal was redeemed or if the
     * underlying lending position is empty (`remainingUnderlying == 0`). Clamps protocol scaled-balance
     * or share rounding drift within `_maxRoundingDust(_token)` down to `remainingUnderlying` so
     * partial withdrawals never leave `principalStaked` above actual underlying due to sub-cent dust,
     * while leaving any larger discrepancy unmasked for admin inspection / `reconcilePrincipal`.
     * @param _token Underlying asset address (`address(0)` for native gas token)
     * @param _withdrawn Actual underlying amount returned by `_withdraw`
     * @param _currentPrincipal Cached pre-withdrawal `principalStaked[_token]` value
     */
    function _recordPrincipalWithdrawn(address _token, uint256 _withdrawn, uint256 _currentPrincipal) internal {
        if (_withdrawn >= _currentPrincipal) {
            principalStaked[_token] = 0;
            return;
        }
        uint256 remainingUnderlying = getTotalUnderlying(_token);
        if (remainingUnderlying == 0) {
            principalStaked[_token] = 0;
        } else {
            uint256 newPrincipal = _currentPrincipal - _withdrawn;
            if (newPrincipal > remainingUnderlying && newPrincipal - remainingUnderlying <= _maxRoundingDust(_token)) {
                newPrincipal = remainingUnderlying;
            }
            principalStaked[_token] = newPrincipal;
        }
    }

    /**
     * @notice Statelessly verifies a protocol supply crediting `_credited` underlying units, reconciles
     * sub-dust mint truncation on `principalStaked[_token]`, and emits `Supplied`
     * @dev Only reachable from `rebalanceYield` (`onlyAdminOrKeeper`), so external users can never
     * trigger or grief supply rounding truncation. Reverts with `MintFailed(0)` if `_credited == 0`
     * or `MintFailed(loss)` if single-supply truncation exceeds `_maxRoundingDust(_token)`.
     * @param _token Underlying asset address (`address(0)` for native gas token)
     * @param _amount Nominal underlying amount supplied
     * @param _credited Actual underlying position increase (`postUnderlying - preUnderlying`)
     */
    function _recordPrincipalSupplied(address _token, uint256 _amount, uint256 _credited) internal {
        if (_credited == 0) revert YieldErrors.MintFailed(0);
        if (_credited < _amount) {
            uint256 loss = _amount - _credited;
            if (loss > _maxRoundingDust(_token)) revert YieldErrors.MintFailed(loss);
            principalStaked[_token] -= loss;
        }
        emit Supplied(_token, _credited);
    }

    /**
     * @notice Admin accounting escape hatch to sync `principalStaked[_token]` down to actual
     * `getTotalUnderlying(_token)` (or `0` unconditionally if `principalStaked[_token] <= _maxRoundingDust(_token)`,
     * even if receipt-token donations inflated `getTotalUnderlying(_token)`)
     * @dev Only callable by `DEFAULT_ADMIN_ROLE` (allowed while paused). Replaces stateful cross-epoch
     * dust/recovery tracking with an explicit governance control to avoid multi-step share-burn rounding.
     *
     * OPERATIONAL RUNBOOK:
     * - WHEN TO CALL: Only (1) to clear sub-share rounding dust (`<= _maxRoundingDust(_token)`) blocking
     * market disablement or adapter replacement, or (2) after a permanent, finalized external lending
     * protocol loss / bad-debt write-off where no further on-chain position recovery will occur.
     * - DO NOT CALL during transient pool illiquidity, market pauses, or active exploit/bad-debt recovery
     * proceedings. Because `harvestYield` treats `getTotalUnderlying - principalStaked` as yield
     * credited to `bridgeFeeCollected` (excluded from user idle backing), writing down `principalStaked`
     * prematurely before an external recovery completes would classify later recovered principal as
     * protocol fees unless manually redeposited into `PortfolioMain` idle by the admin.
     * @param _token Underlying asset address (`address(0)` for native gas token)
     */
    function reconcilePrincipal(address _token) external onlyAdmin nonReentrant {
        uint256 oldPrincipal = principalStaked[_token];
        if (oldPrincipal == 0) return;

        uint256 maxDust = _maxRoundingDust(_token);
        if (oldPrincipal <= maxDust) {
            principalStaked[_token] = 0;
            emit PrincipalReconciled(_token, oldPrincipal, 0);
            emit Rebalanced(bytes32(0), _token, 0);
            return;
        }

        uint256 underlying = getTotalUnderlying(_token);
        if (oldPrincipal > underlying) {
            uint256 newPrincipal = underlying <= maxDust ? 0 : underlying;
            principalStaked[_token] = newPrincipal;
            emit PrincipalReconciled(_token, oldPrincipal, newPrincipal);
            emit Rebalanced(bytes32(0), _token, newPrincipal);
        }
    }

    /**
     * @notice Sweeps unsolicited ERC-20 tokens (third-party airdrops or accidental direct transfers)
     * held directly by the adapter to `_recipient`
     * @dev Blocks sweeping protocol share tokens (`aToken` / `qiToken`) so staked principal can
     * never be touched. Because all adapter rebalance/withdrawal/harvest paths are `nonReentrant`
     * and leave 0 idle underlying in the adapter upon completion, any raw underlying ERC-20
     * balance sitting in the adapter at rest is guaranteed to be unsolicited dust/airdrops.
     * @param _token ERC-20 token address to sweep
     * @param _recipient Destination address receiving the swept tokens
     */
    function sweepToken(address _token, address _recipient) external onlyAdmin nonReentrant {
        UtilsLibrary.checkNonZero(_token);
        UtilsLibrary.checkNonZero(_recipient);
        if (_isProtocolShare(_token)) _revertInvalidMarket();

        uint256 balance = _getBalance(_token);
        if (balance > 0) {
            _safeTransfer(_token, _recipient, balance);
            emit RewardsClaimedAndSwept(_token, _recipient, balance);
        }
    }

    /**
     * @notice Returns true if any token registered in `PortfolioMain` still has non-zero `principalStaked`
     * @dev Purely reads `principalStaked` without calling external lending protocols so receipt-token
     * donations or malfunctioning markets can never block `PortfolioMain.setYieldAdapter`.
     * Admin should harvest any accrued yield before replacing the adapter.
     * @return bool True if any registered asset has staked principal remaining
     */
    function hasStakedPrincipal() external view override returns (bool) {
        IPortfolio pm = IPortfolio(portfolioMain);
        bytes32[] memory tokens = pm.getTokenList();
        uint256 len = tokens.length;
        for (uint256 i = 0; i < len; ) {
            address tokenAddr = pm.getTokenDetails(tokens[i]).tokenAddress;
            if (principalStaked[tokenAddr] > 0) {
                return true;
            }
            unchecked {
                ++i;
            }
        }
        return false;
    }

    /**
     * @notice Redeems up to `min(principalStaked[_token], getAvailableLiquidity(_token))` back to `PortfolioMain`
     * @dev Only callable by `DEFAULT_ADMIN_ROLE` (allowed while paused so admin can incrementally rescue
     * available liquidity during partial market illiquidity without unpausing `rebalanceYield`).
     * Returns `0` without reverting when `principalStaked == 0` or `getAvailableLiquidity(_token) == 0`
     * (e.g., 100% utilization or paused external reserve). Clears any sub-share rounding residual
     * within `_maxRoundingDust(_token)` once unwound so market disablement and adapter replacement
     * are never blocked.
     *
     * OPERATIONAL RUNBOOK — Disabling / Migrating a Market or Replacing the Adapter:
     * 1. Call `PortfolioMain.setYieldStakeBps(_symbol, 0)` so idle funds are not re-staked.
     * 2. Call `harvestYield(_symbol)` (while unpaused and still active on `PortfolioMain`) OR call it
     * immediately after `withdrawPrincipalToPortfolio(_token)` and BEFORE disabling/re-routing the
     * market or calling `PortfolioMain.setYieldAdapter(...)`, so accrued yield is never stranded.
     * 3. Call `withdrawPrincipalToPortfolio(_token)` (repeating if partially illiquid) until
     * `principalStaked[_token] == 0`.
     * 4. Disable/re-point the market route or swap `PortfolioMain.setYieldAdapter(newAdapter)`.
     * @param _token Underlying asset address (`address(0)` for native gas token)
     * @return withdrawn Actual underlying amount redeemed and returned to `PortfolioMain`
     */
    function withdrawPrincipalToPortfolio(address _token) external onlyAdmin nonReentrant returns (uint256 withdrawn) {
        uint256 principal = principalStaked[_token];
        if (principal == 0) return 0;

        uint256 liq = getAvailableLiquidity(_token);
        uint256 toWithdraw = principal > liq ? liq : principal;
        if (toWithdraw == 0) {
            if (principal <= _maxRoundingDust(_token)) {
                principalStaked[_token] = 0;
                emit Rebalanced(bytes32(0), _token, 0);
            }
            return 0;
        }

        withdrawn = _withdraw(_token, toWithdraw, portfolioMain);
        _recordPrincipalWithdrawn(_token, withdrawn, principal);

        // Clear any sub-share rounding residual within the unified dust tolerance so market
        // disablement and adapter replacement are never blocked.
        uint256 remaining = principalStaked[_token];
        if (remaining > 0 && remaining <= _maxRoundingDust(_token)) {
            principalStaked[_token] = 0;
            remaining = 0;
        }
        emit Rebalanced(bytes32(0), _token, remaining);
    }

    /**
     * @dev Shared modifier guard reverting with `UnauthorizedCaller` unless `msg.sender == portfolioMain`
     */
    function _checkPortfolioMain() internal view {
        if (msg.sender != portfolioMain) revert DexalotErrors.UnauthorizedCaller();
    }

    /**
     * @dev Shared modifier guard reverting unless `msg.sender` holds `DEFAULT_ADMIN_ROLE` or `KEEPER_ROLE`
     */
    function _checkAdminOrKeeper() internal view {
        if (!hasRole(DEFAULT_ADMIN_ROLE, msg.sender) && !hasRole(KEEPER_ROLE, msg.sender)) {
            revert DexalotErrors.UnauthorizedCaller();
        }
    }

    /**
     * @dev Shared revert helper for `YieldErrors.InvalidMarketConfiguration()` to deduplicate bytecode across adapters
     */
    function _revertInvalidMarket() internal pure {
        revert YieldErrors.InvalidMarketConfiguration();
    }

    /**
     * @dev Shared `SafeERC20.forceApprove` wrapper to avoid inlining SafeERC20 approval bytecode at every call site
     * @param _token ERC-20 token address
     * @param _spender Spender address receiving allowance
     * @param _amount Exact allowance amount to set
     */
    function _forceApprove(address _token, address _spender, uint256 _amount) internal {
        IERC20(_token).forceApprove(_spender, _amount);
    }

    /**
     * @dev Shared `SafeERC20.safeTransfer` wrapper to avoid inlining SafeERC20 transfer bytecode at every call site
     * @param _token ERC-20 token address
     * @param _to Recipient address
     * @param _amount Amount of tokens to transfer
     */
    function _safeTransfer(address _token, address _to, uint256 _amount) internal {
        IERC20(_token).safeTransfer(_to, _amount);
    }

    /**
     * @notice Transfers native gas tokens safely using a low-level call
     * @param _to Recipient address
     * @param _amount Amount of native tokens to send
     */
    function _sendNative(address _to, uint256 _amount) internal {
        UtilsLibrary.sendNative(_to, _amount);
    }

    /**
     * @notice Returns this adapter's balance of `_token` (`address(0)` for native gas token)
     * @param _token Underlying ERC-20 address, or `address(0)` for native gas token
     * @return uint256 Token balance held by this adapter
     */
    function _getBalance(address _token) internal view returns (uint256) {
        return UtilsLibrary.getBalance(_token, address(this));
    }

    /**
     * @notice Returns `_account`'s balance of `_token` (`address(0)` for native gas token)
     * @param _token Underlying ERC-20 address, or `address(0)` for native gas token
     * @param _account Account whose balance is queried
     * @return uint256 Token balance held by `_account`
     */
    function _getBalance(address _token, address _account) internal view returns (uint256) {
        return UtilsLibrary.getBalance(_token, _account);
    }

    /**
     * @notice Supplies `_amount` of `_token` into the underlying yield protocol
     * @param _token Underlying ERC-20 address, or `address(0)` for native gas token
     * @param _amount Amount to supply
     */
    function _supply(address _token, uint256 _amount) internal virtual;

    /**
     * @notice Withdraws `_amount` of `_token` from the underlying yield protocol to `_recipient`
     * @param _token Underlying ERC-20 address, or `address(0)` for native gas token
     * @param _amount Amount to withdraw
     * @param _recipient Address receiving the redeemed funds
     * @return uint256 Actual underlying amount withdrawn
     */
    function _withdraw(address _token, uint256 _amount, address _recipient) internal virtual returns (uint256);

    /**
     * @notice Returns the unborrowed liquid cash currently available in the underlying lending market
     * @param _token Underlying asset address (`address(0)` for native gas token)
     * @return uint256 Available liquid underlying tokens in the lending market
     */
    function getAvailableLiquidity(address _token) public view virtual override returns (uint256);

    /**
     * @notice Whether the given token is a protocol receipt/share token (e.g., `aToken` or `qiToken`)
     * representing staked user principal
     * @dev Overridden in subclasses so `sweepToken` cannot extract staked principal shares
     * @return bool True if the token is a protected protocol share token
     */
    function _isProtocolShare(address) internal view virtual returns (bool) {
        return false;
    }

    /**
     * @notice Returns whether `_token` has a configured yield market in this adapter
     * @param _token Underlying asset address (`address(0)` for native gas token)
     * @return bool True if `_token` is supported by this adapter
     */
    function isTokenSupported(address _token) public view virtual override returns (bool);

    /**
     * @notice Returns the total underlying balance (principal + accrued interest) held by this adapter
     * @dev Non-view because lending protocols such as BENQI accrue interest inside `balanceOfUnderlying`
     * @param _token Underlying asset address (`address(0)` for native gas token)
     * @return uint256 Total underlying position in underlying token decimals
     */
    function getTotalUnderlying(address _token) public virtual override returns (uint256);

    /**
     * @dev Upgradeable storage gap for `BaseYieldAdapter`.
     * UPGRADE RUNBOOK: `BaseYieldAdapter` is inherited by `AaveYieldAdapter` and `AvalancheYieldAdapter` behind Transparent Upgradeable Proxies. Adding any new state variable
     * to `BaseYieldAdapter` MUST decrement `__gap` by the exact number of 32-byte storage slots
     * consumed, otherwise child adapter storage slots will shift and corrupt live state on upgrade.
     */
    uint256[50] private __gap;
}
