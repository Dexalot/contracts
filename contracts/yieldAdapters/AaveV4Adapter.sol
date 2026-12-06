// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import "./BaseYieldAdapter.sol";
import "../interfaces/IAaveV4Spoke.sol";
import "../library/AaveV4Logic.sol";

/**
 * @title AaveV4Adapter
 * @notice ERC-20 yield adapter integrating Dexalot PortfolioMain with Aave V4 Spoke/Hub markets.
 * @dev Design rationale — ERC-20 only & Spoke/Reserve routing:
 *      - Like `AaveAdapter` (V3), on chains with `nativeDepositsRestricted == true` (e.g., Arbitrum One, Base),
 *        incoming native ETH deposits are wrapped into `WETH` inside `PortfolioMain.depositNative` and
 *        unwrapped only on withdrawal when `Options.UNWRAP` is requested. `AaveV4Adapter` operates exclusively
 *        on ERC-20 reserves (`WETH`, `USDC`, `USDT`, etc.).
 *      - In Aave V4, positions are non-tokenized (tracked inside the `Spoke` by `(reserveId, user)` rather than
 *        rebasing ERC-20 `aToken` contracts), and liquidity sits centrally in each reserve's `Hub`.
 *      - Core Aave V4 Spoke/Hub interactions are shared via `AaveV4Logic` with `AvalancheYieldAdapter`.
 */

// The code in this file is part of Dexalot project.
// Please see the LICENSE.txt file for licensing info.
// Copyright 2022 Dexalot.

