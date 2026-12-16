// SPDX-License-Identifier: BUSL-1.1

pragma solidity >=0.8.17;

/**
 * @title IYieldAdapter
 * @notice Minimal Vault-Buffer interface between `PortfolioMain` and external lending-protocol yield adapters.
 * @dev Under the Keeper-Driven Vault Buffer architecture:
 *      - User deposits stay idle in `PortfolioMain` and never call external lending protocols directly.
 *      - Periodic staking and target-ratio unwinding are executed asynchronously by `KEEPER_ROLE` / `DEFAULT_ADMIN_ROLE`
 *        via `rebalanceYield` on the concrete adapter.
 *      - User withdrawals consume idle `PortfolioMain` reserves first and only invoke `onWithdraw` for the exact
 *        mandatory `shortfall` when a withdrawal exceeds idle reserves.
 */

// The code in this file is part of Dexalot project.
// Please see the LICENSE.txt file for licensing info.
// Copyright 2022 Dexalot.

interface IYieldAdapter {
    /**
     * @notice Returns the linked `PortfolioMain` contract that owns staked user funds
     * @return address Address of `PortfolioMain`
     */
    function portfolioMain() external view returns (address);

    /**
     * @notice Updates the linked `PortfolioMain` address
     * @param _portfolioMain New `PortfolioMain` contract address
     */
    function setPortfolioMain(address _portfolioMain) external;

    /**
     * @notice Returns the tracked user principal currently staked for `_token` (`address(0)` for native gas token)
     * @param _token Underlying ERC-20 address, or `address(0)` for native gas token
     * @return uint256 Staked principal in underlying token base units
     */
    function principalStaked(address _token) external view returns (uint256);

    /**
     * @notice Returns true if any token registered in `PortfolioMain` still has non-zero `principalStaked`
     * @return bool True if any registered asset has staked principal remaining
     */
    function hasStakedPrincipal() external view returns (bool);

    /**
     * @notice Redeems up to `_amount` of principal from the external yield protocol back to `PortfolioMain`
     *         to cover a user withdrawal shortfall
     * @param _token Underlying ERC-20 address, or `address(0)` for native gas token
     * @param _amount Mandatory shortfall amount requested by `PortfolioMain`
     * @return withdrawn Actual underlying amount returned to `PortfolioMain`
     */
    function onWithdraw(address _token, uint256 _amount) external returns (uint256 withdrawn);

    /**
     * @notice Returns the unborrowed liquid cash currently available in the underlying lending market
     * @param _token Underlying asset address (`address(0)` for native gas token)
     * @return uint256 Available liquid underlying tokens in the lending market
     */
    function getAvailableLiquidity(address _token) external view returns (uint256);

    /**
     * @notice Returns whether `_token` has an active yield market configured in this adapter
     * @param _token Underlying asset address (`address(0)` for native gas token)
     * @return bool True if `_token` is supported by this adapter
     */
    function isTokenSupported(address _token) external view returns (bool);

    /**
     * @notice Returns the total underlying balance (principal + accrued interest) held by this adapter
     * @dev Non-view because lending protocols such as BENQI accrue interest inside `balanceOfUnderlying`
     * @param _token Underlying asset address (`address(0)` for native gas token)
     * @return uint256 Total underlying position in underlying token decimals
     */
    function getTotalUnderlying(address _token) external returns (uint256);
}
