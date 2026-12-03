// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.17;

/**
 * @title PortfolioBridgeErrors
 * @notice Human-readable custom errors specific to PortfolioBridgeMain and PortfolioBridgeSub.
 */
library PortfolioBridgeErrors {
    // Bridge Provider & Configuration
    error DefaultBridgeCannotBeDisabled();
    error BridgeProviderStillActive();
    error BridgeNotEnabled();
    error InvalidDestinationChain();
    error CannotRemoveLastBridgeUser();

    // Payload & Cross-Chain Routing
    error InvalidMessageType();
    error SolanaTokenNotSupported();
    error CrossChainSymbolNotSupported();
    error InvalidTransactionType();

    // Fee & Gas Handling
    error UserFeePayerRequired();
    error InsufficientMessageFee();
    error FeeRefundFailed();
    error FeeRefundFailed2();
    

    // Subnet Token & Inventory Management
    error SubnetSymbolMismatch();
    error NonZeroInventory();
    error CrossChainTradeNotSupported();
}
