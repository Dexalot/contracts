// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import "@openzeppelin-v5/token/ERC20/IERC20.sol";
import "../interfaces/IAaveV4Interfaces.sol";
import "./UtilsLibrary.sol";
import "./YieldErrors.sol";

/**
 * @title AaveV4Logic
 * @notice Shared internal library for Aave V4 Spoke/Hub reserve validation, liquidity queries,
 * supply, and withdrawal with rounding-dust fallback.
 * @dev All functions are `internal`, so Solidity only emits bytecode for the functions referenced
 * by each concrete adapter (`AaveYieldAdapter`, `AvalancheYieldAdapter`) with zero
 * delegatecall/external-call overhead while maintaining a single source of truth for Aave V4 interactions.
 */

// The code in this file is part of Dexalot project.
// Please see the LICENSE.txt file for licensing info.
// Copyright 2022 Dexalot.

library AaveV4Logic {
    /// @dev Canonical Aave V4 `ReserveFlagsMap` bitmasks
    uint8 internal constant PAUSED_MASK = 0x01;
    uint8 internal constant FROZEN_MASK = 0x02;

    /**
     * @notice Returns `_account`'s total supplied underlying balance (principal + accrued interest)
     * @param _spoke Aave V4 Spoke contract address
     * @param _reserveId Reserve ID within `_spoke`
     * @param _account Adapter address holding the Spoke position
     * @return uint256 Current supplied underlying balance
     */
    function getTotalUnderlying(address _spoke, uint256 _reserveId, address _account) internal view returns (uint256) {
        return IAaveV4Spoke(_spoke).getUserSuppliedAssets(_reserveId, _account);
    }

    /**
     * @notice Returns the unborrowed liquid cash currently held by the reserve's Hub
     * @dev Returns 0 if the reserve is paused or has no Hub configured
     * @param _spoke Aave V4 Spoke contract address
     * @param _reserveId Reserve ID within `_spoke`
     * @return uint256 Available underlying liquidity in the Aave V4 Hub
     */
    function getAvailableLiquidity(address _spoke, uint256 _reserveId) internal view returns (uint256) {
        IAaveV4Spoke.Reserve memory res = IAaveV4Spoke(_spoke).getReserve(_reserveId);
        if ((res.flags & PAUSED_MASK) != 0 || address(res.hub) == address(0)) return 0;
        return res.hub.getAssetLiquidity(res.assetId);
    }

    /**
     * @notice Validates that `(_spoke, _reserveId)` matches `_expectedUnderlying` and is neither paused nor frozen
     * @param _spoke Aave V4 Spoke contract address
     * @param _reserveId Reserve ID within `_spoke`
     * @param _expectedUnderlying Expected ERC-20 underlying token address
     */
    function validateReserve(address _spoke, uint256 _reserveId, address _expectedUnderlying) internal view {
        IAaveV4Spoke.Reserve memory res = IAaveV4Spoke(_spoke).getReserve(_reserveId);
        if (res.underlying != _expectedUnderlying || (res.flags & (PAUSED_MASK | FROZEN_MASK)) != 0) {
            revert YieldErrors.InvalidMarketConfiguration();
        }
    }

    /**
     * @notice Scans `_spoke` reserves to locate the `reserveId` for `_expectedUnderlying` and validates it
     * @param _spoke Aave V4 Spoke contract address
     * @param _expectedUnderlying Expected ERC-20 underlying token address
     * @return reserveId Matching active reserve ID
     */
    function findReserveId(address _spoke, address _expectedUnderlying) internal view returns (uint256 reserveId) {
        uint256 count = IAaveV4Spoke(_spoke).getReserveCount();
        for (uint256 i = 0; i < count; ) {
            IAaveV4Spoke.Reserve memory res = IAaveV4Spoke(_spoke).getReserve(i);
            if (res.underlying == _expectedUnderlying) {
                if ((res.flags & (PAUSED_MASK | FROZEN_MASK)) != 0) {
                    revert YieldErrors.InvalidMarketConfiguration();
                }
                return i;
            }
            unchecked {
                ++i;
            }
        }
        revert YieldErrors.InvalidMarketConfiguration();
    }

    /**
     * @notice Supplies pre-approved `_amount` to `(_spoke, _reserveId)` on behalf of `address(this)`
     * @dev Used by adapters that set allowance via `BaseYieldAdapter._forceApprove` to avoid duplicating `SafeERC20` bytecode
     * @param _spoke Aave V4 Spoke contract address
     * @param _reserveId Reserve ID within `_spoke`
     * @param _amount Nominal amount to supply (must already be approved to `_spoke`)
     * @return credited Actual increase in `getUserSuppliedAssets` credited by the Spoke
     */
    function supplyApproved(
        address _spoke,
        uint256 _reserveId,
        uint256 _amount
    ) internal returns (uint256 credited) {
        IAaveV4Spoke spoke = IAaveV4Spoke(_spoke);
        uint256 preSupplied = spoke.getUserSuppliedAssets(_reserveId, address(this));
        spoke.supply(_reserveId, _amount, address(this));
        credited = spoke.getUserSuppliedAssets(_reserveId, address(this)) - preSupplied;
    }

    /**
     * @notice Withdraws up to `_amount` of `_reserveAsset` from `(_spoke, _reserveId)` to `address(this)`
     * @dev If a finite withdrawal reverts due to share-burn ceil rounding while `_maxFallbackCap != 0`,
     * `available <= _maxFallbackCap`, and Hub liquidity covers `available`, falls back to `type(uint256).max`
     * to redeem the exact remaining share balance. Measures actual ERC-20 balance delta received by `address(this)`.
     * @param _spoke Aave V4 Spoke contract address
     * @param _reserveId Reserve ID within `_spoke`
     * @param _reserveAsset ERC-20 token address returned by the Spoke/Hub
     * @param _amount Requested underlying amount to withdraw
     * @param _maxFallbackCap `principalStaked + 1` when withdrawing principal to `portfolioMain`, or `0` to disable max-fallback
     * @return withdrawn Actual underlying ERC-20 amount received by `address(this)`
     */
    function withdrawCap(
        address _spoke,
        uint256 _reserveId,
        address _reserveAsset,
        uint256 _amount,
        uint256 _maxFallbackCap
    ) internal returns (uint256 withdrawn) {
        IAaveV4Spoke spoke = IAaveV4Spoke(_spoke);
        uint256 available = spoke.getUserSuppliedAssets(_reserveId, address(this));
        if (_amount > available) _amount = available;
        if (_amount == 0) return 0;

        uint256 preBal = IERC20(_reserveAsset).balanceOf(address(this));
        try spoke.withdraw(_reserveId, _amount, address(this)) returns (uint256, uint256 w) {
            withdrawn = w;
        } catch (bytes memory reason) {
            if (
                _maxFallbackCap != 0 &&
                available <= _maxFallbackCap &&
                getAvailableLiquidity(_spoke, _reserveId) >= available
            ) {
                (, withdrawn) = spoke.withdraw(_reserveId, type(uint256).max, address(this));
            } else {
                UtilsLibrary.bubbleRevert(reason);
            }
        }
        uint256 actualReceived = IERC20(_reserveAsset).balanceOf(address(this)) - preBal;
        if (actualReceived < withdrawn) withdrawn = actualReceived;
    }
}
