// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import "@openzeppelin-v5/token/ERC20/IERC20.sol";
import "../interfaces/IAaveV3Interfaces.sol";
import "./UtilsLibrary.sol";
import "./YieldErrors.sol";

/**
 * @title AaveV3Logic
 * @notice Shared internal library for Aave V3 Pool/RewardsController resolution,
 * reserve validation, liquidity queries, supply, and withdrawal with rounding-dust fallback.
 * @dev All functions are `internal`, so Solidity inlines them directly into `AaveYieldAdapter`
 * and `AvalancheYieldAdapter` with zero delegatecall/external-call overhead while maintaining
 * a single source of truth for Aave V3 protocol interactions. Caller sets ERC-20 allowance prior to `supply`.
 */

// The code in this file is part of Dexalot project.
// Please see the LICENSE.txt file for licensing info.
// Copyright 2022 Dexalot.

library AaveV3Logic {
    /// @dev Identifier key used by Aave V3 PoolAddressesProvider for the RewardsController contract
    bytes32 internal constant INCENTIVES_CONTROLLER_ID = keccak256("INCENTIVES_CONTROLLER");

    /// @dev Canonical Aave V3 `ReserveConfiguration` bitmask for the reserve `paused` flag (bit 60)
    uint256 internal constant AAVE_V3_PAUSED_MASK = 1 << 60;

    /**
     * @notice Resolves `IAaveV3Pool` and optional `IAaveRewardsController` from `PoolAddressesProvider`
     * @dev Reverts with `DexalotErrors.ZeroAddress()` if `_provider` or the resolved `Pool` is `address(0)`
     * @param _provider Aave V3 PoolAddressesProvider address
     * @return pool Resolved non-zero Aave V3 Pool contract
     * @return incentives Resolved Aave V3 RewardsController (`address(0)` if unset on provider)
     */
    function resolveProvider(address _provider) internal view returns (address pool, address incentives) {
        UtilsLibrary.checkNonZero(_provider);
        pool = IPoolAddressesProvider(_provider).getPool();
        UtilsLibrary.checkNonZero(pool);
        incentives = IPoolAddressesProvider(_provider).getAddress(INCENTIVES_CONTROLLER_ID);
    }

    /**
     * @notice Validates that `_underlyingAsset` has an active, unpaused Aave V3 reserve and returns its `aToken`
     * @dev Reads word 0 (`configuration.data`) and word 8 (`aTokenAddress`) from `getReserveData` via
     * `staticcall` to avoid generating 15-field nested struct ABI-decoding bytecode. Reverts with
     * `YieldErrors.InvalidMarketConfiguration()` if the reserve is unconfigured or paused.
     * @param _pool Aave V3 Pool address
     * @param _underlyingAsset ERC-20 underlying asset address (e.g., `USDC`, `WETH`, or `WAVAX`)
     * @return aTokenAddr Corresponding rebasing Aave V3 `aToken` address
     */
    function validateAndGetAToken(address _pool, address _underlyingAsset) internal view returns (address aTokenAddr) {
        UtilsLibrary.checkNonZero(_pool);
        (bool ok, bytes memory ret) = _pool.staticcall(
            abi.encodeWithSelector(IAaveV3Pool.getReserveData.selector, _underlyingAsset)
        );
        if (!ok || ret.length < 0x120) revert YieldErrors.InvalidMarketConfiguration();
        uint256 configData;
        assembly {
            configData := mload(add(ret, 0x20))
            aTokenAddr := mload(add(ret, 0x120))
        }
        if ((configData & AAVE_V3_PAUSED_MASK) != 0 || aTokenAddr == address(0)) {
            revert YieldErrors.InvalidMarketConfiguration();
        }
    }

    /**
     * @notice Returns `_account`'s total supplied underlying balance (principal + rebasing `aToken` yield)
     * @param _aToken Aave V3 `aToken` contract address
     * @param _account Adapter address holding the `aToken` balance
     * @return uint256 Current `aToken` balance (1:1 with underlying asset)
     */
    function getTotalUnderlying(address _aToken, address _account) internal view returns (uint256) {
        return IERC20(_aToken).balanceOf(_account);
    }

    /**
     * @notice Returns the unborrowed liquid cash currently available in the Aave V3 reserve
     * @dev Returns 0 if the reserve is unconfigured or paused on Aave V3. Uses the pool's virtual balance
     * because Aave reverts when more than that is withdrawn. The `aToken`'s own token balance can be higher,
     * as it includes tokens sent to it directly.
     * @param _pool Aave V3 Pool address
     * @param _underlyingAsset ERC-20 underlying asset address
     * @return uint256 Available underlying cash in the Aave V3 reserve
     */
    function getAvailableLiquidity(address _pool, address _underlyingAsset) internal view returns (uint256) {
        if ((IAaveV3Pool(_pool).getConfiguration(_underlyingAsset).data & AAVE_V3_PAUSED_MASK) != 0) return 0;
        return IAaveV3Pool(_pool).getVirtualUnderlyingBalance(_underlyingAsset);
    }

    /**
     * @notice Supplies pre-approved `_amount` of ERC-20 `_supplyAsset` to Aave V3 `_pool` on behalf of `address(this)`
     * @dev Measures actual `aToken` balance increase (`postAToken - preAToken`) so caller can bound
     * any `rayDiv` scaled-balance mint truncation via `_recordPrincipalSupplied`.
     * @param _pool Aave V3 Pool address
     * @param _aToken Aave V3 `aToken` contract address
     * @param _supplyAsset ERC-20 token address being supplied (must already be approved to `_pool`)
     * @param _amount Nominal amount to supply
     * @return credited Actual `aToken` balance increase credited by Aave V3
     */
    function supply(
        address _pool,
        address _aToken,
        address _supplyAsset,
        uint256 _amount
    ) internal returns (uint256 credited) {
        uint256 preAToken = IERC20(_aToken).balanceOf(address(this));
        IAaveV3Pool(_pool).supply(_supplyAsset, _amount, address(this), 0);
        credited = IERC20(_aToken).balanceOf(address(this)) - preAToken;
    }

    /**
     * @notice Withdraws up to `_amount` of `_reserveAsset` from Aave V3 `_pool` directly to `_to`
     * @dev Clamps `_amount` to `address(this)`'s `aToken` balance (`available`) if Aave's scaled-balance
     * (`rayMul`/`rayDiv`) rounding leaves `available` slightly below `_amount`, preventing dust rounding
     * from reverting redemptions. When `_maxFallbackCap != 0` (withdrawing principal to `portfolioMain`
     * with no unharvested yield above `principalStaked + 1`) and available pool cash covers `available`,
     * falls back to `type(uint256).max` so exact full-position share burns never revert on ceil rounding
     * and never issue a guaranteed-failing second call on illiquidity.
     * @param _pool Aave V3 Pool address
     * @param _aToken Aave V3 `aToken` contract address
     * @param _reserveAsset ERC-20 underlying asset address (e.g., `USDC`, `WETH`, or `WAVAX`)
     * @param _amount Requested underlying amount to withdraw
     * @param _to Recipient receiving the redeemed ERC-20 tokens (`_recipient` or `address(this)` when unwrapping)
     * @param _maxFallbackCap `principalStaked + 1` when withdrawing principal to `portfolioMain`, or `0` to disable max-fallback
     * @return withdrawn Actual underlying ERC-20 amount withdrawn from Aave V3
     */
    function withdraw(
        address _pool,
        address _aToken,
        address _reserveAsset,
        uint256 _amount,
        address _to,
        uint256 _maxFallbackCap
    ) internal returns (uint256 withdrawn) {
        uint256 available = IERC20(_aToken).balanceOf(address(this));
        if (_amount > available) _amount = available;
        if (_amount == 0) return 0;

        try IAaveV3Pool(_pool).withdraw(_reserveAsset, _amount, _to) returns (uint256 w) {
            withdrawn = w;
        } catch (bytes memory reason) {
            if (
                _maxFallbackCap != 0 &&
                available <= _maxFallbackCap &&
                getAvailableLiquidity(_pool, _reserveAsset) >= available
            ) {
                withdrawn = IAaveV3Pool(_pool).withdraw(_reserveAsset, type(uint256).max, _to);
            } else {
                UtilsLibrary.bubbleRevert(reason);
            }
        }
    }
}
