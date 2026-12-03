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
 *      rebalancing, admin principal dust reconciliation, and harvesting accrued protocol yield into
 *      `PortfolioMain.bridgeFeeCollected`.
 *
 *      Keeper-Driven Vault Buffer architecture:
 *      - User deposits stay idle in `PortfolioMain` and never supply into lending pools directly; only
 *        `KEEPER_ROLE` / `DEFAULT_ADMIN_ROLE` supplies or unwinds toward `yieldStakeBps` via `rebalanceYield`,
 *        eliminating user-triggered supply rounding-griefing vectors and lending-pool gas overhead on deposits.
 *      - User withdrawals consume `PortfolioMain` idle reserves first and invoke `onWithdraw` strictly for
 *        any mandatory `shortfall` exceeding idle reserves.
 *      - Stateless per-operation rounding tolerances (`_maxRoundingDust`) bound lending-pool share/index
 *        truncation without cross-epoch debt counters, paired with `DEFAULT_ADMIN_ROLE` `reconcilePrincipal`.
 *
 *      Multi-chain native vs. wrapped asset architecture:
 *      - Supports both native gas tokens (`address(0)`) and standard ERC-20 tokens so child adapters
 *        can match the native/wrapped model of their host chain's `PortfolioMain`:
 *        1. Avalanche C-Chain (`AvalancheYieldAdapter`): `PortfolioMain` allows raw native AVAX deposits
 *           (`nativeDepositsRestricted == false`) and BENQI's `qiAVAX` market operates directly on
 *           native AVAX, avoiding unnecessary wrap/unwrap overhead on every stake and unstake
 *           (while optional Aave V4 native routing auto-wraps via `WAVAX`).
 *        2. Arbitrum One, Base & other chains (`AaveAdapter`, `AaveV4Adapter`): `PortfolioMain` restricts
 *           raw native ETH deposits (`nativeDepositsRestricted == true`), wrapping incoming ETH into `WETH`
 *           upon deposit and unwrapping on withdrawal only when `Options.UNWRAP` is requested. Accordingly,
 *           these adapters operate exclusively on ERC-20 tokens (`WETH`, `USDT`, `USDC`, etc.).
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
     *      backs `PortfolioSub tokenTotals` (within `UtilsLibrary.maxRoundingDust` per lending-protocol rounding)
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
        if (msg.sender != portfolioMain) revert DexalotErrors.UnauthorizedCaller();
        _;
    }

    /**
     * @notice Restricts function execution to accounts holding `DEFAULT_ADMIN_ROLE` or `KEEPER_ROLE`
     */
    modifier onlyAdminOrKeeper() {
        if (!hasRole(DEFAULT_ADMIN_ROLE, msg.sender) && !hasRole(KEEPER_ROLE, msg.sender)) {
            revert DexalotErrors.UnauthorizedCaller();
        }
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
        if (_portfolioMain == address(0)) revert DexalotErrors.ZeroAddress();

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
    function revokeRole(
        bytes32 _role,
        address _address
    ) public override(AccessControlUpgradeable) onlyRole(DEFAULT_ADMIN_ROLE) {
        if (_address == address(0)) revert DexalotErrors.ZeroAddress();
        super.revokeRole(_role, _address);
    }

    /**
     * @notice Pauses rebalancing and yield harvesting operations
     * @dev Does not block `onWithdraw` or `withdrawPrincipalToPortfolio` so user withdrawals remain uninterrupted
     */
    function pause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _pause();
    }

    /**
     * @notice Unpauses adapter operations
     */
    function unpause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _unpause();
    }

    /**
     * @notice Returns the interest accrued above `principalStaked` for `_token` at the current block
     * @dev Non-view because BENQI's `balanceOfUnderlying` accrues interest on-chain;
     *      off-chain callers can use `callStatic.getAccruedYield(_token)` for a zero-gas read.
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
     *      and delegates to `getAccruedYield`. Off-chain callers can use `callStatic` for a zero-gas read.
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
     * @dev Only callable by `DEFAULT_ADMIN_ROLE`
     * @param _portfolioMain New PortfolioMain contract address
     */
    function setPortfolioMain(address _portfolioMain) external override onlyRole(DEFAULT_ADMIN_ROLE) {
        if (_portfolioMain == address(0)) revert DexalotErrors.ZeroAddress();
        emit PortfolioMainUpdated(portfolioMain, _portfolioMain);
        portfolioMain = _portfolioMain;
    }

    /**
     * @notice Whether this adapter natively stakes `address(0)` without wrapping
     * @dev False by default (ERC-20-only adapters like `AaveAdapter` and `AaveV4Adapter`).
     *      Override to `true` in native-capable adapters (`AvalancheYieldAdapter`).
     * @return bool True if native gas token staking is supported directly
     */
    function supportsNative() public view virtual returns (bool) {
        return false;
    }

    /**
     * @notice Withdraws principal from the external yield protocol back to PortfolioMain
     *         to cover a user withdrawal shortfall
     * @dev Only callable by PortfolioMain (allowed even while paused so user withdrawals never stall).
     *      Reconciles `principalStaked[_token]` via `_recordPrincipalWithdrawn`.
     * @param _token Underlying ERC-20 address, or `address(0)` for native gas token
     * @param _amount Requested underlying shortfall amount to withdraw
     * @return withdrawn Actual underlying amount returned to PortfolioMain
     */
    function onWithdraw(
        address _token,
        uint256 _amount
    ) external virtual override onlyPortfolioMain nonReentrant returns (uint256 withdrawn) {
        if (_amount == 0) revert DexalotErrors.ZeroAmount();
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
     *         to align with the target `yieldStakeBps` configured in PortfolioMain
     * @dev Excludes `bridgeFeeCollected` from idle user funds so collected bridge fees and harvested
     *      yield are never staked.
     *      - If native deposits are restricted on `PortfolioMain`, forces `effectiveStakeBps = 0` so any
     *        previously staked native funds can still be unwound safely.
     *      - If `PortfolioMain` is paused, skips upward staking (`toStake = 0`) while still permitting
     *        downward unwinding back to `PortfolioMain`.
     *      - Caps downward unwinding at `getAvailableLiquidity(tokenAddr)` so partial pool illiquidity
     *        unwinds all currently liquid cash without reverting.
     *      Callable by `DEFAULT_ADMIN_ROLE` or `KEEPER_ROLE` when not paused.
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
     * @notice Harvests 100% of accrued yield above `principalStaked` and credits it to
     *         `PortfolioMain.bridgeFeeCollected` on the host chain
     * @dev No `l1Decimals` truncation is needed because harvested yield stays on the host chain
     *      and is later withdrawn by admin via `collectBridgeFees`.
     *      Increments `totalYieldWithdrawn[tokenAddr]` with cumulative harvested interest.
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
            IERC20(tokenAddr).safeIncreaseAllowance(pm, withdrawn);
            IPortfolioMain(pm).creditYieldToBridgeFees(_symbol, withdrawn);
        }

        emit YieldHarvested(_symbol, tokenAddr, withdrawn, totalYieldWithdrawn[tokenAddr]);
    }

    /**
     * @notice Reconciles `principalStaked[_token]` after a redemption returns `_withdrawn`
     * @dev Resets `principalStaked[_token]` to 0 if the entire tracked principal was redeemed or if the
     *      underlying lending position is empty (`remainingUnderlying == 0`). Clamps protocol scaled-balance
     *      or share rounding drift within `_maxRoundingDust(_token)` down to `remainingUnderlying` so
     *      partial withdrawals never leave `principalStaked` above actual underlying due to sub-cent dust,
     *      while leaving any larger discrepancy unmasked for admin inspection / `reconcilePrincipal`.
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
     *         sub-dust mint truncation on `principalStaked[_token]`, and emits `Supplied`
     * @dev Only reachable from `rebalanceYield` (`onlyAdminOrKeeper`), so external users can never
     *      trigger or grief supply rounding truncation. Reverts with `MintFailed(0)` if `_credited == 0`
     *      or `MintFailed(loss)` if single-supply truncation exceeds `_maxRoundingDust(_token)`.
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
     *         `getTotalUnderlying(_token)` (or `0` if only sub-dust `<= _maxRoundingDust(_token)` remains)
     * @dev Only callable by `DEFAULT_ADMIN_ROLE` (allowed while paused). Replaces stateful cross-epoch
     *      dust tracking with an explicit admin control if abnormal lending-market rounding or residual
     *      sub-share dust ever leaves `principalStaked[_token] > getTotalUnderlying(_token)`.
     * @param _token Underlying asset address (`address(0)` for native gas token)
     */
    function reconcilePrincipal(address _token) external onlyRole(DEFAULT_ADMIN_ROLE) nonReentrant {
        uint256 oldPrincipal = principalStaked[_token];
        if (oldPrincipal == 0) return;

        uint256 underlying = getTotalUnderlying(_token);
        uint256 maxDust = _maxRoundingDust(_token);
        uint256 newPrincipal = oldPrincipal;

        if (underlying <= maxDust && oldPrincipal <= maxDust) {
            newPrincipal = 0;
        } else if (oldPrincipal > underlying) {
            newPrincipal = underlying <= maxDust ? 0 : underlying;
        }

        if (newPrincipal != oldPrincipal) {
            principalStaked[_token] = newPrincipal;
            emit PrincipalReconciled(_token, oldPrincipal, newPrincipal);
            emit Rebalanced(bytes32(0), _token, newPrincipal);
        }
    }

    /**
     * @notice Sweeps unsolicited ERC-20 tokens (third-party airdrops or accidental direct transfers)
     *         held directly by the adapter to `_recipient`
     * @dev Blocks sweeping protocol share tokens (`aToken` / `qiToken`) so staked principal can
     *      never be touched. Because all adapter rebalance/withdrawal/harvest paths are `nonReentrant`
     *      and leave 0 idle underlying in the adapter upon completion, any raw underlying ERC-20
     *      balance sitting in the adapter at rest is guaranteed to be unsolicited dust/airdrops.
     * @param _token ERC-20 token address to sweep
     * @param _recipient Destination address receiving the swept tokens
     */
    function sweepToken(address _token, address _recipient) external onlyRole(DEFAULT_ADMIN_ROLE) nonReentrant {
        if (_token == address(0) || _recipient == address(0)) revert DexalotErrors.ZeroAddress();
        if (_isProtocolShare(_token)) revert YieldErrors.InvalidMarketConfiguration();

        uint256 balance = _getBalance(_token);
        if (balance > 0) {
            IERC20(_token).safeTransfer(_recipient, balance);
            emit RewardsClaimedAndSwept(_token, _recipient, balance);
        }
    }

    /**
     * @notice Returns true if any token registered in `PortfolioMain` still has non-zero `principalStaked`
     * @dev Purely reads `principalStaked` without calling external lending protocols so receipt-token
     *      donations or malfunctioning markets can never block `PortfolioMain.setYieldAdapter`.
     *      Admin should harvest any accrued yield before replacing the adapter.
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
     * @notice Redeems all tracked staked principal for `_token` back to `PortfolioMain`
     * @dev Only callable by `DEFAULT_ADMIN_ROLE` (allowed while paused so admin can unwind positions
     *      before disabling a market or replacing the adapter). Clears any sub-share rounding residual
     *      within `_maxRoundingDust(_token)` so market disablement and adapter replacement are never blocked.
     *      Operational sequence for disabling/migrating a market: always call `harvestYield(_symbol)`
     *      before `withdrawPrincipalToPortfolio(_token)` -> disabling/re-routing the market, so accrued
     *      yield is not left behind in an old/frozen lending market.
     * @param _token Underlying asset address (`address(0)` for native gas token)
     * @return withdrawn Actual underlying amount redeemed and returned to `PortfolioMain`
     */
    function withdrawPrincipalToPortfolio(
        address _token
    ) external onlyRole(DEFAULT_ADMIN_ROLE) nonReentrant returns (uint256 withdrawn) {
        uint256 principal = principalStaked[_token];
        if (principal == 0) return 0;

        withdrawn = _withdraw(_token, principal, portfolioMain);
        _recordPrincipalWithdrawn(_token, withdrawn, principal);

        // Clear any sub-share rounding residual within the unified dust tolerance so market
        // disablement and adapter replacement are never blocked.
        if (principalStaked[_token] > 0 && principalStaked[_token] <= _maxRoundingDust(_token)) {
            principalStaked[_token] = 0;
        }
        emit Rebalanced(bytes32(0), _token, principalStaked[_token]);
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
     * @notice Whether `_token` is a protocol receipt/share token (e.g., `aToken` or `qiToken`)
     *         representing staked user principal
     * @dev Overridden in subclasses so `sweepToken` cannot extract staked principal shares
     * @param _token Token address to check
     * @return bool True if `_token` is a protected protocol share token
     */
    function _isProtocolShare(address _token) internal view virtual returns (bool) {
        _token;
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

    uint256[50] private __gap;
}
