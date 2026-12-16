// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import "./BaseYieldAdapter.sol";
import "../interfaces/IAaveV3Interfaces.sol";
import "../interfaces/IAaveV4Interfaces.sol";
import "../library/AaveV3Logic.sol";
import "../library/AaveV4Logic.sol";

/**
 * @title AaveYieldAdapter
 * @notice Unified per-token yield router integrating Dexalot PortfolioMain with both Aave V3 (`Pool` / `aToken`)
 * and Aave V4 (`Spoke` / `Hub`) markets on EVM chains (e.g., Ethereum, Arbitrum One, Base, BNB Chain, Monad).
 * @dev Allows admins to route each ERC-20 token independently to whichever Aave version has deeper liquidity,
 * and can be deployed on chains where only Aave V3 (or only Aave V4) currently exists by passing `address(0)`
 * for the unconfigured protocol during `initialize` and enabling it later without upgrading the proxy.
 *
 * Design rationale — ERC-20 only on non-Avalanche chains (no `WrappedTokenGatewayV3`), extensible by `AvalancheYieldAdapter`:
 * - On chains with `nativeDepositsRestricted == true` (Arbitrum One, Base, etc.), incoming native ETH deposits
 * are wrapped into `WETH` inside `PortfolioMain.depositNative`, held as ERC-20 `WETH`, and unwrapped only upon
 * withdrawal when `Options.UNWRAP` is requested. `AaveYieldAdapter` interacts directly with `IAaveV3Pool` /
 * `IAaveV4Spoke` for `WETH` and all other ERC-20 reserves (`USDC`, `USDT`, etc.), avoiding the complexity and
 * extra approval hops of Aave's `WrappedTokenGatewayV3` (`_resolveAaveAsset` rejects `address(0)`).
 * - In Aave V3, positions are represented by rebasing ERC-20 `aToken` contracts (`isAToken` blocks `sweepToken`).
 * In Aave V4, positions are non-tokenized (tracked inside the `Spoke` by `(reserveId, user)`) and liquidity sits
 * centrally in each reserve's `Hub`.
 * - `AvalancheYieldAdapter` inherits directly from `AaveYieldAdapter`, overriding `_resolveAaveAsset` to map
 * native `AVAX` (`address(0)`) to `WAVAX` and adding `Venue.BENQI` support on top of Aave V3 and Aave V4.
 *
 * Canonical Aave V3 `PoolAddressesProvider` Reference Addresses:
 * - Avalanche C-Chain (43114): 0xa97684ead0e402dC232d5A977953DF7ECBaB3CDb
 * - Arbitrum One (42161):      0xa97684ead0e402dC232d5A977953DF7ECBaB3CDb
 * - Base (8453):               0xe20fCBdBfFC4Dd138cE8b2E6FBb6CB49777ad64D
 * - BNB Chain (56):            0xff75B6da14FfbbfD355Daf7a2731456b3562Ba6D
 */

// The code in this file is part of Dexalot project.
// Please see the LICENSE.txt file for licensing info.
// Copyright 2022 Dexalot.

