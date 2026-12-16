// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import "./AaveYieldAdapter.sol";
import "../interfaces/IBenqiInterfaces.sol";
import "../interfaces/IWrappedToken.sol";

/**
 * @title AvalancheYieldAdapter
 * @notice Tri-venue per-token yield router integrating Dexalot PortfolioMain on Avalanche C-Chain (43114)
 * with BENQI (`qiToken` / `qiAVAX`), Aave V3 (`Pool` / `aToken`), and Aave V4 (`Spoke` / `Hub`).
 * @dev Inherits all Aave V3 and Aave V4 reserve validation, liquidity queries, supply/withdraw flows, and
 * Aave V3 incentive claiming (`claimAndSweepRewards`, `claimReward`) from `AaveYieldAdapter` via internal
 * libraries (`AaveV3Logic` + `AaveV4Logic`, zero extra runtime hop), while adding:
 * - Direct native `AVAX` (`address(0)`) staking into BENQI `qiAVAX` with zero wrap/unwrap overhead.
 * - Optional native `AVAX` (`address(0)`) `<->` `WAVAX` auto-wrapping when native `AVAX` is routed to
 * either Aave V3 (`aAvaWAVAX`) or Aave V4 (`Spoke` / `Hub`), with strict alias protection so `AVAX` and
 * `WAVAX` can never share the same underlying Aave V3 or Aave V4 position simultaneously.
 * - BENQI `qiToken` ERC-20 markets and targeted `Comptroller` `QI` + `AVAX` liquidity-mining reward sweeps.
 *
 * Avalanche C-Chain (43114) Reference Addresses:
 * - Aave V3 PoolAddressesProvider:  0xa97684ead0e402dC232d5A977953DF7ECBaB3CDb
 * - BENQI Comptroller (Unitroller): 0x486Af39519B4Dc9a7fCcd318217352830E8AD9b4
 * - QI Reward Token:                0x8729438EB15e2C8B576fCc6AeCdA6A148776C0F5
 * - WAVAX:                          0xB31f66AA3C1e785363F0875A1B74E27b85FD66c7
 */

// The code in this file is part of Dexalot project.
// Please see the LICENSE.txt file for licensing info.
// Copyright 2022 Dexalot.

