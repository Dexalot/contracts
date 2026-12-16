// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.17;

/**
 * @title YieldErrors
 * @notice Human-readable custom errors shared across BaseYieldAdapter, BenqiAdapter, and AaveAdapter.
 */
library YieldErrors {
    error InvalidMarketConfiguration();
    error TokenNotSupported(address token);
    error MintFailed(uint256 errorCode);
    error RedeemFailed(uint256 errorCode);
    error NoYieldAvailable();
    error InsufficientPrincipal();
    error InvalidMsgValue();
    error AdapterNotActive();
}