contract AaveYieldAdapter is BaseYieldAdapter {
    /// @notice Contract version
    bytes32 public constant VERSION = bytes32("1.0.0");

    /// @notice Supported external lending venues (`BENQI` is used only by `AvalancheYieldAdapter`)
    enum Venue {
        NONE,
        AAVE_V3,
        AAVE_V4,
        BENQI
    }

    /// @notice Per-token yield routing configuration
    struct RouteConfig {
        /// @dev Active lending venue (`Venue.NONE` if unconfigured)
        Venue venue;
        /// @dev Aave V3 `aToken`, Aave V4 `ISpoke`, or BENQI `qiToken` address depending on `venue`
        address target;
        /// @dev Aave V4 Spoke `reserveId` (`0` for `Venue.AAVE_V3` and `Venue.BENQI`)
        uint256 reserveId;
    }

    /// @notice Per-token routing configuration (`address(0)` for native gas token on subclasses, or ERC-20 address)
    mapping(address => RouteConfig) public tokenRoutes;

    /// @notice Aave V3 PoolAddressesProvider registry contract (`address(0)` if Aave V3 is not configured)
    IPoolAddressesProvider public addressesProvider;

    /// @notice Aave V3 Pool contract resolved from `addressesProvider` (`address(0)` if Aave V3 is not configured)
    IAaveV3Pool public aavePool;

    /// @notice Aave V3 RewardsController contract used to claim liquidity mining incentives
    IAaveRewardsController public rewardsController;

    /// @notice Active Aave V3 `aToken` addresses tracked for batch reward claiming
    address[] public supportedATokens;

    /// @notice Reverse mapping tracking active Aave V3 `aToken` addresses so `sweepToken` cannot touch staked shares
    mapping(address => bool) public isAToken;

    /// @notice Default Aave V4 Spoke contract (`address(0)` if Aave V4 is not configured on this chain yet)
    IAaveV4Spoke public defaultAaveV4Spoke;

    /// @notice Emitted when a token's yield venue, target contract, or Aave V4 reserveId is updated or disabled
    event TokenRouteUpdated(
        address indexed underlyingToken,
        Venue indexed venue,
        address indexed target,
        uint256 reserveId
    );
    /// @notice Emitted when the Aave V3 PoolAddressesProvider and resolved Pool are updated
    event AaveV3ProviderUpdated(address indexed provider, address indexed pool);
    /// @notice Emitted when the default Aave V4 Spoke address is updated
    event DefaultAaveV4SpokeUpdated(address indexed newDefaultSpoke);

    /**
     * @notice Initializes the AaveYieldAdapter proxy
     * @dev Either `_addressesProvider` (Aave V3) or `_defaultAaveV4Spoke` (Aave V4) may be `address(0)`
     * at deployment if only one Aave version is available on the host chain; the other can be configured
     * later via `setAaveV3Provider` or `setDefaultAaveV4Spoke` without upgrading the proxy.
     * @param _portfolioMain Address of PortfolioMain
     * @param _addressesProvider Optional Aave V3 PoolAddressesProvider (`address(0)` if V3 not used yet)
     * @param _defaultAaveV4Spoke Optional default Aave V4 Spoke (`address(0)` if V4 not deployed on chain yet)
     */
    function initialize(
        address _portfolioMain,
        address _addressesProvider,
        address _defaultAaveV4Spoke
    ) external initializer {
        __AaveYieldAdapter_init(_portfolioMain, _addressesProvider, _defaultAaveV4Spoke);
    }

    /**
     * @notice Shared internal initializer for `AaveYieldAdapter` and child `AvalancheYieldAdapter`
     * @param _portfolioMain Address of PortfolioMain
     * @param _addressesProvider Optional Aave V3 PoolAddressesProvider (`address(0)` to skip)
     * @param _defaultAaveV4Spoke Optional default Aave V4 Spoke (`address(0)` to skip)
     */
    function __AaveYieldAdapter_init(
        address _portfolioMain,
        address _addressesProvider,
        address _defaultAaveV4Spoke
    ) internal onlyInitializing {
        __BaseYieldAdapter_init(_portfolioMain);

        if (_addressesProvider != address(0)) {
            _configureAaveV3Provider(_addressesProvider);
        }
        if (_defaultAaveV4Spoke != address(0)) {
            defaultAaveV4Spoke = IAaveV4Spoke(_defaultAaveV4Spoke);
            emit DefaultAaveV4SpokeUpdated(_defaultAaveV4Spoke);
        }
    }

    // -------------------------------------------------------------------------
    // Views & Share Protection
    // -------------------------------------------------------------------------

    /**
     * @notice Checks whether a yield route (`AAVE_V3` or `AAVE_V4`, or `BENQI` on subclasses) is configured for `_token`
     * @param _token Underlying ERC-20 address (or `address(0)` on native-capable subclasses)
     * @return bool True if `_token` has an active route
     */
    function isTokenSupported(address _token) public view virtual override returns (bool) {
        return tokenRoutes[_token].venue != Venue.NONE;
    }

    /**
     * @notice Returns whether `_token` is an active Aave V3 `aToken` share contract
     * @dev Prevents `BaseYieldAdapter.sweepToken` from extracting staked Aave V3 `aToken` shares.
     * Overridden in `AvalancheYieldAdapter` to also protect BENQI `qiToken` shares.
     * @param _token Token address to check
     * @return bool True if `_token` is a tracked protocol share token
     */
    function _isProtocolShare(address _token) internal view virtual override returns (bool) {
        return isAToken[_token];
    }

    /**
     * @notice Returns this adapter's total underlying balance (principal + accrued interest) for `_token`
     * @dev Returns current rebasing `aToken` balance for `Venue.AAVE_V3` or `Spoke.getUserSuppliedAssets`
     * for `Venue.AAVE_V4` (0 if unconfigured).
     * @param _token Underlying ERC-20 address (or `address(0)` on native-capable subclasses)
     * @return uint256 Total underlying position in underlying token decimals (0 if unsupported)
     */
    function getTotalUnderlying(address _token) public virtual override returns (uint256) {
        RouteConfig storage route = tokenRoutes[_token];
        Venue v = route.venue;
        if (v == Venue.AAVE_V3) return AaveV3Logic.getTotalUnderlying(route.target, address(this));
        if (v == Venue.AAVE_V4) return AaveV4Logic.getTotalUnderlying(route.target, route.reserveId, address(this));
        return 0;
    }

    /**
     * @notice Returns the unborrowed liquid cash currently available in the configured market for `_token`
     * @dev Returns 0 if the token is unconfigured or if the configured Aave V3 reserve / Aave V4 Spoke reserve is paused
     * @param _token Underlying ERC-20 address (or `address(0)` on native-capable subclasses)
     * @return uint256 Available liquid underlying tokens in the configured venue (0 if unsupported or paused)
     */
    function getAvailableLiquidity(address _token) public view virtual override returns (uint256) {
        RouteConfig storage route = tokenRoutes[_token];
        Venue v = route.venue;
        if (v == Venue.AAVE_V3) {
            return AaveV3Logic.getAvailableLiquidity(address(aavePool), _resolveAaveAsset(_token), route.target);
        }
        if (v == Venue.AAVE_V4) return AaveV4Logic.getAvailableLiquidity(route.target, route.reserveId);
        return 0;
    }

    // -------------------------------------------------------------------------
    // Admin Configuration (Aave V3 & Aave V4)
    // -------------------------------------------------------------------------

    /**
     * @notice Configures or updates the Aave V3 `PoolAddressesProvider` (and resolves `aavePool` & `rewardsController`)
     * @dev Only callable by `DEFAULT_ADMIN_ROLE`. Requires `supportedATokens.length == 0` so active Aave V3
     * routes cannot become desynchronized from `aavePool`.
     *
     * OPERATIONAL RUNBOOK — Updating `addressesProvider`:
     * 1. For every active `Venue.AAVE_V3` token, set `PortfolioMain.setYieldStakeBps(symbol, 0)`, run
     * `harvestYield(symbol)`, `claimAndSweepRewards(recipient)`, `withdrawPrincipalToPortfolio(token)`,
     * and `disableTokenRoute(token)` until `supportedATokens.length == 0`.
     * 2. Call `setAaveV3Provider(newProvider)` and re-enable routes via `setAaveV3Token(token)`.
     * @param _addressesProvider Address of the Aave V3 PoolAddressesProvider
     */
    function setAaveV3Provider(address _addressesProvider) external onlyAdmin {
        if (supportedATokens.length > 0) _revertInvalidMarket();
        _configureAaveV3Provider(_addressesProvider);
    }

    /**
     * @notice Overrides or updates the Aave V3 RewardsController address for claiming liquidity mining incentives
     * @dev Only callable by `DEFAULT_ADMIN_ROLE`. Passing `address(0)` disables Aave V3 reward claiming.
     * @param _rewardsController Address of the Aave V3 RewardsController (`address(0)` to disable)
     */
    function setRewardsController(address _rewardsController) external onlyAdmin {
        rewardsController = IAaveRewardsController(_rewardsController);
        emit RewardsControllerUpdated(_rewardsController);
    }

    /**
     * @notice Updates the default Aave V4 Spoke contract used by `setAaveV4Token` and `setAaveV4Market`
     * @dev Only callable by `DEFAULT_ADMIN_ROLE`. Reverts on `address(0)`.
     *
     * OPERATIONAL NOTE: Updating `defaultAaveV4Spoke` does NOT alter already-configured `tokenRoutes[token]`
     * entries, which store their explicit `spoke` address in `route.target`. To migrate an existing token
     * to the new `defaultAaveV4Spoke`, first `harvestYield(symbol)`, unwind `principalStaked` to `0` via
     * `withdrawPrincipalToPortfolio(token)`, and then call `setAaveV4Token(token)`.
     * @param _defaultAaveV4Spoke Address of the default Aave V4 Spoke contract
     */
    function setDefaultAaveV4Spoke(address _defaultAaveV4Spoke) external onlyAdmin {
        UtilsLibrary.checkNonZero(_defaultAaveV4Spoke);
        defaultAaveV4Spoke = IAaveV4Spoke(_defaultAaveV4Spoke);
        emit DefaultAaveV4SpokeUpdated(_defaultAaveV4Spoke);
    }

    /**
     * @notice Routes `_underlyingToken` to Aave V3 by validating the reserve and resolving its `aToken` from `aavePool`
     * @dev Only callable by `DEFAULT_ADMIN_ROLE`. Maintains `supportedATokens` and `isAToken` so `claimAndSweepRewards`
     * can claim incentives across active Aave V3 reserves and `sweepToken` cannot touch staked `aToken` shares.
     * Reverts on `_underlyingToken == address(0)` on ERC-20-only chains (`nativeDepositsRestricted == true`), or if
     * switching away from an existing route while `principalStaked[_underlyingToken] != 0`.
     *
     * OPERATIONAL RUNBOOK — Migrating or Disabling an Active Route:
     * 1. Call `PortfolioMain.setYieldStakeBps(symbol, 0)` so idle funds are not re-staked.
     * 2. Call `harvestYield(symbol)` and `withdrawPrincipalToPortfolio(_underlyingToken)` BEFORE switching
     * venues so residual yield from the outgoing market (especially non-tokenized Aave V4 Spoke positions)
     * is credited to `PortfolioMain.bridgeFeeCollected` while the old route is still mapped.
     * 3. If migrating away from BENQI on `AvalancheYieldAdapter`, call `claimAndSweepBenqiRewards` before switching.
     * @param _underlyingToken Underlying ERC-20 address (or `address(0)` for native AVAX on `AvalancheYieldAdapter`)
     */
    function setAaveV3Token(address _underlyingToken) external onlyAdmin {
        address reserveAsset = _resolveAaveAsset(_underlyingToken);
        address aTokenAddr = AaveV3Logic.validateAndGetAToken(address(aavePool), reserveAsset);
        _setRoute(_underlyingToken, Venue.AAVE_V3, aTokenAddr, 0);
    }

    /**
     * @notice Routes `_underlyingToken` to an explicit Aave V4 `(_spoke, _reserveId)` market
     * @dev Only callable by `DEFAULT_ADMIN_ROLE`. Uses `defaultAaveV4Spoke` if `_spoke == address(0)`.
     * Validates that the reserve asset matches and is neither paused nor frozen. Switching away from an
     * existing route requires `principalStaked[_underlyingToken] == 0`.
     *
     * OPERATIONAL RUNBOOK — Disabling or Migrating to/from an Aave V4 Market:
     * 1. Set `PortfolioMain.setYieldStakeBps(symbol, 0)` so idle funds are not re-staked.
     * 2. Call `harvestYield(symbol)` (and `claimAndSweepRewards` if migrating away from Aave V3) and unwind
     * principal via `withdrawPrincipalToPortfolio(_underlyingToken)` BEFORE re-pointing `(spoke, reserveId)`—
     * because Aave V4 positions are non-tokenized inside the Spoke, re-pointing `tokenRoutes[_underlyingToken]`
     * zeroes `getTotalUnderlying` for the old reserve and strands any unharvested yield unless re-pointed back.
     * Intentionally gates only on `principalStaked == 0` so external donations or impaired markets cannot
     * block admin unwinds.
     * @param _underlyingToken Underlying ERC-20 address (or `address(0)` for native AVAX on `AvalancheYieldAdapter`)
     * @param _spoke Target Aave V4 Spoke address (`address(0)` to use `defaultAaveV4Spoke`)
     * @param _reserveId Reserve ID on the target Aave V4 Spoke
     */
    function setAaveV4Market(address _underlyingToken, address _spoke, uint256 _reserveId) external onlyAdmin {
        address targetSpoke = _spoke == address(0) ? address(defaultAaveV4Spoke) : _spoke;
        UtilsLibrary.checkNonZero(targetSpoke);
        AaveV4Logic.validateReserve(targetSpoke, _reserveId, _resolveAaveAsset(_underlyingToken));
        _setRoute(_underlyingToken, Venue.AAVE_V4, targetSpoke, _reserveId);
    }

    /**
     * @notice Convenience helper to route `_underlyingToken` to `defaultAaveV4Spoke` by looking up its `reserveId`
     * @dev Only callable by `DEFAULT_ADMIN_ROLE`. Scans `defaultAaveV4Spoke` for an active, unpaused, unfrozen
     * reserve matching `_underlyingToken` (or `WAVAX` for `address(0)` on `AvalancheYieldAdapter`). Switching
     * away from an existing route requires `principalStaked[_underlyingToken] == 0`.
     *
     * OPERATIONAL RUNBOOK — Disabling or Migrating an Aave V4 Market:
     * 1. Set `PortfolioMain.setYieldStakeBps(symbol, 0)` so idle funds are not re-staked.
     * 2. Call `harvestYield(symbol)` (and `claimAndSweepRewards` if migrating away from Aave V3) and unwind
     * principal via `withdrawPrincipalToPortfolio(_underlyingToken)` BEFORE switching routes so residual
     * interest is never stranded in the outgoing reserve.
     * @param _underlyingToken Underlying ERC-20 address (or `address(0)` for native AVAX on `AvalancheYieldAdapter`)
     */
    function setAaveV4Token(address _underlyingToken) external onlyAdmin {
        address targetSpoke = address(defaultAaveV4Spoke);
        UtilsLibrary.checkNonZero(targetSpoke);
        uint256 reserveId = AaveV4Logic.findReserveId(targetSpoke, _resolveAaveAsset(_underlyingToken));
        _setRoute(_underlyingToken, Venue.AAVE_V4, targetSpoke, reserveId);
    }

    /**
     * @notice Disables the active yield route for `_underlyingToken` once `principalStaked` is zero
     * @dev Only callable by `DEFAULT_ADMIN_ROLE`. Intentionally checks only `principalStaked[_underlyingToken] == 0`
     * (not external protocol balances) so third-party dust donations or impaired/paused markets can never DoS
     * route disablement.
     *
     * OPERATIONAL RUNBOOK — Disabling an Active Route:
     * 1. Call `PortfolioMain.setYieldStakeBps(symbol, 0)` and unwind via `withdrawPrincipalToPortfolio(_underlyingToken)`.
     * 2. Call `harvestYield(symbol)` BEFORE `disableTokenRoute(_underlyingToken)` so residual rebasing `aToken`
     * interest or non-tokenized Aave V4 Spoke yield is redeemed and credited to `PortfolioMain.bridgeFeeCollected`
     * while `tokenRoutes[_underlyingToken]` is still mapped.
     * 3. Call `claimAndSweepRewards(recipient)` (for Aave V3, or `claimAndSweepBenqiRewards` for BENQI) BEFORE
     * `disableTokenRoute` because disabling removes the share token from `supportedATokens[]` / `supportedQiTokens[]`
     * (unclaimed Aave V3 incentives after removal can still be recovered via `claimReward([oldAToken], ...)`).
     * 4. Warning: Once `isAToken[oldAToken]` / `isQiToken[oldQiToken]` is cleared to `false`, `sweepToken` is no
     * longer blocked for that receipt token—always harvest yield before disabling.
     * @param _underlyingToken Underlying ERC-20 address (or `address(0)` on native-capable subclasses)
     */
    function disableTokenRoute(address _underlyingToken) external onlyAdmin {
        _setRoute(_underlyingToken, Venue.NONE, address(0), 0);
    }

    // -------------------------------------------------------------------------
    // Aave V3 Liquidity Mining Rewards
    // -------------------------------------------------------------------------

    /**
     * @notice Claims all accrued Aave V3 liquidity mining rewards across all supported `aToken` reserves
     * and sends them directly to `_recipient`
     * @dev Aave's `RewardsController.claimAllRewards` transfers all accrued reward tokens (e.g., ARB, OP, AVAX)
     * directly to `_recipient` without touching `aToken` balances or staked user principal.
     * @param _recipient Destination address receiving the claimed rewards
     */
    function claimAndSweepRewards(address _recipient) external onlyAdmin nonReentrant {
        UtilsLibrary.checkNonZero(_recipient);
        address rc = address(rewardsController);
        UtilsLibrary.checkNonZero(rc);
        if (supportedATokens.length == 0) return;

        (address[] memory rewardsList, uint256[] memory claimedAmounts) = IAaveRewardsController(rc).claimAllRewards(
            supportedATokens,
            _recipient
        );

        uint256 len = rewardsList.length;
        for (uint256 i = 0; i < len; ) {
            if (claimedAmounts[i] > 0) {
                emit RewardsClaimedAndSwept(rewardsList[i], _recipient, claimedAmounts[i]);
            }
            unchecked {
                ++i;
            }
        }
    }

    /**
     * @notice Selectively claims a single Aave V3 `_reward` token across specified `_assets` (`aToken` addresses)
     * and sends it directly to `_recipient`
     * @dev Fallback when `claimAndSweepRewards` reverts due to an unrelated reward's `TransferStrategy`
     * (e.g., temporary underfunding during emissions top-ups) or when claiming residual incentives for an
     * `aToken` after `disableTokenRoute`. Pass `type(uint256).max` for `_amount` to claim 100% of accrued `_reward`.
     * @param _assets Array of `aToken` addresses to claim rewards from
     * @param _reward Address of the specific reward token to claim
     * @param _amount Maximum amount of `_reward` to claim (`type(uint256).max` for all)
     * @param _recipient Destination address receiving the claimed reward
     */
    function claimReward(
        address[] calldata _assets,
        address _reward,
        uint256 _amount,
        address _recipient
    ) external onlyAdmin nonReentrant {
        UtilsLibrary.checkNonZero(_recipient);
        UtilsLibrary.checkNonZero(_reward);
        address rc = address(rewardsController);
        UtilsLibrary.checkNonZero(rc);
        if (_assets.length == 0) return;

        uint256 claimed = IAaveRewardsController(rc).claimRewards(_assets, _amount, _recipient, _reward);
        if (claimed > 0) {
            emit RewardsClaimedAndSwept(_reward, _recipient, claimed);
        }
    }

    // -------------------------------------------------------------------------
    // Core Supply & Withdraw Routing
    // -------------------------------------------------------------------------

    /**
     * @notice Routes a supply of `_amount` of `_token` to its configured Aave V3 or Aave V4 market
     * @dev Prepares the ERC-20 supply asset (auto-wrapping native AVAX on `AvalancheYieldAdapter`), sets exact
     * allowance via `_forceApprove`, supplies through `AaveV3Logic` or `AaveV4Logic`, and reconciles any
     * sub-dust mint truncation via `_recordPrincipalSupplied`.
     * @param _token Underlying ERC-20 address (or `address(0)` on native-capable subclasses)
     * @param _amount Amount of underlying asset to supply
     */
    function _supply(address _token, uint256 _amount) internal virtual override {
        RouteConfig storage route = tokenRoutes[_token];
        Venue v = route.venue;
        if (v != Venue.AAVE_V3 && v != Venue.AAVE_V4) revert YieldErrors.TokenNotSupported(_token);

        address target = route.target;
        address supplyAsset = _prepareAaveSupplyAsset(_token, _amount);
        uint256 credited;
        if (v == Venue.AAVE_V3) {
            address pool = address(aavePool);
            _forceApprove(supplyAsset, pool, _amount);
            credited = AaveV3Logic.supply(pool, target, supplyAsset, _amount);
        } else {
            _forceApprove(supplyAsset, target, _amount);
            credited = AaveV4Logic.supplyApproved(target, route.reserveId, _amount);
        }
        _recordPrincipalSupplied(_token, _amount, credited);
    }

    /**
     * @notice Routes a withdrawal of `_amount` of `_token` from its configured Aave V3 or Aave V4 market
     * @dev Passes `fallbackCap = principalStaked[_token] + 1` only when `_recipient == portfolioMain` so full
     * principal exits can safely fall back to `type(uint256).max` on share-burn ceil rounding without sweeping
     * unharvested yield. Unwraps `WAVAX -> AVAX` via `_deliverAaveProceeds` when `_token == address(0)` on subclasses.
     * @param _token Underlying ERC-20 address (or `address(0)` on native-capable subclasses)
     * @param _amount Requested underlying amount to withdraw
     * @param _recipient Address receiving the redeemed funds
     * @return withdrawn Actual underlying amount redeemed
     */
    function _withdraw(
        address _token,
        uint256 _amount,
        address _recipient
    ) internal virtual override returns (uint256 withdrawn) {
        RouteConfig storage route = tokenRoutes[_token];
        Venue v = route.venue;
        if (v != Venue.AAVE_V3 && v != Venue.AAVE_V4) revert YieldErrors.TokenNotSupported(_token);

        address reserveAsset = _resolveAaveAsset(_token);
        uint256 fallbackCap = _recipient == portfolioMain ? principalStaked[_token] + 1 : 0;

        if (v == Venue.AAVE_V3) {
            withdrawn = AaveV3Logic.withdraw(
                address(aavePool),
                route.target,
                reserveAsset,
                _amount,
                _token == address(0) ? address(this) : _recipient,
                fallbackCap
            );
            if (withdrawn == 0) return 0;
            if (_token == address(0)) {
                _deliverAaveProceeds(_token, reserveAsset, withdrawn, _recipient);
            }
        } else {
            withdrawn = AaveV4Logic.withdrawCap(route.target, route.reserveId, reserveAsset, _amount, fallbackCap);
            if (withdrawn == 0) return 0;
            _deliverAaveProceeds(_token, reserveAsset, withdrawn, _recipient);
        }
        emit Withdrawn(_token, withdrawn);
    }

    // -------------------------------------------------------------------------
    // Shared Route Management & Subclass Hooks
    // -------------------------------------------------------------------------

    /**
     * @dev Unified route state machine handling `AVAX`/`WAVAX` alias validation, `principalStaked == 0` guard,
     * receipt-token tracking registration/cleanup (`isAToken` / `supportedATokens` and `isQiToken` / `supportedQiTokens`),
     * storage updates, and `MarketUpdated` + `TokenRouteUpdated` event emission.
     * @param _underlyingToken Underlying token being configured or disabled
     * @param _venue New target `Venue` (`NONE` to disable)
     * @param _target Target `aToken`, `ISpoke`, or `qiToken` address (`address(0)` when disabling)
     * @param _reserveId Target Aave V4 `reserveId` (`0` for `AAVE_V3`, `BENQI`, and `NONE`)
     */
    function _setRoute(address _underlyingToken, Venue _venue, address _target, uint256 _reserveId) internal {
        if (_venue == Venue.AAVE_V3 || _venue == Venue.AAVE_V4) {
            _validateNoSharedAssetAlias(_underlyingToken, _venue, _target, _reserveId);
        }

        RouteConfig storage cur = tokenRoutes[_underlyingToken];
        Venue prevVenue = cur.venue;
        address prevTarget = cur.target;
        uint256 prevResId = cur.reserveId;

        bool changed = (prevVenue != _venue || prevTarget != _target || prevResId != _reserveId);
        if (prevVenue != Venue.NONE && changed) {
            if (principalStaked[_underlyingToken] != 0) _revertInvalidMarket();
            _unregisterRouteShare(prevVenue, prevTarget);
        }

        if (_venue == Venue.NONE) {
            if (prevVenue != Venue.NONE) {
                delete tokenRoutes[_underlyingToken];
            }
        } else {
            _registerRouteShare(_venue, _target);
            cur.venue = _venue;
            cur.target = _target;
            cur.reserveId = _reserveId;
        }

        emit MarketUpdated(_underlyingToken, _target);
        emit TokenRouteUpdated(_underlyingToken, _venue, _target, _reserveId);
    }

    /**
     * @dev Tracks active receipt/share tokens (`aToken` on Aave V3; extended for `qiToken` in `AvalancheYieldAdapter`)
     * @param _venue Configured venue
     * @param _target Configured venue target contract
     */
    function _registerRouteShare(Venue _venue, address _target) internal virtual {
        if (_venue == Venue.AAVE_V3 && !isAToken[_target]) {
            supportedATokens.push(_target);
            isAToken[_target] = true;
        }
    }

    /**
     * @dev Unregisters outgoing receipt/share tokens when a route is migrated or disabled
     * @param _venue Previous venue being replaced or disabled
     * @param _target Previous venue target contract
     */
    function _unregisterRouteShare(Venue _venue, address _target) internal virtual {
        if (_venue == Venue.AAVE_V3) {
            isAToken[_target] = false;
            UtilsLibrary.removeFromAddressArray(supportedATokens, _target);
        }
    }

    /**
     * @dev Resolves the ERC-20 reserve asset used by Aave V3/V4 for `_token` (reverts on `address(0)` in ERC-20-only base)
     * @param _token Underlying token address
     * @return address ERC-20 reserve asset address
     */
    function _resolveAaveAsset(address _token) internal view virtual returns (address) {
        if (_token == address(0)) _revertInvalidMarket();
        return _token;
    }

    /**
     * @dev Prepares the ERC-20 asset prior to supplying into Aave V3/V4 (auto-wraps native gas token on child adapters)
     * @param _token Underlying token address
     * @return address ERC-20 token address ready to be approved and supplied
     */
    function _prepareAaveSupplyAsset(address _token, uint256) internal virtual returns (address) {
        return _resolveAaveAsset(_token);
    }

    /**
     * @dev Delivers redeemed Aave proceeds held by `address(this)` to `_recipient` (unwrapping native tokens on subclasses)
     * @param _reserveAsset ERC-20 reserve asset redeemed from Aave
     * @param _withdrawn Amount redeemed
     * @param _recipient Destination address
     */
    function _deliverAaveProceeds(
        address,
        address _reserveAsset,
        uint256 _withdrawn,
        address _recipient
    ) internal virtual {
        if (_recipient != address(this)) {
            _safeTransfer(_reserveAsset, _recipient, _withdrawn);
        }
    }

    /**
     * @dev Hook overridden in `AvalancheYieldAdapter` to prevent `address(0)` (native AVAX) and `WAVAX`
     * from sharing the exact same Aave V3 `aToken` or Aave V4 `(spoke, reserveId)` position.
     */
    function _validateNoSharedAssetAlias(address, Venue, address, uint256) internal view virtual {}

    /**
     * @dev Resolves and stores `addressesProvider`, `aavePool`, and optional `rewardsController`
     * @param _addressesProvider Aave V3 PoolAddressesProvider contract address
     */
    function _configureAaveV3Provider(address _addressesProvider) internal {
        (address poolAddr, address incentivesAddr) = AaveV3Logic.resolveProvider(_addressesProvider);
        addressesProvider = IPoolAddressesProvider(_addressesProvider);
        aavePool = IAaveV3Pool(poolAddr);
        emit AaveV3ProviderUpdated(_addressesProvider, poolAddr);

        if (incentivesAddr != address(0)) {
            rewardsController = IAaveRewardsController(incentivesAddr);
            emit RewardsControllerUpdated(incentivesAddr);
        }
    }

    /**
     * @dev Upgradeable storage gap for `AaveYieldAdapter`.
     * UPGRADE RUNBOOK: `AaveYieldAdapter` is inherited by `AvalancheYieldAdapter` behind Transparent
     * Upgradeable Proxies. Adding any new state variable to `AaveYieldAdapter` MUST decrement `__gap`
     * by the exact number of 32-byte storage slots consumed, otherwise `AvalancheYieldAdapter` storage
     * slots will shift and corrupt live state on upgrade.
     */
    uint256[50] private __gap;
}