contract AvalancheYieldAdapter is AaveYieldAdapter {
    /// @notice Reverse mapping tracking active BENQI `qiToken` addresses so `sweepToken` cannot touch staked shares
    mapping(address => bool) public isQiToken;

    /// @notice BENQI Comptroller contract used to claim QI and AVAX liquidity mining rewards
    IBenqiComptroller public comptroller;

    /// @notice Wrapped native AVAX (`WAVAX`) contract used when native `AVAX` (`address(0)`) is routed to Aave V3 or Aave V4
    IWrappedToken public wavax;

    /// @notice Active BENQI `qiToken` markets tracked for targeted liquidity-mining reward claims
    address[] public supportedQiTokens;

    /// @notice Emitted when the WAVAX contract address is updated
    event WavaxUpdated(address indexed newWavax);

    /**
     * @notice Whether this adapter natively stakes `address(0)` without requiring PortfolioMain to wrap first
     * @return bool Always `true` for AvalancheYieldAdapter
     */
    function supportsNative() public pure override returns (bool) {
        return true;
    }

    /**
     * @notice Returns whether `_token` is an active Aave V3 `aToken` or BENQI `qiToken` share contract
     * @dev Prevents `BaseYieldAdapter.sweepToken` and `claimAndSweepBenqiRewards` from extracting staked
     * Aave V3 `aToken` or BENQI `qiToken` shares.
     * @param _token Token address to check
     * @return bool True if `_token` is a tracked `aToken` or `qiToken`
     */
    function _isProtocolShare(address _token) internal view override returns (bool) {
        return isAToken[_token] || isQiToken[_token];
    }

    /**
     * @notice Returns this adapter's total underlying balance (principal + accrued interest) for `_token`
     * @dev Non-view because BENQI's `balanceOfUnderlying` accrues interest on-chain;
     * off-chain callers can use `callStatic.getTotalUnderlying(_token)` for a zero-gas read.
     * @param _token Underlying ERC-20 address, or `address(0)` for native AVAX
     * @return uint256 Total underlying position in underlying token decimals (0 if unsupported)
     */
    function getTotalUnderlying(address _token) public override returns (uint256) {
        RouteConfig storage route = tokenRoutes[_token];
        if (route.venue == Venue.BENQI) {
            return IQiToken(route.target).balanceOfUnderlying(address(this));
        }
        return super.getTotalUnderlying(_token);
    }

    /**
     * @notice Returns the unborrowed liquid cash available in the configured lending market for `_token`
     * @param _token Underlying ERC-20 address, or `address(0)` for native AVAX
     * @return uint256 Available liquid underlying tokens in the configured venue (0 if unsupported or paused)
     */
    function getAvailableLiquidity(address _token) public view override returns (uint256) {
        RouteConfig storage route = tokenRoutes[_token];
        if (route.venue == Venue.BENQI) {
            return IQiToken(route.target).getCash();
        }
        return super.getAvailableLiquidity(_token);
    }

    // -------------------------------------------------------------------------
    // Avalanche / BENQI Admin Configuration
    // -------------------------------------------------------------------------

    /**
     * @notice Updates the BENQI Comptroller contract used to claim QI and AVAX liquidity mining rewards
     * @dev Only callable by `DEFAULT_ADMIN_ROLE`. Setting `address(0)` disables BENQI reward claiming.
     * @param _comptroller Address of the BENQI Unitroller/Comptroller contract (`address(0)` to disable)
     */
    function setComptroller(address _comptroller) external onlyAdmin {
        comptroller = IBenqiComptroller(_comptroller);
        emit RewardsControllerUpdated(_comptroller);
    }

    /**
     * @notice Updates the `WAVAX` contract address used when native `AVAX` (`address(0)`) is routed to Aave V3 or Aave V4
     * @dev Only callable by `DEFAULT_ADMIN_ROLE`. Enforces on-chain that native `AVAX` (`address(0)`) is NOT currently
     * routed to `Venue.AAVE_V3` or `Venue.AAVE_V4`.
     *
     * OPERATIONAL RUNBOOK: NEVER clear (`address(0)`) or change `wavax` while native `AVAX` (`address(0)`) is
     * routed to `Venue.AAVE_V3` or `Venue.AAVE_V4`, especially when `principalStaked[address(0)] > 0`—`wavax` is
     * required to redeem from the Pool/Spoke and unwrap back to native AVAX, and changing it mid-route could break
     * `onWithdraw` or alias checks. Always run `PortfolioMain.setYieldStakeBps(AVAX, 0)`, `harvestYield(AVAX)`,
     * `withdrawPrincipalToPortfolio(address(0))`, and `disableTokenRoute(address(0))` (or switch to `Venue.BENQI`)
     * before modifying `wavax`.
     * @param _wavax Address of the WAVAX contract (`address(0)` if native AVAX will only use BENQI)
     */
    function setWavax(address _wavax) external onlyAdmin {
        Venue nativeVenue = tokenRoutes[address(0)].venue;
        if (nativeVenue == Venue.AAVE_V3 || nativeVenue == Venue.AAVE_V4) {
            _revertInvalidMarket();
        }
        wavax = IWrappedToken(_wavax);
        emit WavaxUpdated(_wavax);
    }

    /**
     * @notice Routes `_underlyingToken` to a BENQI `qiToken` market (`qiAVAX` for `address(0)`)
     * @dev Only callable by `DEFAULT_ADMIN_ROLE`. Validates `IQiToken(_qiToken).underlying() == _underlyingToken`
     * for ERC-20 markets. Switching away from an existing route requires `principalStaked[_underlyingToken] == 0`.
     *
     * OPERATIONAL RUNBOOK — Migrating an Existing Route to BENQI:
     * 1. Call `PortfolioMain.setYieldStakeBps(symbol, 0)` so idle funds are not re-staked.
     * 2. Always run `harvestYield(symbol)` (and `claimAndSweepRewards` if migrating away from Aave V3) BEFORE
     * `withdrawPrincipalToPortfolio(_underlyingToken)` -> `setBenqiMarket` so residual yield is not stranded in
     * an outgoing Aave V3 or non-tokenized Aave V4 reserve.
     * @param _underlyingToken Underlying ERC-20 address, or `address(0)` for native AVAX
     * @param _qiToken Address of the corresponding BENQI `qiToken` market
     */
    function setBenqiMarket(address _underlyingToken, address _qiToken) external onlyAdmin {
        UtilsLibrary.checkNonZero(_qiToken);
        if (_underlyingToken != address(0) && IQiToken(_qiToken).underlying() != _underlyingToken) {
            _revertInvalidMarket();
        }
        _setRoute(_underlyingToken, Venue.BENQI, _qiToken, 0);
    }

    // -------------------------------------------------------------------------
    // Core Supply & Withdraw Overrides (BENQI + inherited Aave V3 / Aave V4)
    // -------------------------------------------------------------------------

    /**
     * @notice Routes a supply of `_amount` of `_token` to its configured venue (`BENQI`, `AAVE_V3`, or `AAVE_V4`)
     * @param _token Underlying ERC-20 address, or `address(0)` for native AVAX
     * @param _amount Amount of underlying asset to supply
     */
    function _supply(address _token, uint256 _amount) internal override {
        RouteConfig storage route = tokenRoutes[_token];
        if (route.venue == Venue.BENQI) {
            _supplyBenqi(_token, route.target, _amount);
        } else {
            super._supply(_token, _amount);
        }
    }

    /**
     * @notice Routes a withdrawal of `_amount` of `_token` from its configured venue (`BENQI`, `AAVE_V3`, or `AAVE_V4`)
     * @param _token Underlying ERC-20 address, or `address(0)` for native AVAX
     * @param _amount Requested underlying amount to withdraw
     * @param _recipient Address receiving the redeemed funds
     * @return withdrawn Actual underlying amount redeemed
     */
    function _withdraw(
        address _token,
        uint256 _amount,
        address _recipient
    ) internal override returns (uint256 withdrawn) {
        RouteConfig storage route = tokenRoutes[_token];
        if (route.venue == Venue.BENQI) {
            withdrawn = _withdrawBenqi(_token, route.target, _amount, _recipient);
        } else {
            withdrawn = super._withdraw(_token, _amount, _recipient);
        }
    }

    // -------------------------------------------------------------------------
    // Native AVAX <-> WAVAX & Share-Tracking Hooks
    // -------------------------------------------------------------------------

    /**
     * @dev Registers `qiToken` addresses in `supportedQiTokens` and `isQiToken` when enabling `Venue.BENQI`,
     * or delegates to `AaveYieldAdapter` for `Venue.AAVE_V3` `aToken` tracking.
     * @param _venue Configured venue
     * @param _target Configured venue target contract
     */
    function _registerRouteShare(Venue _venue, address _target) internal override {
        if (_venue == Venue.BENQI) {
            if (!isQiToken[_target]) {
                supportedQiTokens.push(_target);
                isQiToken[_target] = true;
            }
        } else {
            super._registerRouteShare(_venue, _target);
        }
    }

    /**
     * @dev Removes outgoing `qiToken` addresses from `supportedQiTokens` and `isQiToken` when migrating or
     * disabling a `Venue.BENQI` route, or delegates to `AaveYieldAdapter` for `Venue.AAVE_V3`.
     * @param _venue Previous venue being replaced or disabled
     * @param _target Previous venue target contract
     */
    function _unregisterRouteShare(Venue _venue, address _target) internal override {
        if (_venue == Venue.BENQI) {
            isQiToken[_target] = false;
            UtilsLibrary.removeFromAddressArray(supportedQiTokens, _target);
        } else {
            super._unregisterRouteShare(_venue, _target);
        }
    }

    /**
     * @dev Maps `address(0)` (native AVAX) to `address(wavax)` for Aave V3 and Aave V4 markets
     * (reverts with `InvalidMarketConfiguration` if `wavax` is unset)
     * @param _token Underlying token address (`address(0)` or ERC-20)
     * @return address ERC-20 reserve asset address used by Aave V3/V4
     */
    function _resolveAaveAsset(address _token) internal view override returns (address) {
        if (_token == address(0)) {
            address w = address(wavax);
            if (w == address(0)) _revertInvalidMarket();
            return w;
        }
        return _token;
    }

    /**
     * @dev Auto-wraps native AVAX (`address(0)`) into `WAVAX` before supplying to Aave V3 or Aave V4
     * @param _token Underlying token address (`address(0)` or ERC-20)
     * @param _amount Amount of native AVAX to wrap when `_token == address(0)`
     * @return address ERC-20 token address ready to supply to Aave V3/V4
     */
    function _prepareAaveSupplyAsset(address _token, uint256 _amount) internal override returns (address) {
        if (_token == address(0)) {
            IWrappedToken w = wavax;
            w.deposit{value: _amount}();
            return address(w);
        }
        return _token;
    }

    /**
     * @dev Auto-unwraps `WAVAX` back into native AVAX when `_token == address(0)` and sends to `_recipient`,
     * or transfers ERC-20 proceeds when `_recipient != address(this)`
     * @param _token Original underlying token (`address(0)` for native AVAX, or ERC-20)
     * @param _reserveAsset ERC-20 reserve asset redeemed from Aave (`WAVAX` when `_token == address(0)`)
     * @param _withdrawn Amount redeemed from Aave
     * @param _recipient Destination address receiving native AVAX or ERC-20 tokens
     */
    function _deliverAaveProceeds(
        address _token,
        address _reserveAsset,
        uint256 _withdrawn,
        address _recipient
    ) internal override {
        if (_token == address(0)) {
            IWrappedToken(_reserveAsset).withdraw(_withdrawn);
            if (_recipient != address(this)) {
                _sendNative(_recipient, _withdrawn);
            }
        } else if (_recipient != address(this)) {
            _safeTransfer(_reserveAsset, _recipient, _withdrawn);
        }
    }

    /**
     * @dev Prevents native AVAX (`address(0)`) and `WAVAX` from simultaneously sharing the same
     * Aave V3 `aToken` or Aave V4 `(spoke, reserveId)` position, which would alias `getTotalUnderlying`
     * across separate `principalStaked[address(0)]` and `principalStaked[wavax]` buckets.
     * @param _underlyingToken Token being configured (`address(0)` or ERC-20)
     * @param _venue Target Aave venue (`AAVE_V3` or `AAVE_V4`)
     * @param _target Target Aave V3 `aToken` or Aave V4 `ISpoke` address
     * @param _reserveId Target Aave V4 `reserveId` (`0` for `AAVE_V3`)
     */
    function _validateNoSharedAssetAlias(
        address _underlyingToken,
        Venue _venue,
        address _target,
        uint256 _reserveId
    ) internal view override {
        address wavaxAddr = address(wavax);
        if (wavaxAddr == address(0)) return;
        if (_underlyingToken != address(0) && _underlyingToken != wavaxAddr) return;

        address aliasToken = _underlyingToken == address(0) ? wavaxAddr : address(0);
        RouteConfig storage aliasRoute = tokenRoutes[aliasToken];
        if (aliasRoute.venue == _venue && aliasRoute.target == _target && aliasRoute.reserveId == _reserveId) {
            _revertInvalidMarket();
        }
    }

    // -------------------------------------------------------------------------
    // BENQI Execution Helpers & Liquidity Mining Rewards
    // -------------------------------------------------------------------------

    /**
     * @notice Supplies `_amount` of `_token` into a BENQI `qiToken` / `qiAVAX` market and reconciles principal
     * @dev Calls `IQiAvax.mint{value: _amount}()` directly for native AVAX (`address(0)`), or approves and mints
     * ERC-20 `IQiToken` (reverting with `MintFailed(status)` on non-zero Compound/BENQI error code).
     * @param _token Underlying ERC-20 address, or `address(0)` for native AVAX
     * @param _qiTokenAddr Target BENQI `qiToken` address
     * @param _amount Amount of underlying asset to supply
     */
    function _supplyBenqi(address _token, address _qiTokenAddr, uint256 _amount) internal {
        uint256 preUnderlying = IQiToken(_qiTokenAddr).balanceOfUnderlying(address(this));

        if (_token == address(0)) {
            IQiAvax(_qiTokenAddr).mint{value: _amount}();
        } else {
            _forceApprove(_token, _qiTokenAddr, _amount);
            uint256 status = IQiToken(_qiTokenAddr).mint(_amount);
            if (status != 0) revert YieldErrors.MintFailed(status);
        }

        uint256 postUnderlying = IQiToken(_qiTokenAddr).balanceOfUnderlying(address(this));
        _recordPrincipalSupplied(_token, _amount, postUnderlying - preUnderlying);
    }

    /**
     * @notice Redeems up to `_amount` of `_token` from a BENQI `qiToken` / `qiAVAX` market and forwards to `_recipient`
     * @dev Clamps redemption to `balanceOfUnderlying(address(this))`, verifies `redeemUnderlying` returns `0`
     * (reverting with `RedeemFailed(status)` otherwise), measures actual balance delta received, and transfers
     * native AVAX or ERC-20 proceeds to `_recipient`. Amounts worth less than one `qiToken` unit are raised to
     * one unit, because BENQI reverts when the redemption rounds down to zero `qiToken`.
     * @param _token Underlying ERC-20 address, or `address(0)` for native AVAX
     * @param _qiTokenAddr Target BENQI `qiToken` address
     * @param _amount Requested underlying amount to redeem
     * @param _recipient Address receiving the redeemed funds
     * @return withdrawn Actual underlying amount received from BENQI
     */
    function _withdrawBenqi(
        address _token,
        address _qiTokenAddr,
        uint256 _amount,
        address _recipient
    ) internal returns (uint256 withdrawn) {
        uint256 available = IQiToken(_qiTokenAddr).balanceOfUnderlying(address(this));
        withdrawn = _amount > available ? available : _amount;
        if (withdrawn == 0) return 0;

        uint256 unit = available / IERC20(_qiTokenAddr).balanceOf(address(this)) + 1;
        if (withdrawn < unit) withdrawn = UtilsLibrary.min(unit, available);

        uint256 preBal = _getBalance(_token);
        uint256 status = IQiToken(_qiTokenAddr).redeemUnderlying(withdrawn);
        if (status != 0) revert YieldErrors.RedeemFailed(status);

        withdrawn = _getBalance(_token) - preBal;
        if (_recipient != address(this) && withdrawn > 0) {
            if (_token == address(0)) {
                _sendNative(_recipient, withdrawn);
            } else {
                _safeTransfer(_token, _recipient, withdrawn);
            }
        }
        emit Withdrawn(_token, withdrawn);
    }

    /**
     * @notice Claims accrued BENQI liquidity mining rewards (QI and AVAX) from `comptroller`
     * and sweeps them to `_recipient`
     * @dev Only callable by `DEFAULT_ADMIN_ROLE`. Rejects sweeping any actively routed underlying
     * ERC-20 token or protected protocol share token (`aToken` / `qiToken`) as `_qiRewardToken`.
     *
     * OPERATIONAL RUNBOOK: Call `claimAndSweepBenqiRewards` BEFORE disabling or switching a BENQI route
     * (`disableTokenRoute` / `setAaveV3Token` / `setAaveV4Market` / `setAaveV4Token`) so `supportedQiTokens`
     * still includes the market for targeted gas-bounded `claimReward(..., supportedQiTokens)` calls rather
     * than falling back to Comptroller's global all-markets scan.
     * @param _qiRewardToken Address of the QI reward ERC-20 token (`address(0)` to sweep only native AVAX rewards)
     * @param _recipient Destination address receiving the claimed rewards
     */
    function claimAndSweepBenqiRewards(address _qiRewardToken, address _recipient) external onlyAdmin nonReentrant {
        UtilsLibrary.checkNonZero(_recipient);
        IBenqiComptroller comp = comptroller;
        UtilsLibrary.checkNonZero(address(comp));

        if (_qiRewardToken != address(0) && (isTokenSupported(_qiRewardToken) || _isProtocolShare(_qiRewardToken))) {
            _revertInvalidMarket();
        }

        address[] memory markets = supportedQiTokens;
        bool hasMarkets = markets.length > 0;
        for (uint8 r = 0; r < 2; ) {
            if (hasMarkets) {
                try comp.claimReward(r, address(this), markets) {} catch {}
            } else {
                try comp.claimReward(r, address(this)) {} catch {}
            }
            unchecked {
                ++r;
            }
        }

        if (_qiRewardToken != address(0)) {
            uint256 qiBalance = _getBalance(_qiRewardToken);
            if (qiBalance > 0) {
                _safeTransfer(_qiRewardToken, _recipient, qiBalance);
                emit RewardsClaimedAndSwept(_qiRewardToken, _recipient, qiBalance);
            }
        }

        uint256 avaxBalance = _getBalance(address(0));
        if (avaxBalance > 0) {
            _sendNative(_recipient, avaxBalance);
            emit RewardsClaimedAndSwept(address(0), _recipient, avaxBalance);
        }
    }

    /**
     * @dev Upgradeable storage gap for `AvalancheYieldAdapter`.
     * UPGRADE RUNBOOK: Adding any new state variable to `AvalancheYieldAdapter` MUST decrement `__gap`
     * by the exact number of 32-byte storage slots consumed to preserve proxy storage layout across upgrades.
     */
    uint256[50] private __gap;
}
