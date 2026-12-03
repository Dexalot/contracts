// SPDX-License-Identifier: BUSL-1.1

pragma solidity ^0.8.17;

/**
 * @title Interface of PortfolioMain
 * @notice Host-chain custody and Keeper-Driven Vault Buffer interface for `PortfolioMain`.
 */

import "@openzeppelin/contracts-upgradeable/token/ERC20/IERC20Upgradeable.sol";
import "./IPortfolioBridge.sol";
import "./IYieldAdapter.sol";

// The code in this file is part of Dexalot project.
// Please see the LICENSE.txt file for licensing info.
// Copyright 2022 Dexalot.

interface IPortfolioMain {
    function addToken(
        bytes32 _symbol,
        address _tokenaddress,
        uint8 _decimals,
        uint8 _l1Decimals,
        uint256 _fee,
        uint256 _gasSwapRatio
    ) external;

    function getToken(bytes32 _symbol) external view returns (IERC20Upgradeable);

    function depositToken(
        address _from,
        bytes32 _symbol,
        uint256 _quantity,
        IPortfolioBridge.BridgeProvider _bridge
    ) external payable;

    function tokenMap(bytes32 symbol) external view returns (IERC20Upgradeable);

    function yieldAdapter() external view returns (IYieldAdapter);

    function getDefaultBridgeProvider() external view returns (IPortfolioBridge.BridgeProvider);

    function bridgeFeeCollected(bytes32 _symbol) external view returns (uint256);

    function pullNativeForYield(uint256 _amount) external;

    function getMinDepositAmount(bytes32 _symbol) external view returns (uint256);

    function nativeDepositsRestricted() external view returns (bool);

    function creditYieldToBridgeFees(bytes32 _symbol, uint256 _amount) external payable;

    /**
     * @notice Allows `DEFAULT_ADMIN_ROLE` to seed or top up `bridgeFeeCollected[_symbol]` directly
     *         so terminal lending-pool rounding dust is always absorbed without shaving user payouts
     * @param _symbol Symbol of the token (including native)
     * @param _amount Amount of tokens to add to `bridgeFeeCollected[_symbol]`
     */
    function fundBridgeFeeBuffer(bytes32 _symbol, uint256 _amount) external payable;

    event YieldWithdrawFailed(bytes32 indexed symbol, address indexed token, uint256 amount);

    event BridgeFeesCredited(bytes32 indexed symbol, address indexed from, uint256 amount);
}