contract AaveV4Adapter is BaseYieldAdapter {
    using SafeERC20 for IERC20;

    /// @notice Contract version
    bytes32 public constant VERSION = bytes32("1.0.0");

    /// @notice Per-token Aave V4 Spoke and reserve routing configuration
    struct MarketConfig {
        /// @dev Target Aave V4 Spoke contract address
        address spoke;
        /// @dev Sequential reserve ID within `spoke`
        uint256 reserveId;
        /// @dev True if the Aave V4 reserve is actively enabled for staking
        bool enabled;
    }

    /// @notice Default Aave V4 Spoke contract used when registering reserves
    IAaveV4Spoke public defaultSpoke;

    /// @notice Mapping from underlying ERC-20 token address to its configured Aave V4 Spoke & reserveId
    mapping(address => MarketConfig) public tokenMarkets;

    /**
     * @notice Initializes the AaveV4Adapter proxy
     * @param _portfolioMain Address of PortfolioMain
     * @param _defaultSpoke Default Aave V4 Spoke contract address (can be zero if set per market later)
     */
    function initialize(address _portfolioMain, address _defaultSpoke) external initializer {
        __BaseYieldAdapter_init(_portfolioMain);
        defaultSpoke = IAaveV4Spoke(_defaultSpoke);
    }

    /**
     * @notice Checks whether an Aave V4 reserve is enabled for `_token`
     * @param _token Underlying ERC-20 address
     * @return bool True if a Spoke reserve is configured and enabled
     */
    function isTokenSupported(address _token) public view override returns (bool) {
        return tokenMarkets[_token].enabled;
    }

    /**
     * @notice Returns this adapter's total underlying balance (principal + accrued interest) in Aave V4
     * @param _token Underlying ERC-20 address
     * @return uint256 Current supplied underlying balance for `_token`
     */
    function getTotalUnderlying(address _token) public view override returns (uint256) {
        MarketConfig memory cfg = tokenMarkets[_token];
        if (!cfg.enabled) return 0;
        return AaveV4Logic.getTotalUnderlying(cfg.spoke, cfg.reserveId, address(this));
    }

    /**
     * @notice Returns the unborrowed liquid cash currently held by the reserve's Hub for `_token`
     * @param _token Underlying ERC-20 address
     * @return uint256 Available underlying liquidity in the Aave V4 Hub
     */
    function getAvailableLiquidity(address _token) public view override returns (uint256) {
        MarketConfig memory cfg = tokenMarkets[_token];
        if (!cfg.enabled) return 0;
        return AaveV4Logic.getAvailableLiquidity(cfg.spoke, cfg.reserveId);
    }

    /**
     * @notice Updates the default Aave V4 Spoke contract address
     * @dev Only callable by `DEFAULT_ADMIN_ROLE`. Reverts on `address(0)`.
     *      OPERATIONAL NOTE: Updating `defaultSpoke` does NOT alter already-configured `tokenMarkets[token]`
     *      entries, which store their explicit `spoke` address. To migrate an existing token to the new
     *      `defaultSpoke`, first `harvestYield`, unwind `principalStaked` to `0`, and then call `setSupportedToken(token, true)`.
     * @param _defaultSpoke New default Spoke contract address
     */
    function setDefaultSpoke(address _defaultSpoke) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (_defaultSpoke == address(0)) revert DexalotErrors.ZeroAddress();
        defaultSpoke = IAaveV4Spoke(_defaultSpoke);
    }

    /**
     * @notice Enables or disables Aave V4 staking support for `_underlyingToken` on a specific `(spoke, reserveId)`
     * @dev Only callable by `DEFAULT_ADMIN_ROLE`.
     *      OPERATIONAL RUNBOOK — Disabling or Migrating an Aave V4 Market:
     *      1. Set `PortfolioMain.setYieldStakeBps(symbol, 0)` so idle funds are not re-staked.
     *      2. Unwind principal via `withdrawPrincipalToPortfolio(_underlyingToken)` and call `harvestYield(symbol)`
     *         BEFORE disabling or re-pointing `(spoke, reserveId)`—because Aave V4 positions are non-tokenized
     *         inside the Spoke, deleting or re-pointing `tokenMarkets[_underlyingToken]` zeroes `getTotalUnderlying`
     *         for the old reserve and strands any unharvested yield unless re-pointed back.
     *      Intentionally gates only on `principalStaked == 0` so external donations or impaired markets cannot
     *      block admin unwinds.
     * @param _underlyingToken Underlying ERC-20 address
     * @param _spoke Aave V4 Spoke contract address (`address(0)` defaults to `defaultSpoke` when enabling)
     * @param _reserveId Reserve ID within `_spoke`
     * @param _enabled True to enable the market, false to disable it
     */
    function setSupportedMarket(
        address _underlyingToken,
        address _spoke,
        uint256 _reserveId,
        bool _enabled
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (_underlyingToken == address(0)) revert YieldErrors.InvalidMarketConfiguration();

        MarketConfig memory existing = tokenMarkets[_underlyingToken];

        if (_enabled) {
            address targetSpoke = _spoke == address(0) ? address(defaultSpoke) : _spoke;
            if (targetSpoke == address(0)) revert DexalotErrors.ZeroAddress();

            if (existing.enabled && (existing.spoke != targetSpoke || existing.reserveId != _reserveId)) {
                if (principalStaked[_underlyingToken] != 0) revert YieldErrors.InvalidMarketConfiguration();
            }

            AaveV4Logic.validateReserve(targetSpoke, _reserveId, _underlyingToken);

            tokenMarkets[_underlyingToken] = MarketConfig({spoke: targetSpoke, reserveId: _reserveId, enabled: true});
            emit MarketUpdated(_underlyingToken, targetSpoke);
        } else {
            if (existing.enabled) {
                if (principalStaked[_underlyingToken] != 0) revert YieldErrors.InvalidMarketConfiguration();
                delete tokenMarkets[_underlyingToken];
            }
            emit MarketUpdated(_underlyingToken, address(0));
        }
    }

    /**
     * @notice Convenience helper to enable/disable `_underlyingToken` on `defaultSpoke` by looking up its `reserveId`
     * @dev Only callable by `DEFAULT_ADMIN_ROLE`.
     *      OPERATIONAL RUNBOOK — Disabling or Migrating an Aave V4 Market:
     *      1. Set `PortfolioMain.setYieldStakeBps(symbol, 0)` so idle funds are not re-staked.
     *      2. Unwind principal via `withdrawPrincipalToPortfolio(_underlyingToken)` and call `harvestYield(symbol)`
     *         BEFORE disabling or re-pointing `(spoke, reserveId)`—because Aave V4 positions are non-tokenized
     *         inside the Spoke, deleting or re-pointing `tokenMarkets[_underlyingToken]` zeroes `getTotalUnderlying`
     *         for the old reserve and strands any unharvested yield unless re-pointed back.
     *      Intentionally gates only on `principalStaked == 0` so external donations or impaired markets cannot
     *      block admin unwinds.
     * @param _underlyingToken Underlying ERC-20 address
     * @param _enabled True to enable, false to disable
     */
    function setSupportedToken(address _underlyingToken, bool _enabled) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (_underlyingToken == address(0)) revert YieldErrors.InvalidMarketConfiguration();
        MarketConfig memory existing = tokenMarkets[_underlyingToken];
        if (!_enabled) {
            if (existing.enabled) {
                if (principalStaked[_underlyingToken] != 0) revert YieldErrors.InvalidMarketConfiguration();
                delete tokenMarkets[_underlyingToken];
            }
            emit MarketUpdated(_underlyingToken, address(0));
            return;
        }

        address targetSpoke = address(defaultSpoke);
        if (targetSpoke == address(0)) revert DexalotErrors.ZeroAddress();

        uint256 reserveId = AaveV4Logic.findReserveId(targetSpoke, _underlyingToken);

        if (existing.enabled && (existing.spoke != targetSpoke || existing.reserveId != reserveId)) {
            if (principalStaked[_underlyingToken] != 0) revert YieldErrors.InvalidMarketConfiguration();
        }

        tokenMarkets[_underlyingToken] = MarketConfig({spoke: targetSpoke, reserveId: reserveId, enabled: true});
        emit MarketUpdated(_underlyingToken, targetSpoke);
    }

    /**
     * @notice Supplies `_amount` of `_token` into its configured Aave V4 Spoke reserve and reconciles principal
     * @param _token Underlying ERC-20 address
     * @param _amount Amount of underlying asset to supply
     */
    function _supply(address _token, uint256 _amount) internal override {
        MarketConfig memory cfg = tokenMarkets[_token];
        if (!cfg.enabled) revert YieldErrors.TokenNotSupported(_token);

        uint256 credited = AaveV4Logic.supply(cfg.spoke, cfg.reserveId, _token, _amount);
        _recordPrincipalSupplied(_token, _amount, credited);
    }

    /**
     * @notice Withdraws up to `_amount` of `_token` from its configured Aave V4 Spoke reserve and forwards to `_recipient`
     * @param _token Underlying ERC-20 address
     * @param _amount Requested underlying amount to withdraw
     * @param _recipient Address receiving the redeemed funds
     * @return withdrawn Actual underlying amount withdrawn from Aave V4
     */
    function _withdraw(
        address _token,
        uint256 _amount,
        address _recipient
    ) internal override returns (uint256 withdrawn) {
        MarketConfig memory cfg = tokenMarkets[_token];
        if (!cfg.enabled) revert YieldErrors.TokenNotSupported(_token);

        withdrawn = AaveV4Logic.withdraw(
            cfg.spoke,
            cfg.reserveId,
            _token,
            _amount,
            principalStaked[_token],
            _recipient == portfolioMain
        );

        if (withdrawn == 0) return 0;

        if (_recipient != address(this)) {
            IERC20(_token).safeTransfer(_recipient, withdrawn);
        }

        emit Withdrawn(_token, withdrawn);
    }

    uint256[50] private __gap;
}
